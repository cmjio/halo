/**
 * The `A2A` tool provider: calls a remote agent over A2A 1.0 (JSON-RPC), as a client.
 *
 *   tool Benefits : A2A(url: "https://hr-agents.corp.example", skill: "benefits-faq",
 *                       effects: "read", maxCost: 0.25, apiKey: Env.HR_AGENT_TOKEN)
 *
 * A2A treats the remote agent as opaque, so Halo's plan, effects, policies and cost caps can't see
 * inside it. The declaration states what a call may do instead: `effects:` (required, since a remote
 * can't be trusted to say) is the effect `halo plan` and policies see, and `maxCost:` is what the
 * author accepts a call to cost. A remote reports no cost, so Halo can't enforce `maxCost:`.
 *
 * The agent card's digest is pinned in halo.lock (`halo a2a lock`), and a call whose card has
 * changed is refused before anything is sent. A call is `SendMessage` (returning at once), then
 * `GetTask` until the task is done. What the agent says is untrusted text and data: it is returned
 * as a value, never read as an instruction, and URLs in it are never fetched.
 *
 * A task that needs input is held for `hold_ms`, then pauses this run through services.approve():
 * the answer is the text to send it (not an approval), and a rejection cancels the task. The
 * message's `messageId` is the call's idempotency key, so when this stage runs again after the run
 * resumes (or a restart) an agent that dedupes on `messageId` (the specification only says it MAY)
 * attaches to the same task. One that doesn't starts a new task each time, so Halo never retries a
 * call after sending it unless the declaration says `idempotent: true`.
 */

import { HaloError } from "../runtime/errors.js";
import { mapMedia, MediaBytes, mediaLabel, isMediaRef, type MediaRef } from "../runtime/media.js";
import type { ProviderInfo, ToolCall, ToolEffect, ToolMethod, ToolProvider, ToolServices } from "../runtime/tools.js";
import { isPlainObject, sleep } from "../runtime/values.js";
import { TOOL_EFFECTS } from "../parser/builtins.js";
import { envValue } from "../remote/project.js";
import { cancelTask, changesOf, chooseInterface, clip, fetchCard, getTask, scrubbed, sendMessage, urlProblem, type Endpoint, type Wire } from "./client.js";
import { a2aKey, cardDigest, dataPart, partKind, textOf, textPart, type A2aPins, type AgentCard, type AgentInterface, type Message, type Part, type SendMessageRequest, type Task } from "./types.js";

/** The provider's name in a `tool X : A2A(...)` declaration. */
export const A2A_PROVIDER = "A2A";

