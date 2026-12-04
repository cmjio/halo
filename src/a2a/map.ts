/**
 * Between A2A and a Halo run: which skill a message asks for, the arguments it carries, and how a
 * run's state reads as a task. No I/O except reading file bytes through `readBlob`.
 */

import { parseTypeExpr, isOptionalType, type TypeExpr } from "../parser/type-expr.js";
import { ACCEPTED_MEDIA, isMediaRef, mapMedia, mediaLabel, MEDIA_TYPES, type MediaKind, type MediaRef } from "../runtime/media.js";
import type { ManifestParam } from "../remote/types.js";
import type { TaskRecord } from "./tasks.js";
import { A2AError, agentMessage, dataPart, partKind, textPart, timestamp, TERMINAL_STATES, type Artifact, type Message, type Part, type Task, type TaskState } from "./types.js";

/** Who is calling, as far as A2A needs to know. */
export interface A2ACaller {
  owner: string;
  admin: boolean;
  peer?: string;
}

/** A pipeline as a message names it: its name and parameters. */
export interface SkillSource {
  name: string;
  params: ManifestParam[];
}

/** Where a run stands, as the server reports it. */
export interface RunView {
  runId: string;
  pipeline: string;
  status: "running" | "paused" | "completed" | "halted" | "error" | "stopped";
  output?: unknown;
  error?: string;
  cost?: number;
  /** The condition of the gate that closed, for a halted run. */
  halted?: string;
  paused?: {
    waitingFor: string;
    message?: string;
    id?: string;
    /** A `|! yield` or an approval: a person at this instance answers it. */
    human: boolean;
    /** A pause to type or submit a wallet value: only Studio answers it. */
    wallet: boolean;
  };
  /** ms since the epoch: the last thing the run did. */
  updatedAt: number;
  /** Only for a caller who may have them (never a peer). */
  approveUrl?: string;
  connectUrl?: string;
}

export type BlobReader = (sha256: string) => Promise<Uint8Array | undefined>;

// ── The request ──

const CONTEXT_ID = /^[\w.:-]{1,128}$/;
export const validContextId = (s: string) => CONTEXT_ID.test(s);

const quoted = (s: string) => JSON.stringify(s.length > 60 ? `${s.slice(0, 60)}...` : s);

/** Which skill a request asks for, or the InvalidParamsError that lists the ones the caller may call (the same for an unknown skill and one it may not call). */
export function chooseSkill(o: { paramsMetadata?: unknown; message: Message; entry?: string; callable: string[] }): string {
  const offered = o.callable.length ? `This agent offers: ${[...o.callable].sort().join(", ")}` : "This agent offers no skills to you";
  const named = [o.paramsMetadata, o.message.metadata].map((m) => (m && typeof m === "object" ? (m as Record<string, unknown>).skill : undefined)).find((s) => s !== undefined);
  if (named !== undefined) {
    if (typeof named !== "string" || !o.callable.includes(named)) throw new A2AError("InvalidParamsError", `Unknown skill ${typeof named === "string" ? quoted(named) : "(not a string)"}. ${offered}`);
    return named;
  }
  if (o.entry && o.callable.includes(o.entry)) return o.entry;
  if (o.callable.length === 1) return o.callable[0]!;
  throw new A2AError("InvalidParamsError", `Say which skill to run: set metadata.skill to one of its ids. ${offered}`);
}

/** The media a parameter takes: its kind, and whether it takes a list. */
function mediaParam(type: string): { kind: MediaKind; list: boolean } | undefined {
  const named = (t: TypeExpr) => {
    const term = t.terms.length === 1 ? t.terms[0] : undefined;
    return term?.kind === "named" ? term : undefined;
  };
  const text = type.trim().replace(/\?$/, "");
  const brackets = text.endsWith("[]");
  const term = named(parseTypeExpr(brackets ? text.slice(0, -2) : text));
  if (!term) return undefined;
  const direct = !term.args.length ? MEDIA_TYPES[term.name] : undefined;
  if (direct) return { kind: direct, list: brackets };
  const inner = /^(array|list)$/i.test(term.name) && term.args.length === 1 ? named(term.args[0]!) : undefined;
  const kind = inner && !inner.args.length ? MEDIA_TYPES[inner.name] : undefined;
  return kind ? { kind, list: true } : undefined;
}

