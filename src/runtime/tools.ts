/**
 * Tool providers: the implementations behind `tool Name : Provider(...)`.
 *
 * A provider receives the tool's declaration args (resolved lazily, so a
 * VectorStore never needs its remote key) and the call's resolved args.
 */

import type { ToolDeclaration, Value } from "../parser/types.js";
import { HttpError, HaloError } from "./errors.js";
import { collectMedia, inlineFiles, multipartBody, type MediaRef } from "./media.js";
import type { LocalVectorStore } from "./vectors.js";
import type { LocalIndex } from "./retrieval/index-store.js";
import { indexProvider } from "./retrieval/index-provider.js";
import { rerankProvider } from "./retrieval/rerank.js";
import { INTEGRATIONS } from "./integrations.js";
import { mcpProvider } from "./mcp.js";
import { LOCAL_PROVIDERS } from "./providers/index.js";
import { chromeProvider } from "./providers/chrome.js";
import { vaultProvider, type WalletItem, type WalletLimits } from "./wallet.js";
import { keyProvider } from "./keys.js";
import { authFetch, type OAuthConnection, type ToolAuth } from "./oauth.js";
import type { McpLockEntry } from "./mcp-effects.js";

export interface ToolCall {
  tool: ToolDeclaration;
  method: string;
  /** Positional call args. The first defaults to the pipeline value when none are given. */
  positional: unknown[];
  /** True when `positional` is just the pipeline value, because the call passed no positional args. */
  implicitInput?: boolean;
  named: Record<string, unknown>;
  /** Resolve one of the tool declaration's own args (e.g. `apiKey: Env.KEY`). */
  config(name: string | number): unknown;
  /** The declaration's first argument as written, before {{...}} are filled (e.g. a URL or file template). */
  template0?: string;
  /** True when an agent invoked the tool via `Agent.method(tool: Name, ...)`, or chose to call it. */
  viaAgent: boolean;
  signal: AbortSignal;
  /** The run making the call (for providers that keep per-run state, or link back to a run). */
  runId?: string;
  /** Which branch of a fan-out (`|*`, `each`) makes the call: "" outside one, "3.0", "3.0/5.2"… inside (so sandboxes can fork). */
  branch?: string;
  /** How many times that run has paused so far (so a link back can answer only its next pause). */
  pauses?: number;
  /**
   * A key for this call that stays the same when the call is made again: on a retry, when the
   * stage runs again after a restart, or when a model repeats itself. It changes with the run
   * (or the key the run was started with), the step, the method and the arguments.
   */
  idempotencyKey?: string;
  /**
   * Set when an agent chose the call: what its policies let it do with a wallet (AllowWallet,
   * ApproveWallet), and the policy that wants the call approved, which a provider that asks a
   * person itself (Chrome with a wallet) folds into its own question.
   */
  wallet?: WalletLimits;
}

/** A question a provider puts to a person before it acts (see ToolServices.approve). */
export interface ToolApprovalRequest {
  /**
   * What exactly is being approved, so an answer given to a paused run only ever releases the
   * same request when the call runs again (a different page or element is a different key).
   */
  key: string;
  /** The question, built from what the provider checked, never from text a page chose. */
  message: string;
  /** Extra fields for handlers and approval pages; never values from a wallet. */
  named: Record<string, unknown>;
  /** A wallet approval. Automatic approvers (--auto-approve, halo test) answer it only for the mock source. */
  wallet?: { mock: boolean };
}

/** A wallet event, for the audit log and telemetry. Never holds a value. */
export interface WalletEvent {
  tool: string;
  method: string;
  refs: string[];
  /** The page and frames, top first. */
  chain: Array<{ host: string; url: string }>;
  outcome: "typed" | "refused" | "declined" | "incident" | "submit_approved" | "submit_declined" | "handed_over";
  detail?: string;
  agent?: string;
}

/**
 * One call to a machine over SSH, for the run's trace: what ran, on which host, as whom, and what
 * came back (by hash and size, not content). Never holds a secret: the runtime masks the strings.
 */