export interface A2AProviderOptions {
  /** The pins in halo.lock (`a2a`), read each time they are used so a new pin shows without a restart. */
  lock?: () => A2aPins | undefined;
  /** Environment variables, for `Env.NAME` addresses and tokens. */
  env?: Record<string, string | undefined>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_MS = 600_000;
const DEFAULT_HOLD_MS = 120_000;
const DEFAULT_POLL_MS = 1000;
const MAX_POLL_MS = 5000;
const STOP_TIMEOUT_MS = 5000;

/** Failed polls in a row that are tolerated: a poll repeats nothing, so a blip needn't fail the call. */
const POLL_RETRIES = 2;
const METHODS = ["ask", "send"] as const;
const ARGUMENTS = ["message", "data", "skill", "context"];
const ACCEPTED = ["text/plain", "application/json"];

type Config = (name: string | number) => unknown;

interface Settings {
  url: string;
  skill?: string;
  effects: ToolEffect;
  maxCost?: number;
  apiKey?: string;
  pin: boolean;
  timeoutMs: number;
  maxMs: number;
  holdMs: number;
  pollMs: number;
  idempotent: boolean;
  insecure: boolean;
}

const configError = (tool: string, message: string): never => {
  throw new HaloError(`Tool "${tool}": ${message}`, { code: "TOOL_CONFIG" });
};

const isEffect = (v: unknown): v is ToolEffect => (TOOL_EFFECTS as readonly unknown[]).includes(v);

function settingsOf(tool: string, config: Config): Settings {
  const bad = (message: string) => configError(tool, message);
  const first = config(0);
  const named = config("url");
  if (named !== undefined && first !== undefined) bad(`A2A takes its address once: either as the first argument or as url:`);
  const url = named ?? first;
  if (url === undefined) bad(`A2A needs the agent's address: url: "https://hr-agents.corp.example"`);
  if (typeof url !== "string" || !url.trim()) bad(`url: must be an address like "https://hr-agents.corp.example"`);
  const effects = config("effects");
  if (!isEffect(effects)) bad(`effects: is required and is one of ${TOOL_EFFECTS.join(", ")}: Halo can't see what a remote agent does, so the declaration says what a call may do`);
  const skill = config("skill");
  if (skill !== undefined && skill !== null && (typeof skill !== "string" || !skill.trim())) bad(`skill: must be the id of one of the agent's skills, in quotes`);
  // hold_ms: 0 pauses this run at once; maxCost: 0 says a call costs nothing. The rest must be above 0.
  const number = (name: string, fallback?: number): number | undefined => {
    const v = config(name);
    if (v === undefined || v === null) return fallback;
    const n = typeof v === "string" && v.trim() ? Number(v) : v;
    const zeroOk = name === "hold_ms" || name === "maxCost";
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || (n === 0 && !zeroOk)) bad(`${name}: must be a number ${zeroOk ? "of 0 or more" : "more than 0"}`);
    return n as number;
  };
  const flag = (name: string, fallback: boolean): boolean => {
    const v = config(name);
    if (v === undefined || v === null) return fallback;
    if (typeof v !== "boolean") bad(`${name}: must be true or false`);
    return v as boolean;
  };
  const apiKey = config("apiKey");
  if (apiKey !== undefined && apiKey !== null && typeof apiKey !== "string") bad(`apiKey: must be a token, usually apiKey: Env.NAME`);
  const maxCost = number("maxCost");
  return {
    url: (url as string).trim(),
    ...(typeof skill === "string" ? { skill: skill.trim() } : {}),
    effects: effects as ToolEffect,
    ...(maxCost !== undefined ? { maxCost } : {}),
    ...(typeof apiKey === "string" && apiKey ? { apiKey } : {}),
    pin: flag("pin", true),
    timeoutMs: number("timeout_ms", DEFAULT_TIMEOUT_MS)!,
    maxMs: number("max_ms", DEFAULT_MAX_MS)!,
    holdMs: number("hold_ms", DEFAULT_HOLD_MS)!,
    pollMs: number("poll_ms", DEFAULT_POLL_MS)!,
    idempotent: flag("idempotent", false),
    insecure: flag("insecure", false),
  };
}

function envName(value: { kind: string; value?: unknown; path?: string[] } | undefined): string | undefined {
  if (value?.kind === "ref" && value.path?.[0] === "Env") return value.path[1];
  if (value?.kind === "string" && typeof value.value === "string") return /^Env\.([A-Za-z_]\w*)$/.exec(value.value.trim())?.[1];
  return undefined;
}

// ── Methods ──

const money = (usd: number) => `$${usd >= 0.01 ? usd.toFixed(2) : usd.toFixed(4)}`;

