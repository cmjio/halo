/**
 * The server half of A2A 1.0 over JSON-RPC (section 9): the agent card, and `POST /a2a` with
 * SendMessage, SendStreamingMessage, GetTask, ListTasks, CancelTask, SubscribeToTask and
 * GetExtendedAgentCard. A task is a Halo run; a skill is a pipeline.
 *
 * Everything that touches the rest of `halo serve` (starting runs, reading their state, answering a
 * pause) comes through `A2ABackend`, which serve implements, so this file knows nothing of it.
 *
 * Who may do what is the rest of serve's answer, not this file's: a caller sees and acts on only its
 * own tasks (a task it doesn't own is "not found", never "forbidden"), a peer is offered only what is
 * exposed to it, and neither a peer nor, by default, any calling agent answers a person's approval.
 */

import { answerToEvent, isPlainObject } from "../runtime/values.js";
import { digestOf } from "../remote/digest.js";
import type { ManifestPipeline } from "../remote/types.js";
import { buildCard } from "./card.js";
import { argumentsFor, buildTask, checkOutputModes, chooseSkill, isTerminal, pauseKind, stageMessage, taskState, validContextId, type A2ACaller, type BlobReader, type RunView } from "./map.js";
import { stripMessage, type TaskIndex, type TaskRecord } from "./tasks.js";
import {
  A2A_VERSION,
  A2AError,
  checkMessage,
  INTERRUPTED_STATES,
  partKind,
  rpcError,
  rpcResult,
  textOf,
  timestamp,
  type A2AConfig,
  type Message,
  type RpcId,
  type StreamResponse,
  type Task,
  type TaskState,
} from "./types.js";

/** What a running task did that a stream reports. */
export type RunSignal = { kind: "stage"; pipeline: string; index: number; label: string } | { kind: "end" };

/** `A2AConfig` with its defaults filled in. */
export interface A2ASettings extends A2AConfig {
  name: string;
  streaming: boolean;
  lenient: boolean;
  answerGates: boolean;
  publicSkills: boolean;
  blockMs: number;
}

export const DEFAULT_BLOCK_MS = 120_000;
/** Bun closes a connection idle for longer than 255 s, and a blocking call may wait up to this long. */
export const MAX_BLOCK_MS = 200_000;

export interface A2ABackend {
  settings: A2ASettings;
  version: string;
  /** Where this instance is reached, without a trailing slash. */
  url(): string;
  tasks: TaskIndex;
  logger: Pick<Console, "warn" | "error">;
  /** The pipelines `caller` may call, or (for "anyone") only those exposed to every peer. */
  pipelines(caller: A2ACaller | "anyone"): ManifestPipeline[];
  /** Start a run for a message (or find the one an earlier send of the same message started). Throws A2AError when the run can't start. */
  start(skill: string, args: Record<string, unknown>, o: { caller: A2ACaller; messageId: string; request: Request }): Promise<{ runId: string; duplicate: boolean }>;
  /** Where a run stands, with the links this caller may have. Undefined for a run this server knows nothing of. */
  load(runId: string, caller: A2ACaller): Promise<RunView | undefined>;
  ownerOf(runId: string): Promise<string | undefined>;
  /** The caller's runs (everyone's for an admin), most recent first, at most about a thousand. */
  list(caller: A2ACaller): Promise<Array<{ runId: string; startedAt: number; updatedAt: number }>>;
  /** Resolves when the run next completes, halts, fails or pauses. */
  settled(runId: string): Promise<unknown>;
  /** Answer a paused run. `work` resolves when it next stops. */
  answer(runId: string, payload: unknown, o: { event?: string; pauseId?: string }): Promise<{ work: Promise<unknown> } | { error: string }>;
  /** Stop a running run; false if it isn't running here. */
  stop(runId: string, reason: string): boolean;
  /** End a paused run without answering it; false if it isn't paused. */
  discard(runId: string, reason: string): Promise<boolean>;
  /** Report what a run does (the stage it is on now, then each later one, and when it stops). Returns how to stop listening. */
  watch(runId: string, listener: (signal: RunSignal) => void): () => void;
  readBlob: BlobReader;
}