export interface RemoteAudit {
  kind: "remote";
  tool: string;
  method: string;
  /** The host as declared (an alias in ~/.ssh/config, or a name or address). */
  host: string;
  /** The login the declaration names; absent when ~/.ssh/config decides, which Halo doesn't read. */
  user?: string;
  port?: number;
  /** How the host's key was checked: pinned (hostKey:), against one file (knownHosts:), trusted the first time, or known_hosts. */
  hostKeyCheck: "pinned" | "knownHosts" | "accept-new" | "known_hosts";
  /** The keys that were pinned, as declared. These are what ssh was told to demand, not a reading of the key the host showed. */
  hostKeys?: string[];
  /** ok: the call finished. error: it failed. refused: a command rule stopped it before anything was sent. */
  outcome: "ok" | "error" | "refused";
  /** run: the command that was sent, and its words when a command rule checked them. */
  command?: string;
  argv?: string[];
  /** The names (never values) of env: variables set for the command. */
  env?: string[];
  cwd?: string;
  /** read, write, upload, download, list: the remote path, and for a transfer its size and sha256. */
  path?: string;
  /** upload, download: the local file, relative to root. */
  local?: string;
  bytes?: number;
  sha256?: string;
  exitCode?: number;
  timedOut?: boolean;
  stdoutSha256?: string;
  stdoutBytes?: number;
  stderrBytes?: number;
  /** True when the call joined a connection already open (reuse: true). */
  reused?: boolean;
  /** Why it failed or was refused. */
  error?: string;
  /** The agent that chose the call; absent for a pipeline's own call. Set by the runtime. */
  agent?: string;
  startedAt: string;
  ms: number;
}

/** JSON Schema for a method's named arguments (the subset providers need). */
export interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  [key: string]: unknown;
}

/**
 * What calling a method can do:
 *   - read: looks things up, changes nothing
 *   - write: changes local state (files, a local database)
 *   - external: acts on the world outside (sends, posts, pays, deploys)
 *   - wallet: types a value from a wallet into a page (Chrome's fill_secrets)
 */
export type ToolEffect = "read" | "write" | "external" | "wallet";

/** A method an agent can call, described for the model and for `halo plan`. */
export interface ToolMethod {
  name: string;
  description: string;
  /** Its named arguments. */
  params?: JsonSchema;
  effect: ToolEffect;
  /** Costs money each time it is called (billed by the service, and added to the run's cost). `halo plan` says so. */
  spends?: boolean;
  /** The kind of file its result holds. An agent whose policies don't allow that kind is refused the call, before anything is spent. */
  produces?: "image";
  /**
   * For a method that runs a pipeline on another Halo instance: the most (USD, worst case) one call
   * costs there, or null when that instance can't say. `halo plan` adds it to the run's worst case.
   */
  maxCost?: number | null;
  /** The call can stop for a person on the other side, so `halo plan` counts it as needing approval. A string says who asks (default: "a person on the other instance"). */
  pauses?: boolean | string;
}

/** Context for listing a tool's methods: its declaration args, and services. */
export interface ToolInfoContext {
  tool: ToolDeclaration;
  config(name: string | number): unknown;
  signal: AbortSignal;
}

export interface ProviderInfo {
  description?: string;
  /** The methods a tool of this provider has. A function for providers that ask a server (MCP). */
  methods?: ToolMethod[] | ((ctx: ToolInfoContext, services: ToolServices) => Promise<ToolMethod[]>);
  /** The methods for a declaration's settings as written, without asking anything (for `halo plan`, when `methods` depends on them). */
  methodsFor?(config: (name: string | number) => unknown): ToolMethod[];
  /**
   * For a provider whose tools are their own OAuth connection (a package's `"type": "oauth"`): the
   * connection a tool declared as `tool <name> : Provider(...)` makes, from its settings.
   */
  oauth?(name: string, config: (name: string) => unknown, env: Record<string, string | undefined>, project: string): OAuthConnection;
}

