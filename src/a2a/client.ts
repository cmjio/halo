/**
 * The A2A client's wire: fetching an agent card, choosing the interface Halo speaks, and JSON-RPC calls
 * (specification sections 8 and 9). Used by the `A2A` tool provider and `halo a2a`.
 *
 * What it refuses, so a card or a response can't take the token somewhere else or hand Halo more than
 * it can read: a redirect (never followed), an interface on another origin than the declared address,
 * plain http to a host that isn't loopback, and a body over 5 MB. Everything a remote says is
 * untrusted text: it is clipped and scrubbed of the token before it reaches an error.
 */

import { HaloError } from "../runtime/errors.js";
import {
  A2A_ERRORS,
  A2A_VERSION,
  AGENT_CARD_PATH,
  cardDigest,
  errorNameOf,
  isTaskState,
  type A2aPin,
  type AgentCard,
  type AgentInterface,
  type AgentSkill,
  type Message,
  type SendMessageRequest,
  type SendMessageResponse,
  type Task,
} from "./types.js";

/** The most bytes read from one response. */
export const MAX_BODY_BYTES = 5 * 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** What a remote said, shortened for an error message or a prompt. */
export const clip = (text: string, max = 500): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** Why an address can't be called (or undefined): not http(s), carries a password, or sends the token in the clear. */
export function urlProblem(url: string, insecure = false): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `"${url}" isn't a web address`;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return `${url} must start with https://`;
  if (u.username || u.password) return `${u.origin} has a user name or password in it; give the token as apiKey:`;
  if (u.protocol === "http:" && !LOOPBACK.has(u.hostname) && !insecure) return `${u.origin} is plain http, which would send the token in the clear: use https (insecure: true allows http on a network you trust)`;
  return undefined;
}

// ── One request ──

export interface Wire {
  fetch: typeof fetch;
  token?: string;
  signal?: AbortSignal;
  timeoutMs: number;
  /** Names the call in an error ("Benefits.ask"). */
  label: string;
  /** Whether a network error, 429 or 5xx is retryable: only when repeating the request can't do the same thing twice. */
  retryable: boolean;
}

export interface Reply {
  status: number;
  text: string;
  headers: Headers;
  json?: any;
}

export const scrubbed = (w: Pick<Wire, "token">) => (text: string) => (w.token ? text.split(w.token).join("***") : text);

async function readBounded(res: Response): Promise<string | undefined> {
  if (Number(res.headers.get("content-length")) > MAX_BODY_BYTES) return undefined;
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** One request. Never follows a redirect (it would re-send the token somewhere else). */
export async function send(url: string, init: RequestInit, w: Wire): Promise<Reply> {
  const scrub = scrubbed(w);
  const timeout = AbortSignal.timeout(w.timeoutMs);
  const signal = w.signal ? AbortSignal.any([w.signal, timeout]) : timeout;
  const origin = new URL(url).origin;
  let res: Response;
  let text: string | undefined;
  try {
    res = await w.fetch(url, { ...init, signal, redirect: "manual" });
    text = res.status === 304 ? "" : await readBounded(res);
  } catch (err) {
    if (w.signal?.aborted) throw err;
    const why = timeout.aborted ? `didn't answer within ${w.timeoutMs}ms` : err instanceof Error ? err.message : String(err);
    throw new HaloError(scrub(`${w.label}: can't reach ${origin}: ${why}`), { code: "A2A_UNREACHABLE", retryable: w.retryable, cause: err });
  }
  if (res.status !== 304 && res.status >= 300 && res.status < 400) {
    const to = res.headers.get("location");
    throw new HaloError(scrub(`${w.label}: ${origin} answered a redirect (${res.status}${to ? ` to ${to}` : ""}); A2A calls don't follow redirects, so the token isn't sent anywhere else. Fix the address in the tool's url:`), { code: "A2A_REDIRECT" });
  }
  if (text === undefined) throw new HaloError(`${w.label}: ${origin} sent more than ${MAX_BODY_BYTES / 1024 / 1024} MB, which is more than Halo reads from an agent`, { code: "A2A_TOO_LARGE" });
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {}
  return { status: res.status, text, headers: res.headers, json: json && typeof json === "object" ? json : undefined };
}

const said = (r: Reply, scrub: (s: string) => string) => (r.text ? `: ${clip(scrub(r.text), 300)}` : "");

// ── The agent card ──

/** A card as far as Halo needs it, or why it can't be used. A 0.3 card (no `supportedInterfaces`) reads as one interface at its own address. */
function cardOf(raw: unknown): AgentCard | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "isn't a JSON object";
  const c = raw as Record<string, any>;
  if (typeof c.name !== "string" || !c.name) return "has no name";
  const interfaces: unknown[] = Array.isArray(c.supportedInterfaces)
    ? c.supportedInterfaces
    : typeof c.protocolVersion === "string" && typeof c.url === "string"
      ? [{ url: c.url, protocolBinding: typeof c.preferredTransport === "string" ? c.preferredTransport : "JSONRPC", protocolVersion: c.protocolVersion }]
      : [];
  const supportedInterfaces = interfaces.filter((i): i is AgentInterface => !!i && typeof i === "object" && typeof (i as AgentInterface).url === "string" && typeof (i as AgentInterface).protocolBinding === "string" && typeof (i as AgentInterface).protocolVersion === "string");
  const skills = (Array.isArray(c.skills) ? c.skills : []).filter((s: unknown): s is AgentSkill => !!s && typeof s === "object" && typeof (s as AgentSkill).id === "string").map((s: AgentSkill) => ({ ...s, name: typeof s.name === "string" ? s.name : s.id }));
  return { ...c, supportedInterfaces, skills, capabilities: c.capabilities && typeof c.capabilities === "object" ? c.capabilities : {} } as AgentCard;
}