export interface A2AServer {
  /** The card anyone may fetch. */
  card(req: Request): Response;
  /** `POST /a2a`, for an authenticated caller. */
  handle(req: Request, caller: A2ACaller): Promise<Response>;
  /** End the streams still open. */
  close(): void;
}

const STREAMING = new Set(["SendStreamingMessage", "SubscribeToTask"]);
const PUSH = new Set(["CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig", "ListTaskPushNotificationConfigs", "ListTaskPushNotificationConfig", "DeleteTaskPushNotificationConfig"]);
const KEEPALIVE_MS = 15_000;
/** The most often a stream reports that a stage began. */
const STAGE_EVERY_MS = 250;
/** How often a stream looks at its task when nothing has told it to. */
const POLL_MS = 500;

const TASK_ID = /^[\w-]{1,128}$/;
const STATES = ["TASK_STATE_UNSPECIFIED", "TASK_STATE_SUBMITTED", "TASK_STATE_WORKING", "TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED", "TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"];
const REJECT = answerToEvent("reject");
const quoted = (s: string) => JSON.stringify(s.length > 40 ? `${s.slice(0, 40)}...` : s);
const stateName = (s: string) => s.replace(/^TASK_STATE_/, "").toLowerCase().replace(/_/g, " ");

/** Problems with halo.json's `a2a` block, given the pipelines served. */
export function a2aProblems(config: unknown, pipelines: string[]): string[] {
  if (config === undefined) return [];
  if (!isPlainObject(config)) return ["a2a is an object, like { \"enabled\": true }"];
  const out: string[] = [];
  const known = new Set(["enabled", "name", "description", "provider", "documentationUrl", "publicSkills", "lenient", "streaming", "entry", "answerGates", "blockMs"]);
  for (const k of Object.keys(config)) if (!known.has(k)) out.push(`a2a.${k} isn't a setting (they are ${[...known].join(", ")})`);
  for (const k of ["enabled", "publicSkills", "lenient", "streaming", "answerGates"]) if (config[k] !== undefined && typeof config[k] !== "boolean") out.push(`a2a.${k} is true or false`);
  for (const k of ["name", "description"]) if (config[k] !== undefined && (typeof config[k] !== "string" || !(config[k] as string).trim())) out.push(`a2a.${k} is a non-empty string`);
  if (typeof config.name === "string" && /[\u0000-\u001f]/.test(config.name)) out.push("a2a.name can't contain control characters");
  const url = (v: unknown) => typeof v === "string" && /^https?:\/\/[^/\s]/.test(v);
  if (config.documentationUrl !== undefined && !url(config.documentationUrl)) out.push("a2a.documentationUrl is an http(s) URL");
  const p = config.provider;
  if (p !== undefined && (!isPlainObject(p) || typeof p.organization !== "string" || !p.organization || !url(p.url))) out.push('a2a.provider is { "organization": "Acme", "url": "https://acme.example" }');
  if (config.entry !== undefined && (typeof config.entry !== "string" || !pipelines.includes(config.entry))) out.push(`a2a.entry names ${typeof config.entry === "string" ? config.entry : "something that isn't a pipeline"}, which this instance doesn't serve (it serves ${pipelines.join(", ") || "nothing"})`);
  const b = config.blockMs;
  if (b !== undefined && (typeof b !== "number" || !Number.isFinite(b) || b < 1 || b > MAX_BLOCK_MS)) out.push(`a2a.blockMs is a number of milliseconds from 1 to ${MAX_BLOCK_MS}`);
  return out;
}

/** What the config says, with defaults. */
export function a2aSettings(config: A2AConfig, name: string): A2ASettings {
  return { ...config, name: config.name ?? name, streaming: config.streaming !== false, lenient: config.lenient === true, answerGates: config.answerGates === true, publicSkills: config.publicSkills === true, blockMs: config.blockMs ?? DEFAULT_BLOCK_MS };
}