export interface ToolServices {
  fetch: typeof fetch;
  vectors(): LocalVectorStore;
  /** The SQLite file behind `Index` stores (.halo/index.sqlite, or `indexPath` in RuntimeConfig). */
  index(): LocalIndex;
  sql(url: string): InstanceType<typeof Bun.SQL>;
  /** Environment for provider defaults (e.g. VectorStore's OPENAI_API_KEY). Defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** The bytes of an image or document the run holds. Refuses one the run wasn't given or didn't make. */
  media?(ref: { sha256: string }): Promise<Uint8Array>;
  /** Add what a call cost (USD) to the run's cost, for a tool that pays per use (transcription). */
  spend?(usd: number): void;
  /**
   * Before a call that pays per use: refuse it (a MaxSpend violation) when the agent that chose it can't
   * afford `usd` more, and count `usd` as in flight, so calls running at once see each other. Call the
   * function it returns when the call is over, after `spend` has added what it really cost.
   */
  hold?(usd: number): () => void;
  /** Remember a secret the provider read (a key from the environment), so it is masked if a service sends it back. */
  secret?(name: string, value: string): void;
  /** The wallet items (Vault declarations) a tool's `wallet:` names, resolved and checked. */
  wallet?(names: string[]): WalletItem[];
  /**
   * Ask a person, through the run's approval path: an answer already given to this request when the
   * run paused, onInterrupt, or a pause (the call then runs again when it's answered). Resolves to
   * the answer; use isApproval() on it.
   */
  approve?(request: ToolApprovalRequest): Promise<unknown>;
  /** Write a wallet event to the audit log and telemetry. */
  walletEvent?(event: WalletEvent): void;
  /** Record one call to a machine over SSH in the run's trace (see RemoteAudit). */
  remoteEvent?(event: RemoteAudit): void;
  /** Whether this runtime serves pipelines to others (halo serve, halo mcp). */
  serving?: boolean;
  /** Report how far a long call has got (an MCP server's progress notifications), as a run event. */
  progress?(p: { progress: number; total?: number; message?: string }): void;
  /** OAuth: the connection a tool's `auth:` names, and the broker that signs its requests (see oauth.ts). */
  oauth?: ToolAuth;
  /** halo.lock's pinned tool definitions for an MCP declaration (`halo mcp lock`), if it has an entry. */
  mcpLock?(tool: ToolDeclaration): McpLockEntry | undefined;
  /** Record a violation of a tool's own rule for the run (an MCP tool that drifted, under drift: "warn"). */
  violation?(v: { policy: string; rule: string; message: string }): void;
  /**
   * The run making the call, for a tool that calls another Halo instance (see remote/provider.ts):
   * the chain of instances this run was reached through, what it may still spend if its caller
   * capped it, whether it is a rehearsal, and the name this instance gives itself.
   */
  runInfo?(): { runId: string; pipeline: string; callChain: string[]; budgetLeft?: number; dryRun: boolean; instance?: string };
}

export type ToolProvider = (call: ToolCall, services: ToolServices) => Promise<unknown>;

const RESERVED = new Set(["path", "query", "tool"]);

function str(v: unknown): string {
  return typeof v === "string" ? v : JSON.stringify(v);
}

function baseUrl(call: ToolCall): string {
  const url = call.config(0);
  if (typeof url !== "string" || !url) throw new HaloError(`Tool "${call.tool.name}" needs a URL, e.g. ${call.tool.provider}("api.example.com/v1")`);
  return /^https?:\/\//.test(url) ? url : `https://${url}`;
}

/**
 * Request params: named args, plus an explicit first positional arg as `input`.
 * The pipeline value is never sent implicitly (strict APIs reject unknown
 * params), and args that filled a {{placeholder}} in the URL aren't sent again.
 * A tool declared with `sendInput: false` sends named args only.
 */
function params(call: ToolCall): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (call.config("sendInput") !== false && !call.implicitInput) {
    const [input, ...rest] = call.positional;
    if (input !== undefined) out.input = input;
    if (rest.length) out.args = rest;
  }
  const inUrl = new Set([...(call.template0 ?? "").matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]!));
  for (const [k, v] of Object.entries(call.named)) if (!RESERVED.has(k) && !inUrl.has(k)) out[k] = v;
  return out;
}

/** Methods named after the request itself call the URL as declared, with no extra path segment. */
const PLAIN_METHODS = new Set(["get", "fetch", "request", "call", "execute", "send"]);