/** `ask` and `send`: what a call may do and cost is what the declaration says, since Halo can't see inside the agent. */
function methodsOf(effect: ToolEffect, maxCost: number | null): ToolMethod[] {
  const description = `Send a message to the remote A2A agent and return what it answers. Halo can't see inside the agent: the declaration says this call is "${effect}"${maxCost === null ? ", and its cost is unknown (the declaration has no maxCost:)" : `, and accepts up to ${money(maxCost)} for it (maxCost:, which Halo can't enforce: an agent reports no cost)`}. The agent may ask for input, which pauses the run.`;
  return METHODS.map((name) => ({
    name,
    description,
    params: {
      type: "object",
      properties: {
        message: { type: "string", description: "The text to send. By default the value flowing in, when it is text." },
        data: { type: "object", description: "Structured data to send as a data part. By default the value flowing in, when it is an object." },
        skill: { type: "string", description: "The id of the agent's skill to use (default: the declaration's skill:)." },
        context: { type: "string", description: "A context id from an earlier answer, to continue that conversation." },
      },
      required: [],
    },
    effect,
    maxCost,
    pauses: "the remote agent may ask for input",
  }));
}

// ── What is sent ──

interface Outgoing {
  parts: Part[];
  skill?: string;
  context?: string;
}

/** The parts of a call: the text (a string flowing in or message:), the data (an object flowing in or data:), and each file as a raw part. */
async function outgoing(call: ToolCall, label: string, services: ToolServices): Promise<Outgoing> {
  const bad = (message: string) => new HaloError(`${label}: ${message}`, { code: "TOOL_ARGUMENT" });
  const [first, ...more] = call.positional;
  if (more.length) throw bad(`pass the message first and the rest by name, e.g. ${label}("question", skill: "benefits-faq")`);
  const unknown = Object.keys(call.named).filter((k) => !ARGUMENTS.includes(k));
  if (unknown.length) throw bad(`it takes ${ARGUMENTS.map((a) => `${a}:`).join(", ")} (not ${unknown.join(", ")})`);
  for (const key of ["skill", "context"] as const) {
    if (call.named[key] !== undefined && (typeof call.named[key] !== "string" || !call.named[key])) throw bad(`${key}: must be text`);
  }

  const files: MediaRef[] = [];
  let text: unknown = call.named.message;
  let data: unknown = call.named.data;
  if (first !== undefined && first !== null) {
    if (isMediaRef(first)) files.push(first);
    else if (Array.isArray(first) && first.length && first.every(isMediaRef)) files.push(...first);
    else if (typeof first === "string") text ??= first;
    else if (typeof first === "object") data ??= first;
    else text ??= String(first);
  }
  if (text !== undefined && typeof text !== "string") throw bad(`message: must be text (use data: for an object)`);

  const parts: Part[] = [];
  if (text) parts.push(textPart(text as string));
  if (data !== undefined && data !== null) {
    // A file inside the data goes as its own part, and the data names it by label.
    parts.push(dataPart(await mapMedia(data, async (ref) => (files.push(ref), mediaLabel(ref)))));
  }
  for (const ref of new Map(files.map((f) => [f.sha256, f])).values()) {
    if (!services.media) throw new HaloError(`${label}: this runtime can't read the files its runs hold, so ${mediaLabel(ref)} can't be sent`, { code: "TOOL_CONFIG" });
    parts.push({ raw: Buffer.from(await services.media(ref)).toString("base64"), ...(ref.name ? { filename: ref.name } : {}), mediaType: ref.type });
  }
  if (!parts.length) throw bad(`there is nothing to send: pass a message (text), data: or a file`);
  return { parts, ...(typeof call.named.skill === "string" ? { skill: call.named.skill } : {}), ...(typeof call.named.context === "string" ? { context: call.named.context } : {}) };
}

const DECLINE = /^\s*(?:reject|rejected|cancel|canceled|cancelled|deny|denied|decline|declined|false)\s*$/i;

/** An answer that says not to go on. Words like "yes" and "no" aren't it: they are what to tell the agent. */
function isDecline(answer: unknown): boolean {
  if (answer === false) return true;
  if (typeof answer === "string") return DECLINE.test(answer);
  return isPlainObject(answer) && (answer.approved === false || answer.action === "reject" || answer.status === "rejected");
}

/** The parts of a person's answer to the agent's question: text, or a `{ answer }` / `{ text }` object, or other data. */
function answerParts(answer: unknown, label: string, agent: string): Part[] {
  const said = isPlainObject(answer) && (typeof answer.answer === "string" || typeof answer.text === "string") ? (answer.answer ?? answer.text) : answer;
  if (typeof said === "string") {
    if (!said.trim()) throw new HaloError(`${label}: the answer to ${agent}'s question was empty: answer with the text to send it, or reject to cancel the task`, { code: "TOOL_ARGUMENT" });
    return [textPart(said)];
  }
  if (isPlainObject(answer) || Array.isArray(answer)) return [dataPart(answer)];
  throw new HaloError(`${label}: the answer to ${agent}'s question has to be text to send it (or reject to cancel the task), not ${JSON.stringify(answer)}`, { code: "TOOL_ARGUMENT" });
}

// ── What comes back ──

/**
 * A result from parts: one text part is its string, one data part its value, anything else
 * `{ parts }` with text as strings, data as values, files as media and URLs as plain data. A URL is
 * never fetched: it is the agent's to say, not Halo's to follow.
 */
function resultOf(parts: Part[]): unknown {
  const known = parts.filter((p) => partKind(p));
  const value = (p: Part): unknown => {
    switch (partKind(p)) {
      case "text":
        return p.text;
      case "data":
        return p.data;
      case "raw":
        return new MediaBytes(Buffer.from(p.raw!, "base64"), { name: p.filename });
      default:
        return { url: p.url, ...(p.filename ? { filename: p.filename } : {}), ...(p.mediaType ? { mediaType: p.mediaType } : {}) };
    }
  };
  if (known.length === 1 && ["text", "data"].includes(partKind(known[0]!)!)) return value(known[0]!);
  return { parts: known.map(value) };
}

/** A finished task's result: its artifacts' parts, else what the status message says. */
function taskResult(task: Task): unknown {
  const parts = (task.artifacts ?? []).flatMap((a) => (Array.isArray(a.parts) ? a.parts : []));
  return parts.length ? resultOf(parts) : textOf(task.status.message?.parts);
}

const STATES: Record<string, string> = { TASK_STATE_SUBMITTED: "submitted", TASK_STATE_WORKING: "working", TASK_STATE_INPUT_REQUIRED: "waiting for input", TASK_STATE_UNSPECIFIED: "working" };

// ── The provider ──

interface Loaded {
  card: AgentCard;
  iface: AgentInterface;
  digest: string;
  etag?: string;
  at: number;
}

export function createA2AProvider(options: A2AProviderOptions = {}): { provider: ToolProvider; info: ProviderInfo } {
  const environ = () => options.env ?? Bun.env;
  const pins = () => options.lock?.() ?? {};
  const cards = new Map<string, Loaded>();

  /**
   * The card, asked for before every call. A copy this provider already holds only saves the download (a 304 answers a
   * request with its ETag): the pin is checked against what the agent says now, so a card that changes is caught on the next call.
   */
  async function cardAt(base: string, wire: Wire, insecure: boolean): Promise<Loaded> {
    const key = `${base}\n${wire.token ?? ""}`;
    const have = cards.get(key);
    const got = await fetchCard(base, wire, have?.etag);
    if (!got) {
      have!.at = Date.now();
      return have!;
    }
    const loaded: Loaded = { card: got.card, iface: chooseInterface(got.card, base, insecure), digest: await cardDigest(got.card), ...(got.etag ? { etag: got.etag } : {}), at: Date.now() };
    cards.set(key, loaded);
    return loaded;
  }

  const provider: ToolProvider = async (call: ToolCall, services: ToolServices) => {
    const tool = call.tool.name;
    const label = `${tool}.${call.method}`;
    if (!(METHODS as readonly string[]).includes(call.method)) throw new HaloError(`${label}: A2A tools have ask and send (they are the same), not ${call.method}`, { code: "TOOL_METHOD" });
    const s = settingsOf(tool, call.config);
    const env = environ();

    const written = envValue(s.url, env) ?? "";
    if (!written) configError(tool, `url: ${s.url} has no value; set ${envName({ kind: "string", value: s.url }) ?? "it"}`);
    const base = written.trim().replace(/\/+$/, "");
    const problem = urlProblem(base, s.insecure);
    if (problem) configError(tool, problem);
    const key = a2aKey(base);
    const pin = s.pin ? pins()[key] : undefined;
    if (s.pin && !pin) throw new HaloError(`Tool "${tool}" isn't pinned: run \`halo a2a lock\` (the pin in halo.lock is the agent card this tool was approved against; pin: false turns that check off)`, { code: "TOOL_CONFIG" });

    const tokenName = envName(call.tool.argList.find((a) => a.name === "apiKey")?.value);
    const token = s.apiKey;
    if (!token && call.tool.argList.some((a) => a.name === "apiKey")) throw new HaloError(`${label} needs a token for ${base}: set ${tokenName ?? "apiKey:"}`, { code: "A2A_AUTH" });
    if (token) services.oauth?.secret(tokenName ?? `${tool}.apiKey`, token);
    const scrub = scrubbed({ token });

    const deadline = Date.now() + s.maxMs;
    const budget = () => Math.max(1, Math.min(s.timeoutMs, deadline - Date.now()));
    const wire = (retryable: boolean, over: Partial<Wire> = {}): Wire => ({ fetch: services.fetch, token, signal: call.signal, timeoutMs: budget(), label, retryable, ...over });

    // The card is read before anything is sent, and must be the one that was pinned.
    const { card, iface, digest } = await cardAt(base, wire(true), s.insecure);
    if (pin && pin.digest !== digest) {
      const changes = changesOf(pin, card, iface, digest);
      throw new HaloError(`${label}: ${card.name}'s agent card has changed since it was pinned${changes.length ? ` (${changes.slice(0, 3).map((c) => c.text).join("; ")}${changes.length > 3 ? "; ..." : ""})` : ""}. Nothing was sent. Run \`halo a2a diff\` to see what changed, then \`halo a2a lock\` to accept it`, { code: "A2A_DRIFT" });
    }

    const out = await outgoing(call, label, services);
    const skill = out.skill ?? s.skill;
    // A card that lists no skills (a public card may leave them out) can't say which exist.
    if (skill && card.skills.length && !card.skills.some((k) => k.id === skill)) {
      throw new HaloError(`${label}: ${card.name} has no skill "${skill}" (it has ${card.skills.map((k) => k.id).join(", ")})`, { code: "A2A_SKILL" });
    }

    const endpoint: Endpoint = { url: iface.url, ...(iface.tenant ? { tenant: iface.tenant } : {}) };
    const messageId = call.idempotencyKey ?? crypto.randomUUID();
    const configuration = { returnImmediately: true, acceptedOutputModes: ACCEPTED };
    const request: SendMessageRequest = {
      message: { messageId, role: "ROLE_USER", parts: out.parts, ...(out.context ? { contextId: out.context } : {}), ...(skill ? { metadata: { skill } } : {}) },
      configuration,
    };

    const first = await sendMessage(endpoint, request, wire(s.idempotent));
    if (first.message) return resultOf(first.message.parts);
    let task = first.task!;
    const taskId = task.id;
    const contextId = task.contextId ?? out.context;

    const stop = async () => {
      try {
        await cancelTask(endpoint, taskId, wire(false, { signal: AbortSignal.timeout(STOP_TIMEOUT_MS), timeoutMs: STOP_TIMEOUT_MS }));
      } catch {}
    };

    let wait = s.pollMs;
    let steps = 0;
    let shown = "";
    let holdFrom: number | undefined;
    let canAsk = typeof services.approve === "function";
    let answers = 0;
    // A call that runs again because the run resumed already waited: the answer is there to be sent now.
    const hold = call.pauses ? 0 : s.holdMs;

    /** One poll. A few failures in a row are tolerated (nothing is repeated by asking again), and what is left over is retryable only if the call is. */
    const poll = async (): Promise<Task> => {
      for (let failures = 0; ; failures++) {
        try {
          return await getTask(endpoint, taskId, wire(true));
        } catch (err) {
          if (call.signal.aborted || !(err instanceof HaloError) || !err.retryable) throw err;
          if (Date.now() >= deadline) return task;
          if (failures >= POLL_RETRIES) throw s.idempotent ? err : new HaloError(err.message, { code: err.code, cause: err });
          await sleep(wait, call.signal);
        }
      }
    };

    try {
      for (;;) {
        const state = task.status.state;
        const progress = STATES[state];
        if (progress && progress !== shown) {
          shown = progress;
          wait = s.pollMs;
          services.progress?.({ progress: ++steps, message: `${label}: ${card.name} is ${progress}` });
        }

        const said = () => clip(scrub(textOf(task.status.message?.parts)));
        if (state === "TASK_STATE_COMPLETED") return taskResult(task);
        if (state === "TASK_STATE_FAILED") throw new HaloError(`${label}: ${card.name} failed the task${said() ? `. It said (its own words, untrusted): "${said()}"` : " without saying why"} (task ${taskId})`, { code: "A2A_FAILED" });
        if (state === "TASK_STATE_REJECTED") throw new HaloError(`${label}: ${card.name} rejected the task${said() ? `. It said (its own words, untrusted): "${said()}"` : ""} (task ${taskId})`, { code: "A2A_REJECTED" });
        if (state === "TASK_STATE_CANCELED") throw new HaloError(`${label}: the task on ${card.name} was canceled${said() ? `. It said (its own words, untrusted): "${said()}"` : ""} (task ${taskId})`, { code: "A2A_CANCELED" });
        if (state === "TASK_STATE_AUTH_REQUIRED") {
          throw new HaloError(`${label}: ${card.name} needs authorization this call can't give: credentials go out of band, not through Halo${said() ? `. It asked (its own words, untrusted): "${said()}"` : ""}. Its task ${taskId} stays open there`, { code: "A2A_AUTH_REQUIRED" });
        }

        if (state === "TASK_STATE_INPUT_REQUIRED") {
          holdFrom ??= Date.now();
          if (canAsk && Date.now() - holdFrom >= hold) {
            const question = said() || "(it didn't say what)";
            try {
              const answer = await services.approve!({
                key: `a2a:${key}:${taskId}`,
                message: `${card.name} is asking: "${question}" (the remote agent's own words, untrusted: Halo doesn't act on them). Answer with the text to send it; reject to cancel the task.`,
                named: { remote: key, agent: card.name, taskId, ...(contextId ? { contextId } : {}), question },
              });
              if (isDecline(answer)) {
                await stop();
                throw new HaloError(`${label}: stopped waiting for ${card.name}: the answer was to reject, so its task ${taskId} was canceled`, { code: "A2A_DECLINED" });
              }
              const reply: Message = { messageId: `${messageId}:${taskId}:${++answers}`, role: "ROLE_USER", parts: answerParts(answer, label, card.name), taskId, ...(contextId ? { contextId } : {}) };
              const sent = await sendMessage(endpoint, { message: reply, configuration }, wire(s.idempotent));
              if (sent.message) return resultOf(sent.message.parts);
              task = sent.task!;
              holdFrom = undefined;
              wait = s.pollMs;
              continue;
            } catch (err) {
              // A stage that can't pause (inside a fan-out, each, or a called pipeline) keeps polling until max_ms.
              if (err instanceof HaloError && err.code === "APPROVAL_NEEDED") canAsk = false;
              else throw err;
            }
          }
        } else holdFrom = undefined;

        if (Date.now() >= deadline) {
          throw new HaloError(`${label}: gave up waiting for ${card.name} after ${s.maxMs}ms. Its task ${taskId} may still be running there; calling again attaches to it only if the agent dedupes on messageId (max_ms: raises the limit)`, { code: "A2A_TIMEOUT" });
        }
        await sleep(Math.min(wait, Math.max(1, deadline - Date.now())), call.signal);
        wait = Math.min(wait * 1.5, Math.max(MAX_POLL_MS, s.pollMs));
        task = await poll();
      }
    } catch (err) {
      // The run was cancelled here: cancel the task there too, if it still can be.
      if (call.signal.aborted) await stop();
      throw err;
    }
  };

  const info: ProviderInfo = {
    description: "A remote agent over A2A 1.0 (JSON-RPC). Halo can't see inside it: the declaration's effects: and maxCost: say what a call may do and cost, and its agent card is pinned in halo.lock (halo a2a lock).",
    methodsFor: (config) => {
      const effects = config("effects");
      const maxCost = config("maxCost");
      return isEffect(effects) ? methodsOf(effects, typeof maxCost === "number" && maxCost >= 0 ? maxCost : null) : [];
    },
    methods: async (ctx) => {
      const s = settingsOf(ctx.tool.name, ctx.config);
      return methodsOf(s.effects, s.maxCost ?? null);
    },
  };
  return { provider, info };
}