/** Resolves with `p` or, after `ms`, without it. */
function within(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    void p.then(
      () => (clearTimeout(t), resolve()),
      () => (clearTimeout(t), resolve()),
    );
  });
}

const mine = (caller: A2ACaller, owner: string | undefined) => caller.admin || (owner !== undefined && owner === caller.owner);

const bad = (why: string) => new A2AError("InvalidParamsError", why);
const notFound = (id: string) => new A2AError("TaskNotFoundError", "Task not found", { taskId: id.slice(0, 128) });

/** `historyLength`, validated. */
function historyLengthOf(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Number.isInteger(v) || (v as number) < 0) throw bad("historyLength is a whole number, 0 or more");
  return v as number;
}

/** The A2A-Version a request asks for, or the error that refuses it. A request that names none is a 0.3 client, unless `lenient`. */
function versionProblem(req: Request, lenient: boolean): A2AError | undefined {
  const raw = (req.headers.get("a2a-version") ?? new URL(req.url).searchParams.get("A2A-Version") ?? "").trim();
  const wanted = raw || (lenient ? A2A_VERSION : "0.3");
  const m = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(wanted);
  if (m && `${m[1]}.${m[2]}` === A2A_VERSION) return undefined;
  const meta = { supportedVersions: A2A_VERSION, requestedVersion: raw ? raw.slice(0, 20) : "(none, taken as 0.3)" };
  return new A2AError("VersionNotSupportedError", raw ? `A2A version ${quoted(raw)} isn't supported: this agent speaks ${A2A_VERSION}` : `No A2A-Version header, which the specification reads as 0.3, and this agent speaks ${A2A_VERSION}. Send "A2A-Version: ${A2A_VERSION}"`, meta);
}

interface Call {
  id: RpcId;
  method: string;
  params: Record<string, unknown>;
}

interface Ctx {
  caller: A2ACaller;
  request: Request;
  id: RpcId;
}

/** What accepting a message did. */
interface Sent {
  runId: string;
  /** The message started this task (not a continuation, not a repeat of an earlier send). */
  created: boolean;
  /** Settles when the task next stops; undefined when the message changed nothing. */
  wait?: Promise<unknown>;
  /** What to tell the client instead of the task's usual status message. */
  note?: string;
  returnImmediately: boolean;
  historyLength?: number;
}