/** The fixed part of a URL template: everything before its first {{placeholder}}. */
function fixedPrefix(template: string): URL {
  const literal = template.split("{{")[0]!;
  return new URL(/^https?:\/\//.test(literal) ? literal : `https://${literal}`);
}

function buildUrl(call: ToolCall, defaultPath: string): URL {
  let base = baseUrl(call);
  // {{key}} placeholders in the base URL are filled from named args.
  base = base.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => encodeURIComponent(str(call.named[k] ?? "")));
  const path = typeof call.named.path === "string" ? call.named.path : defaultPath;
  // Query parameters go in named args or `query:`; a path that carries its own would bypass that.
  if (/[?#]/.test(path)) throw new HaloError(`${call.tool.name}: path "${path}" can't contain ? or #; pass query parameters as named args or query:`, { code: "TOOL_ARGUMENT" });
  const url = new URL(base.replace(/\/+$/, "") + (path && !path.startsWith("/") ? "/" : "") + path);
  // The request must stay under the tool's declared URL (no ../ out of it, no other host).
  const root = fixedPrefix(call.template0 ?? base);
  const rootPath = root.pathname.endsWith("/") ? root.pathname : `${root.pathname}/`;
  if (url.origin !== root.origin || !(url.pathname === root.pathname || url.pathname.startsWith(rootPath) || (root.pathname.endsWith("/") && url.pathname.startsWith(root.pathname)))) {
    throw new HaloError(`${call.tool.name}: ${url.origin}${url.pathname} is outside the tool's URL ${root.origin}${root.pathname}`, { code: "TOOL_ARGUMENT" });
  }
  if (typeof call.named.query === "string") {
    for (const [k, v] of new URLSearchParams(call.named.query)) url.searchParams.append(k, v);
  }
  return url;
}

/** The static key header, for a tool without `auth:` (with it, the broker adds the token). */
function authHeaders(call: ToolCall, oauth: boolean): Record<string, string> {
  if (oauth) return {};
  const key = call.config("apiKey");
  return typeof key === "string" && key ? { Authorization: `Bearer ${key}` } : {};
}

/** How an HTTP tool sends: through its OAuth connection (to its own origin only), else plain fetch. */
function sender(call: ToolCall, services: ToolServices): { send: (url: URL, init: RequestInit) => Promise<Response>; oauth: boolean } {
  const signed = authFetch(call, services, fixedPrefix(call.template0 ?? baseUrl(call)).origin);
  return signed ? { send: signed, oauth: true } : { send: (url, init) => services.fetch(url, init), oauth: false };
}

/** Parse a response. A tool declared with `allowNotFound: true` returns null on 404 (for APIs that 404 when nothing matches). */
async function readResponse(res: Response, label: string, call?: ToolCall): Promise<unknown> {
  const text = await res.text();
  if (res.status === 404 && call?.config("allowNotFound") === true) return null;
  if (!res.ok) throw new HttpError(`${label} failed (${res.status}): ${text.slice(0, 500)}`, res.status, text);
  if ((res.headers.get("content-type") ?? "").includes("json") || /^\s*[[{]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {}
  }
  return text;
}

/** The bytes of a file a tool sends: only one the run holds. */
function fileReader(call: ToolCall, services: ToolServices): (ref: MediaRef) => Promise<Uint8Array> {
  return (ref) => {
    if (!services.media) throw new HaloError(`${call.tool.name}: this runtime can't read the files its runs hold, so it can't send them`, { code: "TOOL_CONFIG" });
    return services.media(ref);
  };
}

const rest: ToolProvider = async (call, services) => {
  if (collectMedia(call.named, call.positional).length) throw new HaloError(`${call.tool.name}: a GET request can't carry a file; declare a POST tool to send one`, { code: "TOOL_ARGUMENT" });
  const url = buildUrl(call, call.viaAgent || PLAIN_METHODS.has(call.method.toLowerCase()) ? "" : call.method);
  for (const [k, v] of Object.entries(params(call))) url.searchParams.set(k, str(v));
  const { send, oauth } = sender(call, services);
  const res = await send(url, { method: "GET", headers: authHeaders(call, oauth), signal: call.signal });
  return readResponse(res, `GET ${url.origin}${url.pathname}`, call);
};

/**
 * `idempotencyKey:` on a declaration: true sends the call's key as an `Idempotency-Key` header,
 * a name sends it as that header, and "body.field" puts it in the JSON body as `field`.
 */
export function idempotencyPlace(call: ToolCall): { header?: string; field?: string } {
  const where = call.config("idempotencyKey");
  if (where === undefined || where === false || where === null || !call.idempotencyKey) return {};
  if (where === true) return { header: "Idempotency-Key" };
  if (typeof where !== "string" || !where) throw new HaloError(`Tool "${call.tool.name}": idempotencyKey is true, a header name, or "body.<field>"`, { code: "TOOL_CONFIG" });
  return where.startsWith("body.") ? { field: where.slice(5) } : { header: where };
}

/**
 * `body:` on a POST declaration: "json" (the default), "form" (url-encoded), or "multipart"
 * (multipart/form-data, each file a file part). In JSON, a file goes inline as a data: URI, or
 * as bare base64 with `files: "base64"`.
 */
const post: ToolProvider = async (call, services) => {
  const url = buildUrl(call, "");
  const key = idempotencyPlace(call);
  const fields = params(call);
  // A key the caller set itself (an argument with that name) is kept.
  if (key.field && fields[key.field] === undefined) fields[key.field] = call.idempotencyKey;
  const mode = call.config("body") ?? "json";
  if (mode !== "json" && mode !== "form" && mode !== "multipart") throw new HaloError(`Tool "${call.tool.name}": body is "json", "form" or "multipart", not ${JSON.stringify(mode)}`, { code: "TOOL_CONFIG" });
  const read = fileReader(call, services);
  let body: string | URLSearchParams | FormData;
  const { send, oauth } = sender(call, services);
  const headers: Record<string, string> = { ...authHeaders(call, oauth),...(key.header ? { [key.header]: call.idempotencyKey! } : {}) };
  if (mode === "multipart") {
    body = await multipartBody(fields, read);
  } else if (mode === "form") {
    if (collectMedia(fields).length) throw new HaloError(`${call.tool.name}: a form body can't carry a file; declare the tool with body: "multipart"`, { code: "TOOL_ARGUMENT" });
    body = new URLSearchParams(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null).map(([k, v]): [string, string] => [k, str(v)]));
  } else {
    const as = call.config("files") === "base64" ? "base64" : "dataUri";
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(await inlineFiles(fields, read, as));
  }
  const res = await send(url, { method: "POST", headers, body, signal: call.signal });
  return readResponse(res, `POST ${url.origin}${url.pathname}`, call);
};

const VECTOR_METHODS = new Set(["log", "insert", "add", "upsert", "save", "store", "search", "query", "find", "recall", "similar", "delete", "forget", "count"]);

const vectorStore: ToolProvider = async (call, services) => {
  // Local SQLite or Postgres (url:), hashed or model embeddings (embeddings:); see vector-backend.ts.
  const { resolveVectorStore } = await import("./vector-backend.js");
  const { store, vector, hashed } = resolveVectorStore(call, services);
  const ns = String(call.config("namespace") ?? call.tool.name);
  const [first] = call.positional;
  const named = call.named;
  const tags = (v: unknown) => (v === undefined ? [] : (Array.isArray(v) ? v : [v]).map(str));
  // An agent using the store (`Agent.task(tool: Store, ...)`) retrieves context for its task.
  const method = call.viaAgent && !VECTOR_METHODS.has(call.method) ? "search" : call.method;

  switch (method) {
    case "log":
    case "insert":
    case "add":
    case "upsert":
    case "save":
    case "store": {
      const { content = first, tags: t, ...metadata } = named;
      if (content === undefined) throw new HaloError(`${call.tool.name}.${call.method} needs content`);
      const tagList = tags(t);
      const text = typeof content === "string" ? content : JSON.stringify(content);
      // `upsert` with a `key:` replaces the entry that has that key, on a backend that can (the local file).
      // Without a key, or on Postgres (not yet), it adds, as it always did.
      const key = method === "upsert" && metadata.key !== undefined && metadata.key !== null && metadata.key !== "" ? String(metadata.key) : undefined;
      const embedding = await vector(hashed ? `${text} ${tagList.join(" ")}` : text, "document");
      if (key !== undefined && store.upsert) return { stored: true, namespace: ns, ...(await store.upsert(ns, key, content, tagList, metadata, embedding)) };
      return { stored: true, namespace: ns, ...(await store.insert(ns, content, tagList, metadata, embedding)) };
    }
    case "search":
    case "query":
    case "find":
    case "recall":
    case "similar": {
      const query = named.query ?? first ?? (Object.keys(named).length ? named : undefined);
      if (query === undefined) throw new HaloError(`${call.tool.name}.${call.method} needs a query`);
      const order = named.order === undefined ? undefined : String(named.order);
      if (order !== undefined && order !== "score" && order !== "recent") throw new HaloError(`${call.tool.name}.${call.method}: order must be "score" or "recent"`);
      const embedding = await vector(query, "query");
      return await store.search(ns, query, {
        limit: Number(named.limit ?? 5),
        minScore: Number(named.min_score ?? named.minScore ?? 0),
        tags: named.tags ? tags(named.tags) : undefined,
        excludeTags: named.exclude_tags ?? named.excludeTags ? tags(named.exclude_tags ?? named.excludeTags) : undefined,
        order,
      }, embedding);
    }
    case "delete":
    case "forget":
      return { deleted: await store.delete(ns, { id: named.id !== undefined ? Number(named.id) : undefined, tags: tags(named.tags) }) };
    case "count":
      return await store.count(ns);
    default:
      throw new HaloError(`VectorStore tool "${call.tool.name}" has no method "${call.method}" (use log, search, delete, count)`);
  }
};

const READ_ONLY_SQL = /^\s*(?:select|with|show|explain|values|table)\b/i;

/**
 * Whether SQL holds more than one statement: a `;` with anything but space or comments after it,
 * outside quotes ('…' with '' and E'…\'…'), quoted names ("…"), dollar quotes ($tag$…$tag$) and
 * comments (-- and nested /* *\/). A read-only tool refuses those: `SELECT 1; COMMIT; UPDATE …`
 * would end the read-only transaction and then write.
 */
export function hasStackedStatements(sql: string): boolean {
  // Whether \ escapes a quote in '…' depends on the server's standard_conforming_strings, so
  // read it both ways and count it as stacked if either reading finds a second statement.
  return stacked(sql, false) || stacked(sql, true);
}

function stacked(sql: string, backslashEscapes: boolean): boolean {
  let i = 0;
  let ended = false;
  const n = sql.length;
  while (i < n) {
    const c = sql[i]!;
    if (c === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") (depth++, (i += 2));
        else if (sql[i] === "*" && sql[i + 1] === "/") (depth--, (i += 2));
        else i++;
      }
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (ended) return true;
    if (c === ";") {
      ended = true;
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      const escapes = c === "'" && (backslashEscapes || (/[eE]/.test(sql[i - 1] ?? "") && !/\w/.test(sql[i - 2] ?? "")));
      i++;
      while (i < n) {
        if (escapes && sql[i] === "\\") i += 2;
        else if (sql[i] === c && sql[i + 1] === c) i += 2;
        else if (sql[i] === c) break;
        else i++;
      }
      i++;
      continue;
    }
    if (c === "$") {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        i = close < 0 ? n : close + tag[0].length;
        continue;
      }
    }
    i++;
  }
  return false;
}

const postgres: ToolProvider = async (call, services) => {
  const url = call.config(0);
  if (typeof url !== "string" || !url) throw new HaloError(`Tool "${call.tool.name}" needs a connection URL, e.g. PostgreSQL(Env.DB_URI)`);
  const text = call.named.sql ?? call.named.query ?? call.positional[0];
  if (typeof text !== "string") throw new HaloError(`${call.tool.name}.${call.method} needs a SQL string (sql: "SELECT ...")`);
  const list = call.named.params;
  const params = Array.isArray(list) ? list : list === undefined ? [] : [list];
  // Zero-trust default: only reads, unless the tool is declared with readOnly: false.
  if (call.config("readOnly") !== false) {
    if (!READ_ONLY_SQL.test(text)) throw new HaloError(`Tool "${call.tool.name}" is read-only; declare it with readOnly: false to allow: ${text.slice(0, 80)}`);
    if (hasStackedStatements(text)) throw new HaloError(`Tool "${call.tool.name}" is read-only and runs one statement at a time; this SQL has more than one: ${text.slice(0, 80)}`, { code: "TOOL_ARGUMENT" });
    // The database enforces it, not the first word: `WITH x AS (DELETE …) SELECT` and
    // `EXPLAIN ANALYZE UPDATE …` start like reads. A read-only transaction refuses every write.
    const rows = await services.sql(url).begin("read only", (tx) => tx.unsafe(text, params));
    return [...(rows as Iterable<unknown>)];
  }
  const rows = await services.sql(url).unsafe(text, params);
  return [...rows];
};

export const BUILTIN_PROVIDERS: Record<string, ToolProvider> = {
  REST: rest,
  GET: rest,
  POST: post,
  VectorStore: vectorStore,
  Index: indexProvider,
  Rerank: rerankProvider,
  PostgreSQL: postgres,
  SQL: postgres,
  MCP: mcpProvider,
  Chrome: chromeProvider,
  Vault: vaultProvider,
  Key: keyProvider,
  // An OAuth declaration is a connection other tools name with `auth:`; it has no methods.
  OAuth: async (call) => {
    throw new HaloError(`"${call.tool.name}" is an OAuth connection, not a tool to call: give it to a tool with auth: ${call.tool.name}`, { code: "TOOL_METHOD" });
  },
  ...LOCAL_PROVIDERS,
  ...INTEGRATIONS,
};

export function declArgs(tool: ToolDeclaration): { positional: Value[]; named: Record<string, Value> } {
  const positional: Value[] = [];
  const named: Record<string, Value> = {};
  for (const a of tool.argList) {
    if (a.name) named[a.name] = a.value;
    else positional.push(a.value);
  }
  return { positional, named };
}