const isTextType = (type: string) => parseTypeExpr(type).terms.every((t) => t.kind === "literal" || /^(string|text)$/i.test(t.name));
const isScalarType = (type: string) => parseTypeExpr(type).terms.every((t) => t.kind === "literal" || /^(string|text|number|float|integer|int|boolean|bool)$/i.test(t.name));

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const MEDIA_TYPE = /^[\w.+-]+\/[\w.+-]+$/;

/**
 * The arguments a message carries for a skill. A `data` object supplies parameters by name; files (`raw`
 * parts, in order) fill its Image, Document, Audio and Video parameters as data: URIs; text (or a `data`
 * value that isn't an object) fills the first other parameter still empty. Remote files (`url` parts)
 * are never fetched.
 */
export function argumentsFor(skill: SkillSource, parts: Part[]): Record<string, unknown> {
  const bad = (why: string): never => {
    throw new A2AError("InvalidParamsError", `${skill.name}: ${why}`);
  };
  const args: Record<string, unknown> = {};
  const media = new Map<string, NonNullable<ReturnType<typeof mediaParam>>>();
  for (const p of skill.params) {
    const m = mediaParam(p.type);
    if (m) media.set(p.name, m);
  }
  const names = new Set(skill.params.map((p) => p.name));
  const loose: unknown[] = [];
  const files: Array<{ mediaType: string; raw: string }> = [];
  let text = "";
  for (const [i, p] of parts.entries()) {
    switch (partKind(p)) {
      case "url":
        throw new A2AError("ContentTypeNotSupportedError", `parts[${i}] is a url part: Halo doesn't fetch remote files. Send the bytes in a raw part (base64) instead`);
      case "raw": {
        const mediaType = (p.mediaType ?? "application/octet-stream").toLowerCase();
        if (!MEDIA_TYPE.test(mediaType)) bad(`parts[${i}] has a mediaType that isn't a media type (${quoted(mediaType)})`);
        if (typeof p.raw !== "string" || !BASE64.test(p.raw.replace(/\s+/g, ""))) bad(`parts[${i}].raw isn't base64`);
        files.push({ mediaType, raw: p.raw!.replace(/\s+/g, "") });
        break;
      }
      case "data":
        if (p.data !== null && typeof p.data === "object" && !Array.isArray(p.data)) {
          const obj = p.data as Record<string, unknown>;
          const matched = Object.keys(obj).filter((k) => names.has(k));
          for (const k of matched) args[k] = obj[k];
          // Like a webhook body: an object that names none of the parameters is the value of the only one (if that isn't a plain string, number or the like).
          const only = skill.params.length === 1 ? skill.params[0]! : undefined;
          if (!matched.length && only && !media.has(only.name) && !isScalarType(only.type)) args[only.name] = obj;
        } else loose.push(p.data);
        break;
      case "text":
        text = text ? `${text}\n${p.text}` : p.text!;
        break;
    }
  }
  // Files are for the media parameters nobody named.
  const freeMedia = skill.params.filter((p) => media.has(p.name) && !Object.hasOwn(args, p.name));
  const uri = (f: { mediaType: string; raw: string }) => `data:${f.mediaType};base64,${f.raw}`;
  for (let i = 0; i < files.length; ) {
    const p = freeMedia.shift();
    if (!p) return bad(`it has no Image, Document, Audio or Video parameter left for the file in parts (${files.length - i} too many); its parameters are ${describe(skill)}`);
    if (media.get(p.name)!.list) {
      args[p.name] = files.slice(i).map(uri);
      break;
    }
    args[p.name] = uri(files[i++]!);
  }
  // A file's address is never fetched: media given by name must be inline too.
  for (const [name, m] of media) {
    const v = args[name];
    const given = Array.isArray(v) ? v : v === undefined ? [] : [v];
    if (given.some((x) => typeof x === "string" && !x.startsWith("data:"))) bad(`${name} is ${m.list ? "a list of " : ""}${m.kind} data: send the file in a raw part (base64), or as a data: URI. Halo doesn't fetch remote files`);
  }
  // Text, or a bare data value, fills the first parameter that is still empty.
  const free = skill.params.find((p) => !media.has(p.name) && !Object.hasOwn(args, p.name));
  const spoken = loose.length ? (loose.length === 1 ? loose[0] : loose) : text.trim() ? text : undefined;
  if (spoken !== undefined && free) {
    if (loose.length || isTextType(free.type)) args[free.name] = spoken;
    else {
      try {
        args[free.name] = JSON.parse(text);
      } catch {
        bad(`its first parameter ${free.name} is ${free.type}, so a text message has to be JSON for one (or send a data part with ${free.name}); this text isn't`);
      }
    }
  }
  const missing = skill.params.filter((p) => !Object.hasOwn(args, p.name) && !isOptionalType(p.type)).map((p) => p.name);
  if (missing.length) bad(`missing ${missing.join(", ")}. Send a data part with ${missing.length > 1 ? "them" : "it"} by name${media.size ? " (files go in raw parts)" : ""}; its parameters are ${describe(skill)}`);
  return args;
}