export function createA2AServer(backend: A2ABackend, options: { keepaliveMs?: number } = {}): A2AServer {
  const s = backend.settings;
  const tasks = backend.tasks;
  const open = new Set<() => void>();
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

  const cardOptions = () => ({ name: s.name, description: s.description, url: backend.url(), version: backend.version, streaming: s.streaming, provider: s.provider, documentationUrl: s.documentationUrl });

  function card(req: Request): Response {
    const body = JSON.stringify(buildCard(cardOptions(), s.publicSkills ? backend.pipelines("anyone") : [], false));
    const etag = `"${digestOf(body).slice("sha256:".length)}"`;
    const headers = { ETag: etag, "Cache-Control": "public, max-age=60" };
    const tags = (req.headers.get("if-none-match") ?? "").split(",").map((t) => t.trim().replace(/^W\//, ""));
    if (tags.includes(etag) || tags.includes("*")) return new Response(null, { status: 304, headers });
    return new Response(body, { headers: { ...headers, "Content-Type": "application/json" } });
  }

  /** A task the caller owns, with its state. Unknown and someone else's are the same answer. */
  async function find(id: unknown, caller: A2ACaller) {
    if (typeof id !== "string" || !id) throw bad("id is required: the task's id");
    if (!TASK_ID.test(id)) throw notFound(id);
    const rec = tasks.get(id);
    const owner = (await backend.ownerOf(id)) ?? rec?.owner;
    if (!mine(caller, owner)) throw notFound(id);
    const view = await backend.load(id, caller);
    if (!view) throw notFound(id);
    return { id, view, rec, owner };
  }

  const taskOf = (view: RunView, rec: TaskRecord | undefined, caller: A2ACaller, more: { historyLength?: number; artifacts?: boolean; fresh?: "submitted" | "working"; note?: string } = {}): Promise<Task> =>
    buildTask({ view, rec, peer: !!caller.peer, readBlob: backend.readBlob, ...more });

  /** The payload a message gives a paused run: its structured data, else its text. */
  function payloadOf(message: Message): unknown {
    const data = message.parts.find((p) => partKind(p) === "data");
    if (data) return data.data;
    const text = textOf(message.parts).trim();
    if (!text) throw bad("To answer this task, send a data part or some text");
    return answerToEvent(text);
  }

  // ── SendMessage ──

  /** Check a send's parameters, then start the task the message asks for, or continue the one it names. */
  async function accept(p: Record<string, unknown>, ctx: Ctx): Promise<Sent> {
    const message = checkMessage(p.message);
    if (message.role !== "ROLE_USER") throw bad('message.role is "ROLE_USER": a client sends as the user');
    if (message.messageId.length > 180) throw bad("message.messageId is at most 180 characters");
    if (p.configuration !== undefined && !isPlainObject(p.configuration)) throw bad("configuration is an object");
    const cfg = (p.configuration ?? {}) as Record<string, unknown>;
    if (cfg.taskPushNotificationConfig !== undefined) throw new A2AError("PushNotificationNotSupportedError", "This agent doesn't send push notifications: use SubscribeToTask or poll GetTask");
    checkOutputModes(cfg.acceptedOutputModes);
    if (cfg.returnImmediately !== undefined && typeof cfg.returnImmediately !== "boolean") throw bad("configuration.returnImmediately is true or false");
    const common = { returnImmediately: cfg.returnImmediately === true, historyLength: historyLengthOf(cfg.historyLength) };
    if (message.taskId !== undefined) return { ...(await continueTask(message, ctx)), ...common };

    const callable = backend.pipelines(ctx.caller);
    const skill = chooseSkill({ paramsMetadata: p.metadata, message, entry: s.entry, callable: callable.map((x) => x.name) });
    if (message.contextId !== undefined && !validContextId(message.contextId)) throw bad("message.contextId is at most 128 characters of letters, digits and . _ : -");
    const args = argumentsFor(callable.find((x) => x.name === skill)!, message.parts);
    const { runId, duplicate } = await backend.start(skill, args, { caller: ctx.caller, messageId: message.messageId, request: ctx.request });
    if (!tasks.get(runId)) tasks.set(runId, { contextId: message.contextId ?? crypto.randomUUID(), owner: ctx.caller.owner, pipeline: skill, at: Date.now(), history: [stripMessage(message)] });
    return { runId, created: !duplicate, wait: backend.settled(runId), ...common };
  }

  /** A message to an existing task. */
  async function continueTask(message: Message, ctx: Ctx): Promise<Omit<Sent, "returnImmediately" | "historyLength">> {
    const { id, view, rec, owner } = await find(message.taskId, ctx.caller);
    const gone = { runId: id, created: false };
    // The same message sent again (a retry) is not a second answer.
    if (rec?.history.some((m) => m.messageId === message.messageId)) return gone;
    if (message.contextId !== undefined && message.contextId !== (rec?.contextId ?? id)) throw bad("message.contextId isn't the context of that task: leave it out to continue the task, or send it without taskId to start another task in that context");
    const state = taskState(view, rec);
    if (isTerminal(state)) throw new A2AError("UnsupportedOperationError", `That task is ${stateName(state)}, and a finished task takes no more messages. Send the message without taskId to start another task${rec ? ` (with contextId "${rec.contextId}" to stay in this conversation)` : ""}`, { taskId: id });
    tasks.remember(id, message);
    const kind = pauseKind(view);
    if (!kind) return { ...gone, note: "This task is still working: it takes no further input until it asks for some. Follow it with GetTask or SubscribeToTask." };
    if (kind === "connection") return { ...gone, note: "This task is waiting for a connection that has to be made out of band, by a person at this instance. A message can't make it." };
    const paused = view.paused!;
    if (kind === "gate" && !(s.answerGates && !ctx.caller.peer && owner === ctx.caller.owner && !paused.wallet)) {
      return { ...gone, note: `${paused.message ? `${paused.message} ` : ""}This step is answered by a person at this instance, not by the calling agent, so this message did not answer it.` };
    }
    const outcome = await backend.answer(id, payloadOf(message), { ...(kind === "listen" ? { event: paused.waitingFor } : {}), pauseId: paused.id });
    if ("error" in outcome) return { ...gone, note: `That task is no longer waiting for an answer (${outcome.error})` };
    return { ...gone, wait: outcome.work };
  }

  async function sendMessage(p: Record<string, unknown>, ctx: Ctx) {
    const sent = await accept(p, ctx);
    if (!sent.returnImmediately && sent.wait) await within(sent.wait, s.blockMs);
    const view = await backend.load(sent.runId, ctx.caller);
    if (!view) throw new A2AError("InternalError", "The task started but can't be read back");
    const fresh = sent.created && sent.returnImmediately ? "submitted" : undefined;
    return { task: await taskOf(view, tasks.get(sent.runId), ctx.caller, { historyLength: sent.historyLength, fresh, note: sent.note }) };
  }

  // ── Reading and ending tasks ──

  async function getTask(p: Record<string, unknown>, ctx: Ctx) {
    const { view, rec } = await find(p.id, ctx.caller);
    return taskOf(view, rec, ctx.caller, { historyLength: historyLengthOf(p.historyLength) });
  }

  const encodeToken = (offset: number, snapshot: number) => Buffer.from(JSON.stringify({ o: offset, s: snapshot })).toString("base64url");
  function decodeToken(token: string): { offset: number; snapshot: number } {
    try {
      const t = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as { o?: unknown; s?: unknown };
      if (Number.isInteger(t.o) && (t.o as number) >= 0 && typeof t.s === "number" && Number.isFinite(t.s)) return { offset: t.o as number, snapshot: t.s };
    } catch {}
    throw bad("pageToken isn't one this agent gave: use the nextPageToken of a ListTasks answer");
  }

  async function listTasks(p: Record<string, unknown>, ctx: Ctx) {
    const pageSize = p.pageSize ?? 50;
    if (!Number.isInteger(pageSize) || (pageSize as number) < 1 || (pageSize as number) > 100) throw bad("pageSize is a whole number from 1 to 100");
    if (p.contextId !== undefined && typeof p.contextId !== "string") throw bad("contextId is a string");
    if (p.status !== undefined && !STATES.includes(p.status as string)) throw bad(`status is one of ${STATES.slice(1).join(", ")} (not ${quoted(String(p.status))})`);
    if (p.pageToken !== undefined && typeof p.pageToken !== "string") throw bad("pageToken is a string");
    if (p.includeArtifacts !== undefined && typeof p.includeArtifacts !== "boolean") throw bad("includeArtifacts is true or false");
    let after: number | undefined;
    if (p.statusTimestampAfter !== undefined) {
      after = typeof p.statusTimestampAfter === "string" ? Date.parse(p.statusTimestampAfter) : NaN;
      if (Number.isNaN(after)) throw bad("statusTimestampAfter is an ISO 8601 time, like 2026-01-31T10:00:00Z");
    }
    const historyLength = historyLengthOf(p.historyLength);
    const size = pageSize as number;
    const { offset, snapshot } = p.pageToken ? decodeToken(p.pageToken as string) : { offset: 0, snapshot: Date.now() };
    // Runs that began after the first page was served stay out of later pages, so paging doesn't shift under the client.
    let rows = (await backend.list(ctx.caller)).filter((r) => r.startedAt <= snapshot).sort((a, b) => b.updatedAt - a.updatedAt);
    if (after !== undefined) rows = rows.filter((r) => r.updatedAt >= after);
    if (p.contextId !== undefined) rows = rows.filter((r) => (tasks.get(r.runId)?.contextId ?? r.runId) === p.contextId);
    const wanted = p.status === undefined || p.status === "TASK_STATE_UNSPECIFIED" ? undefined : p.status;
    const loaded = new Map<string, RunView>();
    if (wanted) {
      const views = await Promise.all(rows.map(async (r) => [r.runId, await backend.load(r.runId, ctx.caller)] as const));
      for (const [id, v] of views) if (v) loaded.set(id, v);
      rows = rows.filter((r) => loaded.has(r.runId) && taskState(loaded.get(r.runId)!, tasks.get(r.runId)) === wanted);
    }
    const page = rows.slice(offset, offset + size);
    const out: Task[] = [];
    for (const r of page) {
      const view = loaded.get(r.runId) ?? (await backend.load(r.runId, ctx.caller));
      if (view) out.push(await taskOf(view, tasks.get(r.runId), ctx.caller, { historyLength, artifacts: p.includeArtifacts === true }));
    }
    return { tasks: out, nextPageToken: offset + size < rows.length ? encodeToken(offset + size, snapshot) : "", pageSize: size, totalSize: rows.length };
  }

  async function cancelTask(p: Record<string, unknown>, ctx: Ctx) {
    const { id, view, rec, owner } = await find(p.id, ctx.caller);
    const state = taskState(view, rec);
    // Canceling twice is canceling once.
    if (state === "TASK_STATE_CANCELED") return taskOf(view, rec, ctx.caller);
    const cannot = (why: string) => new A2AError("TaskNotCancelableError", why, { taskId: id });
    if (isTerminal(state)) throw cannot(`That task is already ${stateName(state)}`);
    const reason = "Canceled by the A2A client";
    if (view.status === "running") {
      if (!backend.stop(id, reason)) throw cannot("That task isn't running on this server, so it can't be stopped from here");
      await backend.settled(id);
    } else if (view.paused) {
      // A pause a person would answer is answered with a rejection; one that isn't (an event, a connection, a wallet value) is ended.
      if (pauseKind(view) === "gate" && !view.paused.wallet) {
        const outcome = await backend.answer(id, REJECT, { pauseId: view.paused.id });
        if ("error" in outcome) throw cannot(`That task is no longer waiting (${outcome.error})`);
        // A pipeline whose gate doesn't check the answer would go on: stop it.
        backend.stop(id, reason);
        await outcome.work;
      } else if (!(await backend.discard(id, reason))) throw cannot("That task is no longer waiting");
    } else throw cannot("That task can't be stopped from here");
    const canceled = tasks.cancel(id, { owner: owner ?? ctx.caller.owner, pipeline: view.pipeline });
    return taskOf((await backend.load(id, ctx.caller)) ?? view, canceled, ctx.caller);
  }

  // ── Streaming ──

  /**
   * Answer with an event stream: `first` (the task), then what changes until the task stops or waits for its client.
   * A client going away ends only the stream: the task's life doesn't depend on it.
   */
  function stream(o: { rpcId: RpcId; runId: string; first: Task; view: RunView; caller: A2ACaller; closeAfterFirst: boolean }): Response {
    const { runId, caller } = o;
    const enc = new TextEncoder();
    const ids = { taskId: runId, contextId: o.first.contextId ?? runId };
    let closed = false;
    let unwatch = () => {};
    let keepalive: ReturnType<typeof setInterval> | undefined;
    let wake: (() => void) | undefined;
    let nudged = false;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const end = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepalive);
      unwatch();
      open.delete(end);
      wake?.();
      try {
        controller.close();
      } catch {}
    };
    const write = (text: string) => {
      if (closed) return;
      try {
        controller.enqueue(enc.encode(text));
      } catch {
        end();
      }
    };
    const send = (r: StreamResponse) => write(`data: ${JSON.stringify(rpcResult(o.rpcId, r))}\n\n`);
    const nap = (ms: number) =>
      new Promise<void>((resolve) => {
        if (nudged) return resolve();
        const t = setTimeout(resolve, ms);
        wake = () => (clearTimeout(t), resolve());
      }).finally(() => {
        wake = undefined;
        nudged = false;
      });

    const run = async () => {
      send({ task: o.first });
      if (o.closeAfterFirst) return end();

      let stage: { pipeline: string; index: number; label: string } | undefined;
      let ending = false;
      unwatch = backend.watch(runId, (sig) => {
        if (sig.kind === "stage") stage = sig;
        else ending = true;
        nudged = true;
        wake?.();
      });
      // What makes one stretch of the task different from the next: its state, and for a pause which pause it is.
      const signature = (state: TaskState, v: RunView) => (INTERRUPTED_STATES.has(state) ? `${state}|${v.paused?.id ?? ""}|${v.paused?.waitingFor ?? ""}` : state);
      let last = signature(o.first.status.state, o.view);
      let reportedStage = "";
      let stageAt = 0;
      let first = true;
      while (!closed) {
        if (!first) await nap(stage && `${stage.index}:${stage.label}` !== reportedStage ? Math.max(0, stageAt + STAGE_EVERY_MS - Date.now()) : POLL_MS);
        first = false;
        if (closed) return;
        // Let the server finish its bookkeeping for a run that just stopped, so what we read is final.
        if (ending) {
          ending = false;
          await backend.settled(runId);
        }
        const view = await backend.load(runId, caller);
        if (!view) return end();
        const rec = tasks.get(runId);
        const now = signature(taskState(view, rec), view);
        if (now !== last) {
          last = now;
          const task = await taskOf(view, rec, caller);
          const artifact = task.artifacts?.[0];
          if (artifact) send({ artifactUpdate: { ...ids, artifact, lastChunk: true } });
          send({ statusUpdate: { ...ids, status: task.status } });
          const state = task.status.state;
          if (isTerminal(state) || INTERRUPTED_STATES.has(state)) return end();
        } else if (stage && `${stage.index}:${stage.label}` !== reportedStage && Date.now() - stageAt >= STAGE_EVERY_MS && taskState(view, rec) === "TASK_STATE_WORKING") {
          reportedStage = `${stage.index}:${stage.label}`;
          stageAt = Date.now();
          send({ statusUpdate: { ...ids, status: { state: "TASK_STATE_WORKING", message: stageMessage(stage, view.pipeline, ids), timestamp: timestamp() } } });
        }
      }
    };

    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        open.add(end);
        keepalive = setInterval(() => write(": keepalive\n\n"), options.keepaliveMs ?? KEEPALIVE_MS);
        keepalive.unref?.();
        run().catch((err: unknown) => {
          backend.logger.error(`[halo] A2A stream for run ${runId.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
          end();
        });
      },
      cancel: end,
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" } });
  }

  function needStreaming() {
    if (!s.streaming) throw new A2AError("UnsupportedOperationError", "This agent doesn't stream (its card says capabilities.streaming is false): use SendMessage and GetTask");
  }

  async function sendStreaming(call: Call, ctx: Ctx): Promise<Response> {
    needStreaming();
    const sent = await accept(call.params, ctx);
    const view = await backend.load(sent.runId, ctx.caller);
    if (!view) throw new A2AError("InternalError", "The task started but can't be read back");
    const rec = tasks.get(sent.runId);
    // A task just created is shown as it began (the stream then reports what happened); anything else as it stands.
    const first = await taskOf(view, rec, ctx.caller, { historyLength: sent.historyLength, fresh: sent.created ? "working" : undefined, note: sent.note });
    const state = first.status.state;
    const done = !sent.created && !sent.wait && (isTerminal(state) || INTERRUPTED_STATES.has(state));
    return stream({ rpcId: ctx.id, runId: sent.runId, first, view, caller: ctx.caller, closeAfterFirst: done });
  }

  async function subscribe(call: Call, ctx: Ctx): Promise<Response> {
    needStreaming();
    const { id, view, rec } = await find(call.params.id, ctx.caller);
    const state = taskState(view, rec);
    if (isTerminal(state)) throw new A2AError("UnsupportedOperationError", `That task is already ${stateName(state)}: there is nothing more to follow. Read it with GetTask`, { taskId: id });
    return stream({ rpcId: ctx.id, runId: id, first: await taskOf(view, rec, ctx.caller), view, caller: ctx.caller, closeAfterFirst: false });
  }

  // ── JSON-RPC ──

  const methods: Record<string, (p: Record<string, unknown>, ctx: Ctx) => Promise<unknown>> = {
    SendMessage: sendMessage,
    GetTask: getTask,
    ListTasks: listTasks,
    CancelTask: cancelTask,
    GetExtendedAgentCard: async (_p, ctx) => buildCard(cardOptions(), backend.pipelines(ctx.caller), true),
  };

  function readCall(item: unknown): Call | ReturnType<typeof rpcError> {
    const invalid = (id: RpcId, why: string) => rpcError(id, new A2AError("InvalidRequestError", `Request payload validation error: ${why}`));
    if (!isPlainObject(item)) return invalid(null, "a JSON-RPC request is an object");
    const id = item.id === undefined ? null : item.id;
    if (id !== null && typeof id !== "string" && typeof id !== "number") return invalid(null, "id is a string, a number or null");
    if (item.jsonrpc !== "2.0") return invalid(id as RpcId, 'jsonrpc is "2.0"');
    if (typeof item.method !== "string") return invalid(id as RpcId, "method is a string");
    if (item.params !== undefined && !isPlainObject(item.params)) return invalid(id as RpcId, "params is an object");
    return { id: id as RpcId, method: item.method, params: (item.params ?? {}) as Record<string, unknown> };
  }

  /** The error for a call that can't be answered, from whatever went wrong. */
  function failure(id: RpcId, err: unknown) {
    if (err instanceof A2AError) return rpcError(id, err);
    backend.logger.error(`[halo] A2A request failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    return rpcError(id, new A2AError("InternalError", "Internal error"));
  }

  /** Answer one call that isn't a stream. */
  async function answer(call: Call, ctx: Ctx, version: A2AError | undefined) {
    try {
      if (version) throw version;
      if (call.params.tenant !== undefined && call.params.tenant !== "") throw bad("tenant isn't used by this agent: leave it out");
      if (PUSH.has(call.method)) throw new A2AError("PushNotificationNotSupportedError", "This agent doesn't send push notifications (its card says so): use SubscribeToTask or poll GetTask");
      const handler = methods[call.method];
      if (!handler) throw new A2AError("MethodNotFoundError", STREAMING.has(call.method) ? "Method not available here: a streaming call can't be sent in a batch" : `Method not found: ${quoted(call.method)}`);
      return rpcResult(call.id, await handler(call.params, { ...ctx, id: call.id }));
    } catch (err) {
      return failure(call.id, err);
    }
  }

  async function handle(req: Request, caller: A2ACaller): Promise<Response> {
    let body: unknown;
    try {
      body = JSON.parse(await req.text());
    } catch {
      return json(rpcError(null, new A2AError("JSONParseError", "Invalid JSON payload")), 400);
    }
    const version = versionProblem(req, s.lenient);
    const ctx = { caller, request: req, id: null as RpcId };
    if (Array.isArray(body)) {
      if (!body.length) return json(rpcError(null, new A2AError("InvalidRequestError", "Request payload validation error: a batch has at least one request")), 400);
      const out = [];
      for (const item of body) {
        const call = readCall(item);
        out.push("method" in call ? await answer(call, ctx, version) : call);
      }
      return json(out);
    }
    const call = readCall(body);
    if (!("method" in call)) return json(call, 400);
    if (!STREAMING.has(call.method)) return json(await answer(call, ctx, version));
    try {
      if (version) throw version;
      if (call.params.tenant !== undefined && call.params.tenant !== "") throw bad("tenant isn't used by this agent: leave it out");
      return await (call.method === "SendStreamingMessage" ? sendStreaming : subscribe)(call, { ...ctx, id: call.id });
    } catch (err) {
      return json(failure(call.id, err));
    }
  }

  return {
    card,
    handle,
    close() {
      for (const end of [...open]) end();
    },
  };
}