/**
 * Fetch the card at `<base>/.well-known/agent-card.json`. With an `etag` the request is conditional,
 * and undefined means the card is unchanged. Nothing has been sent that a repeat could duplicate.
 */
export async function fetchCard(base: string, w: Wire, etag?: string): Promise<{ card: AgentCard; etag?: string } | undefined> {
  const scrub = scrubbed(w);
  const url = `${base}${AGENT_CARD_PATH}`;
  const origin = new URL(base).origin;
  const r = await send(url, { headers: { Accept: "application/json", ...(w.token ? { Authorization: `Bearer ${w.token}` } : {}), ...(etag ? { "If-None-Match": etag } : {}) } }, w);
  if (r.status === 304 && etag) return undefined;
  if (r.status === 401 || r.status === 403) throw new HaloError(`${w.label}: ${origin} refused the request for its agent card (${r.status})${said(r, scrub)}. Check the token (apiKey:)`, { code: "A2A_AUTH" });
  if (r.status === 404) throw new HaloError(`${w.label}: ${origin} has no agent card at ${AGENT_CARD_PATH} (404): is that address an A2A agent?`, { code: "A2A_CARD" });
  if (r.status === 429 || r.status >= 500) throw new HaloError(`${w.label}: ${origin} answered ${r.status} for its agent card${said(r, scrub)}`, { code: "A2A_HTTP", retryable: w.retryable });
  if (r.status < 200 || r.status >= 300) throw new HaloError(`${w.label}: ${origin} answered ${r.status} for its agent card${said(r, scrub)}`, { code: "A2A_CARD" });
  if (!r.json) throw new HaloError(`${w.label}: ${url} didn't answer JSON (is that address an A2A agent?)`, { code: "A2A_CARD" });
  const card = cardOf(r.json);
  if (typeof card === "string") throw new HaloError(`${w.label}: the agent card at ${url} ${card}`, { code: "A2A_CARD" });
  return { card, ...(r.headers.get("etag") ? { etag: r.headers.get("etag")! } : {}) };
}

/** What a card says of the interfaces it has: "0.3 (JSONRPC), 1.0 (GRPC)". */
export const speaks = (card: AgentCard): string => card.supportedInterfaces.map((i) => `${i.protocolVersion} (${i.protocolBinding})`).join(", ") || "no interface Halo can read";

/** The card's first JSON-RPC interface that speaks 1.x: the one Halo would use, before it is checked. */
export const findInterface = (card: AgentCard): AgentInterface | undefined => card.supportedInterfaces.find((i) => i.protocolBinding === "JSONRPC" && i.protocolVersion.startsWith("1."));

/**
 * The interface Halo calls: the card's first JSON-RPC one that speaks 1.x. It must be https (or
 * loopback) and on the declared address's own origin: a card must not send a token elsewhere.
 */