const describe = (skill: SkillSource) => (skill.params.length ? skill.params.map((p) => `${p.name}: ${p.type}`).join(", ") : "none");

/** Media types Halo can answer with, for `acceptedOutputModes`. */
const PRODUCES = ["text/plain", "application/json", ...Object.values(ACCEPTED_MEDIA).flat()];

/** Refuse a client that accepts none of what Halo produces (an empty list accepts anything). */
export function checkOutputModes(modes: unknown): void {
  if (modes === undefined) return;
  if (!Array.isArray(modes) || modes.some((m) => typeof m !== "string")) throw new A2AError("InvalidParamsError", "configuration.acceptedOutputModes is a list of media types");
  if (!modes.length) return;
  const ok = (modes as string[]).some((raw) => {
    const m = raw.split(";")[0]!.trim().toLowerCase();
    if (m === "*/*" || PRODUCES.includes(m)) return true;
    return m.endsWith("/*") && PRODUCES.some((p) => p.startsWith(m.slice(0, -1)));
  });
  if (!ok) throw new A2AError("ContentTypeNotSupportedError", `None of the accepted output modes (${(modes as string[]).map(quoted).join(", ")}) is something Halo produces: ${PRODUCES.slice(0, 2).join(", ")}, and images and documents as files`);
}

// ── The task ──

export type PauseKind = "gate" | "listen" | "connection";

export function pauseKind(v: RunView): PauseKind | undefined {
  if (!v.paused) return undefined;
  if (v.paused.waitingFor.startsWith("connect:")) return "connection";
  return v.paused.human ? "gate" : "listen";
}

/** The A2A state of a run. A canceled task stays canceled, whatever the run did after. */
export function taskState(v: RunView, rec?: TaskRecord): TaskState {
  if (rec?.canceledAt || v.status === "stopped") return "TASK_STATE_CANCELED";
  switch (v.status) {
    case "running":
      return "TASK_STATE_WORKING";
    case "completed":
      return "TASK_STATE_COMPLETED";
    case "halted":
      return "TASK_STATE_REJECTED";
    case "error":
      return "TASK_STATE_FAILED";
    case "paused":
      return pauseKind(v) === "connection" ? "TASK_STATE_AUTH_REQUIRED" : "TASK_STATE_INPUT_REQUIRED";
  }
}

export const isTerminal = (state: TaskState) => TERMINAL_STATES.has(state);

/** What the agent says about the task's state, when it has something to say. */
export function statusMessage(v: RunView, state: TaskState, ids: { taskId: string; contextId: string }, peer: boolean): Message | undefined {
  const say = (text: string) => agentMessage(text, ids);
  switch (state) {
    case "TASK_STATE_CANCELED":
      return say("The task was canceled.");
    case "TASK_STATE_REJECTED":
      return say(`${v.pipeline} halted: ${v.halted ? `its gate "${v.halted}" closed` : "a gate closed"}, so the work wasn't carried out.`);
    case "TASK_STATE_FAILED":
      return say(v.error || "The run failed.");
    case "TASK_STATE_AUTH_REQUIRED": {
      const connection = v.paused!.waitingFor.slice("connect:".length);
      return say(`Waiting for the connection "${connection}", which must be made out of band by a person at this instance: the calling agent can't provide it.${!peer && v.connectUrl ? ` Connect it at ${v.connectUrl}` : ""}`);
    }
    case "TASK_STATE_INPUT_REQUIRED":
      return pauseKind(v) === "listen"
        ? say(`Waiting for the event "${v.paused!.waitingFor}". Send a message to this task to continue it: a data part with the event's payload, or text.`)
        : say(`${v.paused!.message || "This step waits for approval."} A person at this instance answers this, not the calling agent.`);
    default:
      return undefined;
  }
}

/** Bytes as a part. */
async function fileParts(refs: MediaRef[], readBlob: BlobReader): Promise<Part[]> {
  return Promise.all(
    refs.map(async (ref): Promise<Part> => {
      if (ref.url) return { url: ref.url, ...(ref.name ? { filename: ref.name } : {}), mediaType: ref.type };
      const bytes = await readBlob(ref.sha256);
      if (!bytes) throw new Error(`the bytes of ${mediaLabel(ref)} are missing`);
      return { raw: Buffer.from(bytes).toString("base64"), ...(ref.name ? { filename: ref.name } : {}), mediaType: ref.type };
    }),
  );
}

/** A run's output as the task's one artifact: text, structured data, or files. No output, no artifact. */
export async function outputArtifact(output: unknown, readBlob: BlobReader): Promise<Artifact | undefined> {
  if (output === undefined || output === null) return undefined;
  const artifact = (parts: Part[]): Artifact => ({ artifactId: "output", name: "output", parts });
  if (typeof output === "string") return artifact([textPart(output)]);
  if (isMediaRef(output)) return artifact(await fileParts([output], readBlob));
  if (Array.isArray(output) && output.length && output.every(isMediaRef)) return artifact(await fileParts(output as MediaRef[], readBlob));
  // Files inside something else go inline, as a peer gets them over the API.
  const inline = await mapMedia(output, async (ref) => {
    const bytes = await readBlob(ref.sha256);
    if (!bytes) throw new Error(`the bytes of ${mediaLabel(ref)} are missing`);
    return { ...ref, data: Buffer.from(bytes).toString("base64") };
  });
  return artifact([dataPart(inline)]);
}

export interface TaskOptions {
  view: RunView;
  rec?: TaskRecord;
  peer: boolean;
  readBlob: BlobReader;
  /** The client's `historyLength`: unset keeps all, 0 none, n the last n. */
  historyLength?: number;
  /** Leave the artifacts out (ListTasks asks for them explicitly). Default: included. */
  artifacts?: boolean;
  /** A task just created, shown as it was when created whatever the run has done since: submitted, or (in a stream's first event) working. */
  fresh?: "submitted" | "working";
  /** Replaces the status message (the task is as it was, with a word about the request). */
  note?: string;
}

/** A run as a Task. */
export async function buildTask(o: TaskOptions): Promise<Task> {
  const { rec } = o;
  const v: RunView = o.fresh ? { runId: o.view.runId, pipeline: o.view.pipeline, status: "running", updatedAt: o.view.updatedAt } : o.view;
  const ids = { taskId: v.runId, contextId: rec?.contextId ?? v.runId };
  let state: TaskState = o.fresh === "submitted" ? "TASK_STATE_SUBMITTED" : taskState(v, rec);
  let message = o.note ? agentMessage(o.note, ids) : statusMessage(v, state, ids, o.peer);
  let artifacts: Artifact[] | undefined;
  if (state === "TASK_STATE_COMPLETED" && o.artifacts !== false) {
    try {
      const a = await outputArtifact(v.output, o.readBlob);
      if (a) artifacts = [a];
    } catch (err) {
      state = "TASK_STATE_FAILED";
      message = agentMessage(`${v.pipeline} finished, but its output couldn't be sent: ${err instanceof Error ? err.message : String(err)}`, ids);
    }
  }
  const history = o.historyLength === 0 ? [] : o.historyLength === undefined ? (rec?.history ?? []) : (rec?.history ?? []).slice(-o.historyLength);
  const halo = {
    runId: v.runId,
    pipeline: v.pipeline,
    ...(v.cost !== undefined ? { cost: v.cost } : {}),
    ...(v.paused ? { waitingFor: v.paused.waitingFor } : {}),
    // A link answers a pause for whoever opens it: only this instance's people get one.
    ...(!o.peer && v.approveUrl ? { approveUrl: v.approveUrl } : {}),
    ...(!o.peer && v.connectUrl ? { connectUrl: v.connectUrl } : {}),
  };
  return {
    id: v.runId,
    contextId: ids.contextId,
    status: { state, ...(message ? { message } : {}), timestamp: timestamp(Math.max(v.updatedAt, rec?.canceledAt ?? 0)) },
    ...(artifacts ? { artifacts } : {}),
    ...(history.length ? { history } : {}),
    metadata: { halo },
  };
}

/** The status message of a stage starting. */
export function stageMessage(e: { pipeline: string; index: number; label: string }, top: string, ids: { taskId: string; contextId: string }): Message {
  return agentMessage(`Running stage ${e.index + 1}: ${e.label}${e.pipeline !== top ? ` (in ${e.pipeline})` : ""}`, ids);
}