export function chooseInterface(card: AgentCard, base: string, insecure = false): AgentInterface {
  const found = findInterface(card);
  if (!found) throw new HaloError(`${card.name} speaks A2A ${speaks(card)}; Halo speaks 1.0 over JSON-RPC. Ask its owner for a 1.0 JSON-RPC interface`, { code: "A2A_VERSION" });
  const problem = urlProblem(found.url, insecure);
  if (problem) throw new HaloError(`${card.name}'s agent card names ${found.url} for JSON-RPC, which can't be called: ${problem}`, { code: "A2A_INTERFACE" });
  if (new URL(found.url).origin !== new URL(base).origin) {
    throw new HaloError(`${card.name}'s agent card sends calls to ${new URL(found.url).origin}, not to ${new URL(base).origin} where the tool declares it. Halo only sends a token to the declared address, so this agent is refused: declare ${new URL(found.url).origin} as the tool's url: if you trust it`, { code: "A2A_ORIGIN" });
  }
  return found;
}

/** The pin for a card: what `halo a2a lock` writes. */
export async function pinOf(base: string, card: AgentCard, iface: AgentInterface): Promise<A2aPin> {
  return {
    url: base,
    interfaceUrl: iface.url,
    name: card.name,
    ...(card.version ? { version: card.version } : {}),
    digest: await cardDigest(card),
    skills: card.skills.map((s) => ({ id: s.id, name: s.name })),
    protocolVersion: iface.protocolVersion,
    schemes: Object.keys(card.securitySchemes ?? {}).sort(),
    capabilities: { streaming: !!card.capabilities.streaming, pushNotifications: !!card.capabilities.pushNotifications },
    lockedAt: new Date().toISOString(),
  };
}

/** One difference between a pin and the card as it is now. `breaking` ones change where calls go, what they may reach, or who may make them. */
export interface CardChange {
  kind: "interface" | "skill" | "security" | "capability";
  text: string;
  breaking: boolean;
}

/** What changed in a card since it was pinned. `iface` is undefined when the card no longer has an interface Halo speaks. */
export function changesOf(pin: A2aPin, card: AgentCard, iface: AgentInterface | undefined, digest: string): CardChange[] {
  const out: CardChange[] = [];
  if (!iface) out.push({ kind: "interface", text: `no JSON-RPC interface that speaks 1.x any more (it now speaks ${speaks(card)})`, breaking: true });
  else {
    if (iface.url !== pin.interfaceUrl) out.push({ kind: "interface", text: `interface address ${pin.interfaceUrl} -> ${iface.url}`, breaking: true });
    if (iface.protocolVersion !== pin.protocolVersion) out.push({ kind: "interface", text: `interface version ${pin.protocolVersion} -> ${iface.protocolVersion}`, breaking: true });
  }
  const was = new Map(pin.skills.map((s) => [s.id, s.name]));
  const is = new Map(card.skills.map((s) => [s.id, s.name]));
  for (const id of was.keys()) if (!is.has(id)) out.push({ kind: "skill", text: `skill ${id} removed`, breaking: true });
  for (const id of is.keys()) if (!was.has(id)) out.push({ kind: "skill", text: `skill ${id} added`, breaking: false });
  for (const [id, name] of is) if (was.has(id) && was.get(id) !== name) out.push({ kind: "skill", text: `skill ${id} renamed "${was.get(id)}" -> "${name}"`, breaking: false });
  const schemes = Object.keys(card.securitySchemes ?? {}).sort();
  if (pin.schemes) {
    for (const s of pin.schemes) if (!schemes.includes(s)) out.push({ kind: "security", text: `security scheme ${s} removed`, breaking: true });
    for (const s of schemes) if (!pin.schemes.includes(s)) out.push({ kind: "security", text: `security scheme ${s} added`, breaking: true });
  }
  for (const key of ["streaming", "pushNotifications"] as const) {
    const now = !!card.capabilities[key];
    if (pin.capabilities && pin.capabilities[key] !== now) out.push({ kind: "capability", text: `${key} ${pin.capabilities[key]} -> ${now}`, breaking: false });
  }
  if (!out.length && digest !== pin.digest) out.push({ kind: "security", text: "its interfaces' tenants or its security schemes' settings changed", breaking: true });
  return out;
}

// ── JSON-RPC ──

export interface Endpoint {
  url: string;
  /** Set when the card's interface has one: every request carries it (section 8.3.2). */
  tenant?: string;
}

let nextId = 1;

/** The error an agent's JSON-RPC error object becomes. */
function rpcFailure(err: { code?: unknown; message?: unknown; data?: unknown }, w: Wire, origin: string): HaloError {
  const scrub = scrubbed(w);
  const name = typeof err.code === "number" ? errorNameOf(err.code) : undefined;
  const text = typeof err.message === "string" && err.message ? `: ${clip(scrub(err.message), 300)}` : "";
  if (name === "TaskNotFoundError") return new HaloError(`${w.label}: ${origin} doesn't know that task (it may have expired, or this token can't see it)${text}`, { code: "A2A_TASK_NOT_FOUND" });
  if (name === "VersionNotSupportedError") {
    const metadata = (Array.isArray(err.data) ? err.data : []).map((d) => (d && typeof d === "object" ? ((d as { metadata?: Record<string, unknown> }).metadata?.supportedVersions ?? (d as Record<string, unknown>).supportedVersions) : undefined)).find((v) => v !== undefined);
    const wants = Array.isArray(metadata) ? metadata.join(", ") : typeof metadata === "string" ? metadata : undefined;
    return new HaloError(`${w.label}: ${origin} doesn't accept A2A ${A2A_VERSION} at this address; it wants ${wants ?? "another version (see its agent card)"}. Halo speaks ${A2A_VERSION} over JSON-RPC${text}`, { code: "A2A_VERSION_NOT_SUPPORTED" });
  }
  const reason = name ? A2A_ERRORS[name].reason : undefined;
  return new HaloError(`${w.label}: ${origin} answered ${name ?? `error ${String(err.code)}`}${text}`, { code: reason ? `A2A_${reason}` : "A2A_ERROR", retryable: name === "InternalError" && w.retryable });
}

/** One JSON-RPC call; its `result`. */
export async function rpc(endpoint: Endpoint, method: string, params: Record<string, unknown>, w: Wire): Promise<unknown> {
  const scrub = scrubbed(w);
  const origin = new URL(endpoint.url).origin;
  const body = { jsonrpc: "2.0", id: nextId++, method, params: endpoint.tenant ? { tenant: endpoint.tenant, ...params } : params };
  const headers = { "Content-Type": "application/json", Accept: "application/json", "A2A-Version": A2A_VERSION, ...(w.token ? { Authorization: `Bearer ${w.token}` } : {}) };
  const r = await send(endpoint.url, { method: "POST", headers, body: JSON.stringify(body) }, w);
  if (r.status === 401 || r.status === 403) throw new HaloError(`${w.label}: ${origin} refused the token (${r.status})${said(r, scrub)}. Check apiKey:`, { code: "A2A_AUTH" });
  if (r.json?.error && typeof r.json.error === "object") throw rpcFailure(r.json.error, w, origin);
  if (r.status === 429 || r.status >= 500) throw new HaloError(`${w.label}: ${origin} answered ${r.status}${said(r, scrub)}`, { code: "A2A_HTTP", retryable: w.retryable });
  if (r.status < 200 || r.status >= 300) throw new HaloError(`${w.label}: ${origin} answered ${r.status}${said(r, scrub)}`, { code: "A2A_HTTP" });
  if (!r.json) throw new HaloError(`${w.label}: ${origin} didn't answer JSON (is ${endpoint.url} an A2A JSON-RPC address?)`, { code: "A2A_PROTOCOL" });
  if (!("result" in r.json)) throw new HaloError(`${w.label}: ${origin} answered neither a result nor an error to ${method}`, { code: "A2A_PROTOCOL" });
  return r.json.result;
}

const protocolError = (w: Wire, origin: string, what: string) => new HaloError(`${w.label}: ${origin} ${what}`, { code: "A2A_PROTOCOL" });

function taskOf(raw: unknown, w: Wire, origin: string): Task {
  const t = raw as Task | undefined;
  if (!t || typeof t !== "object" || typeof t.id !== "string" || !isTaskState(t.status?.state)) throw protocolError(w, origin, "answered a task without an id and a valid status.state");
  return t;
}

/** `SendMessage`: a task, or a direct message. */
export async function sendMessage(endpoint: Endpoint, request: SendMessageRequest, w: Wire): Promise<SendMessageResponse> {
  const origin = new URL(endpoint.url).origin;
  const result = (await rpc(endpoint, "SendMessage", request as unknown as Record<string, unknown>, w)) as SendMessageResponse | undefined;
  if (result?.task) return { task: taskOf(result.task, w, origin) };
  const message = result?.message as Message | undefined;
  if (message && typeof message === "object" && Array.isArray(message.parts)) return { message };
  throw protocolError(w, origin, "answered SendMessage with neither a task nor a message");
}

export async function getTask(endpoint: Endpoint, id: string, w: Wire): Promise<Task> {
  return taskOf(await rpc(endpoint, "GetTask", { id }, w), w, new URL(endpoint.url).origin);
}

export async function cancelTask(endpoint: Endpoint, id: string, w: Wire): Promise<void> {
  await rpc(endpoint, "CancelTask", { id }, w);
}
