/**
 * MCP: use a Model Context Protocol server's tools as a Halo tool.
 *
 *   tool Git  : MCP("npx -y @modelcontextprotocol/server-github", env: ["GITHUB_TOKEN"])
 *   tool Docs : MCP(url: "https://example.com/mcp", apiKey: Env.DOCS_KEY)
 *
 *   |> Docs.search_docs(query: "rate limits")     tools/call, name "search_docs"
 *   |> Docs.list_tools()                          the server's tools
 *   |> Docs.list_resources() / Docs.read_resource(uri: "file:///README.md")
 *
 * A command runs the server as a child process speaking JSON-RPC over stdio. It is
 * spawned without a shell, and sees only PATH, HOME and the variables named in `env:`
 * (or given as `env: { NAME: value }`). Unless the declaration sets `cwd:`, it starts in a
 * private empty folder (so a runtime that loads `.env` from its working folder, like Bun,
 * can't read the project's), with relative paths in the command resolved against the
 * project first. A URL speaks Streamable HTTP. One connection
 * per declaration config is opened on first use, initialized once, and reused across
 * calls and runs; a stdio server that exits is restarted on the next call.
 * `closeMcpClients()` shuts them all down.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { HaloError, TimeoutError } from "./errors.js";
import { inlineFiles } from "./media.js";
import { bearerChallenge, connectionId } from "./mcp-auth.js";
import { annotationEffect, declaredEffects, MCP_DRIFT, mcpEffect, type McpDrift } from "./mcp-effects.js";
import { compareTools, type McpToolDefinition } from "./mcp-lock.js";
import { bareName } from "../linker/names.js";
import { AuthRequired, authName, defaultBroker, type OAuthConnection, type TokenBroker } from "./oauth.js";
import type { ToolDeclaration } from "../parser/types.js";
import pkg from "../../package.json" with { type: "json" };
import type { JsonSchema, ProviderInfo, ToolCall, ToolEffect, ToolInfoContext, ToolMethod, ToolProvider, ToolServices } from "./tools.js";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
/** Versions we can talk to: a server may answer initialize with an older one. */
export const MCP_SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const DEFAULT_TIMEOUT_MS = 60_000;
/** The most a tools/call that keeps reporting progress may take, unless the declaration sets max_ms:. */
const DEFAULT_MAX_MS = 15 * 60_000;
/** How long a closing server's group has between SIGTERM and SIGKILL, unless the declaration sets kill_grace_ms:. */
const DEFAULT_KILL_GRACE_MS = 2_000;
/** How long a stdio server may sit unused under `halo serve` or `halo mcp` before it is stopped, unless the declaration sets idle_ms:. */
const SERVING_IDLE_MS = 10 * 60_000;

/** How a client starts, stops and restarts its server. */
export interface McpLifetime {
  /** How long initialize may take (start_ms:; the default is timeout_ms). */
  startMs: number;
  /** Stop a stdio server after this long without requests; 0 never does (idle_ms:). */
  idleMs: number;
  /** Between SIGTERM and SIGKILL when closing (kill_grace_ms:). */
  killGraceMs: number;
  /** The first wait before restarting a server that exited; it doubles with each exit, up to backoffCapMs. */
  backoffMs: number;
  backoffCapMs: number;
  /** After this many exits within windowMs, calls fail with MCP_CRASHING until the oldest is windowMs old. */
  maxExits: number;
  windowMs: number;
  /** A server that ran this long before exiting starts the count again. */
  cleanRunMs: number;
}

const DEFAULT_LIFETIME: McpLifetime = { startMs: DEFAULT_TIMEOUT_MS, idleMs: 0, killGraceMs: DEFAULT_KILL_GRACE_MS, backoffMs: 500, backoffCapMs: 30_000, maxExits: 5, windowMs: 5 * 60_000, cleanRunMs: 2 * 60_000 };

/** What one server may make Halo hold: pages and items of a list, bytes of one response or line. Each has a setting that raises it. */
export interface McpLimits {
  /** Pages of one tools/list or resources/list (max_pages:). */
  maxPages: number;
  /** Items in one such list (max_items:). */
  maxItems: number;
  /** Bytes of one HTTP or SSE response body once decoded, or of one line a stdio server writes (max_response_bytes:). */
  maxResponseBytes: number;
}

export const DEFAULT_LIMITS: McpLimits = { maxPages: 100, maxItems: 10_000, maxResponseBytes: 16 * 1024 * 1024 };

/** One notifications/progress from the server, for a call in flight. */
export interface McpProgress {
  progress: number;
  total?: number;
  message?: string;
}
const CLIENT_INFO = { name: "halo", version: pkg.version };

/** Methods every MCP tool has, in addition to the server's own tools. */
const BUILTIN_METHODS = new Set(["list_tools", "list_resources", "read_resource"]);

// ── JSON-RPC ──

type JsonRpcId = number | string;

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: JsonRpcId | null;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

/** A JSON-RPC error answered by the server. */
export class McpError extends HaloError {
  constructor(message: string, readonly rpcCode: number, readonly data?: unknown) {
    super(message, { code: "TOOL_FAILED" });
    this.name = "McpError";
  }
}

/** One way of exchanging JSON-RPC messages with a server. */
interface Transport {
  /** Send a request and wait for its response (or throw). */
  request(msg: JsonRpcMessage, signal: AbortSignal): Promise<JsonRpcMessage>;
  notify(msg: JsonRpcMessage): Promise<void>;
  /** False once the server is gone (a stdio process that exited); the client then reconnects. */
  readonly alive: boolean;
  /** Set after initialize, for transports that send it with each request. */
  protocolVersion?: string;
  onNotification?: (msg: JsonRpcMessage) => void;
  close(): Promise<void>;
}

/** Answer the requests a server may send us: ping, and nothing else we support. */
function answerServerRequest(msg: JsonRpcMessage): JsonRpcMessage {
  if (msg.method === "ping") return { jsonrpc: "2.0", id: msg.id, result: {} };
  if (msg.method === "roots/list") return { jsonrpc: "2.0", id: msg.id, result: { roots: [] } };
  return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not supported by Halo: ${msg.method}` } };
}

// ── Bounded reading ──

const utf8 = new TextDecoder();

function concatBytes(parts: Uint8Array[], size: number): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) (out.set(p, at), (at += p.length));
  return out;
}

/**
 * Splits bytes into lines in linear time: only the new bytes are scanned for a newline, and an
 * unfinished line is kept as pieces and joined once. A line over `maxBytes` (finished or not) throws
 * `tooLong()`, so a server can't make Halo hold, or re-scan, an endless line.
 */
export class LineSplitter {
  private pieces: Uint8Array[] = [];
  private size = 0;

  constructor(private maxBytes: number, private tooLong: () => Error) {}

  push(chunk: Uint8Array, line: (text: string) => void): void {
    for (let start = 0; ; ) {
      const nl = chunk.indexOf(10, start);
      const end = nl < 0 ? chunk.length : nl;
      if (this.size + (end - start) > this.maxBytes) throw this.tooLong();
      if (nl < 0) {
        // A copy: the chunk's buffer may be reused by the stream.
        if (end > start) (this.pieces.push(chunk.slice(start)), (this.size += end - start));
        return;
      }
      const bytes = this.pieces.length ? concatBytes([...this.pieces, chunk.subarray(start, nl)], this.size + nl - start) : chunk.subarray(start, nl);
      this.pieces = [];
      this.size = 0;
      line(utf8.decode(bytes));
      start = nl + 1;
    }
  }

  /** The last line, when the stream ended without a newline after it. */
  finish(line: (text: string) => void): void {
    if (!this.size) return;
    const bytes = concatBytes(this.pieces, this.size);
    this.pieces = [];
    this.size = 0;
    line(utf8.decode(bytes));
  }
}

/**
 * A response body's chunks, counted as they arrive (decoded: a gzip bomb is as big as it unpacks to).
 * Past `max` bytes the stream is cancelled and `tooBig()` thrown, so the rest is never read; the
 * stream is also let go when the caller stops reading.
 */
async function* boundedChunks(body: ReadableStream<Uint8Array>, max: number, tooBig: () => Error): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      total += value.length;
      if (total > max) throw tooBig();
      yield value;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/** A response body as text, at most `max` bytes decoded. */
async function boundedText(body: ReadableStream<Uint8Array> | null, max: number, tooBig: () => Error): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  if (body) for await (const chunk of boundedChunks(body, max, tooBig)) (parts.push(chunk), (size += chunk.length));
  return utf8.decode(concatBytes(parts, size));
}

/** The first `bytes` of a response body as text; the rest is not read (an error page's message needs no more). */
async function bodyStart(res: Response, bytes: number): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  if (!reader) return "";
  try {
    while (size < bytes) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return utf8.decode(concatBytes(parts, size).subarray(0, bytes));
}

// ── Command lines ──

/**
 * Split a command into argv like a shell would for simple cases: whitespace separates,
 * '...' is literal, "..." allows \" and \\, and a backslash outside quotes escapes the next
 * character. No variables, globs or operators: the command never runs through a shell.
 */
export function splitCommand(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && (command[i + 1] === '"' || command[i + 1] === "\\")) cur += command[++i];
      else cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === "\\" && i + 1 < command.length) {
      cur += command[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (quote) throw new HaloError(`Unclosed ${quote} in MCP command: ${command}`, { code: "TOOL_CONFIG" });
  if (has) out.push(cur);
  return out;
}

// ── stdio ──

/**
 * Each stdio server runs in its own process group (POSIX), so closing it reaches what it started:
 * `npx`'s and `uvx`'s `node` or `python` child, a shell wrapper's program. On Windows a server is
 * one process, as before.
 */
const GROUPS = process.platform !== "win32";

/** Servers whose process group may still hold a process, for the exit and signal hooks. */
const liveGroups = new Set<StdioTransport>();
let hooksInstalled = false;

/**
 * A server in its own group doesn't get the terminal's Ctrl-C, so Halo passes it on: on SIGINT,
 * SIGTERM or SIGHUP every group gets SIGTERM, and Halo then dies of the signal as it would have,
 * unless something else in the process handles that signal (`halo serve` stops gracefully and
 * closes its servers itself). On exit, any group still there gets SIGKILL.
 */
function installExitHooks(): void {
  if (hooksInstalled || !GROUPS) return;
  hooksInstalled = true;
  process.on("exit", () => {
    for (const t of liveGroups) t.signalGroup("SIGKILL");
  });
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const sig of signals) {
    const handler = () => {
      if (process.listenerCount(sig) > 1) return;
      for (const t of liveGroups) t.signalGroup("SIGTERM");
      // Nothing else handles it: die of it, as Halo would have without this hook.
      for (const [s, h] of handlers) process.off(s, h);
      process.kill(process.pid, sig);
    };
    handlers.set(sig, handler);
    process.on(sig, handler);
  }
}

/** How a stdio server ended, when it ended by itself (not because Halo closed it). */
export interface McpExit {
  code: number | null;
  /** How long it ran, in ms. */
  ranMs: number;
  /** The last of what it wrote to stderr. */
  stderr: string;
}

class StdioTransport implements Transport {
  private proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>;
  private pending = new Map<JsonRpcId, { resolve: (m: JsonRpcMessage) => void; reject: (e: unknown) => void }>();
  private stderrTail = "";
  private exited = false;
  /** Set once Halo starts closing it: its exit then isn't the server's doing. */
  private closing = false;
  private readonly startedAt = Date.now();
  protocolVersion?: string;
  onNotification?: (msg: JsonRpcMessage) => void;
  /** Called when the server exits by itself. */
  onExit?: (exit: McpExit) => void;

  /** The private empty folder the server runs in, when the declaration has no cwd: (removed when it exits). */
  private scratch?: string;

  constructor(private label: string, argv: string[], env: Record<string, string>, cwd?: string, private killGraceMs = DEFAULT_KILL_GRACE_MS, private maxLineBytes = DEFAULT_LIMITS.maxResponseBytes) {
    try {
      // mkdtemp makes the folder 0700: only this user can look in it.
      if (cwd === undefined) this.scratch = mkdtempSync(join(tmpdir(), "halo-mcp-"));
      this.proc = Bun.spawn(argv, { env, cwd: cwd ?? this.scratch, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: GROUPS });
    } catch (err) {
      this.removeScratch();
      throw new HaloError(`${label}: could not start MCP server "${argv.join(" ")}": ${(err as Error).message}`, { code: "TOOL_CONFIG", cause: err });
    }
    if (GROUPS) {
      installExitHooks();
      liveGroups.add(this);
    }
    void this.readStdout();
    void this.readStderr();
    void this.proc.exited.then((code) => {
      this.exited = true;
      this.removeScratch();
      const tail = this.stderrTail.trim();
      const err = new HaloError(`${label}: MCP server exited (code ${code})${tail ? `: ${tail.slice(-500)}` : ""}`, { code: "TOOL_FAILED", retryable: true });
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      if (!this.closing) {
        // What it started may outlive it: end the rest of its group too.
        void this.endGroup();
        try {
          this.onExit?.({ code, ranMs: Date.now() - this.startedAt, stderr: tail.slice(-500) });
        } catch {}
      }
    });
  }

  get alive(): boolean {
    return !this.exited && !this.closing;
  }

  get pid(): number {
    return this.proc.pid;
  }

  /** Send a signal to the server's whole group (on Windows, to the server). False when nothing was there to get it. */
  signalGroup(signal: NodeJS.Signals | 0): boolean {
    try {
      if (GROUPS) process.kill(-this.proc.pid, signal);
      else if (signal !== 0 && !this.exited) this.proc.kill(signal);
      else return !this.exited;
      return true;
    } catch {
      return false;
    }
  }

  /** SIGTERM the group, wait up to the grace period for it to empty, then SIGKILL what is left. */
  private async endGroup(): Promise<void> {
    if (!this.signalGroup("SIGTERM")) return void liveGroups.delete(this);
    const deadline = Date.now() + this.killGraceMs;
    while (Date.now() < deadline && (!this.exited || this.signalGroup(0))) await Bun.sleep(Math.min(25, Math.max(1, deadline - Date.now())));
    if (!this.exited || this.signalGroup(0)) this.signalGroup("SIGKILL");
    if (!this.exited) await this.proc.exited;
    liveGroups.delete(this);
  }

  private removeScratch(): void {
    if (!this.scratch) return;
    try {
      rmSync(this.scratch, { recursive: true, force: true });
    } catch {}
    this.scratch = undefined;
  }

  private async readStdout(): Promise<void> {
    let tooLong: HaloError | undefined;
    const lines = new LineSplitter(this.maxLineBytes, () => (tooLong = new HaloError(`${this.label}: the MCP server wrote a line longer than ${this.maxLineBytes} bytes, so Halo stopped it; raise the limit with max_response_bytes: on the declaration (now max_response_bytes: ${this.maxLineBytes})`, { code: "MCP_LIMIT" })));
    const onLine = (text: string) => {
      const line = text.trim();
      if (line) this.receive(line);
    };
    try {
      for await (const chunk of this.proc.stdout) lines.push(chunk, onLine);
    } catch (err) {
      if (!tooLong || err !== tooLong) throw err;
      // What it is sending can't be held, and framing can't resume mid-line: answer what waits, and stop it with its group.
      for (const p of this.pending.values()) p.reject(tooLong);
      this.pending.clear();
      void this.close();
    }
  }

  private async readStderr(): Promise<void> {
    const decoder = new TextDecoder();
    // Servers log to stderr; keep the last few KB for error messages.
    for await (const chunk of this.proc.stderr) this.stderrTail = (this.stderrTail + decoder.decode(chunk, { stream: true })).slice(-4000);
  }

  private receive(line: string): void {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // Not JSON-RPC (a server that prints a banner to stdout): skip it.
    }
    if (msg.method !== undefined) {
      if (msg.id !== undefined && msg.id !== null) this.write(answerServerRequest(msg));
      else this.onNotification?.(msg);
      return;
    }
    if (msg.id === undefined || msg.id === null) return;
    const p = this.pending.get(msg.id);
    if (p) {
      this.pending.delete(msg.id);
      p.resolve(msg);
    }
  }

  private write(msg: JsonRpcMessage): void {
    if (this.exited) throw new HaloError(`${this.label}: MCP server is not running`, { code: "TOOL_FAILED", retryable: true });
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
    this.proc.stdin.flush();
  }

  request(msg: JsonRpcMessage, signal: AbortSignal): Promise<JsonRpcMessage> {
    return new Promise((resolve, reject) => {
      const id = msg.id!;
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        // Tell the server to stop working on it.
        try {
          this.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "aborted" } });
        } catch {}
        reject(signal.reason);
      };
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (m) => (signal.removeEventListener("abort", onAbort), resolve(m)),
        reject: (e) => (signal.removeEventListener("abort", onAbort), reject(e)),
      });
      try {
        this.write(msg);
      } catch (err) {
        this.pending.delete(id);
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    });
  }

  async notify(msg: JsonRpcMessage): Promise<void> {
    this.write(msg);
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (!this.exited) {
      try {
        this.proc.stdin.end();
      } catch {}
    }
    // Even when the server itself has gone, its children may not have.
    await this.endGroup();
  }
}

// ── Streamable HTTP ──

/** Parse a text/event-stream body into its `data:` payloads. */
async function* sseMessages(body: AsyncIterable<Uint8Array>, maxBytes: number, tooBig: () => Error): AsyncGenerator<string> {
  const lines = new LineSplitter(maxBytes, tooBig);
  let data: string[] = [];
  // yield can't be called from inside the splitter's callback, so a finished event is held until the chunk is done.
  const events: string[] = [];
  const onLine = (raw: string) => {
    const line = raw.replace(/\r$/, "");
    if (line === "") {
      if (data.length) events.push(data.join("\n"));
      data = [];
    } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  };
  for await (const chunk of body) {
    lines.push(chunk, onLine);
    for (const event of events.splice(0)) yield event;
  }
  lines.finish(onLine);
  for (const event of events.splice(0)) yield event;
  if (data.length) yield data.join("\n");
}

class HttpTransport implements Transport {
  private sessionId?: string;
  protocolVersion?: string;
  onNotification?: (msg: JsonRpcMessage) => void;
  readonly alive = true;

  /** `connection`: the OAuth connection that signs the requests (fetchFn is the broker's), if any. */
  constructor(private label: string, private url: string, private headers: Record<string, string>, private fetchFn: typeof fetch, private connection?: string, private maxBytes = DEFAULT_LIMITS.maxResponseBytes) {}

  /** A body that decodes to more than max_response_bytes: its own error, naming the setting. */
  private tooBig = () => new HaloError(`${this.label}: the MCP server's response is larger than ${this.maxBytes} bytes once decoded, so Halo stopped reading it; raise the limit with max_response_bytes: on the declaration (now max_response_bytes: ${this.maxBytes})`, { code: "MCP_LIMIT" });

  private async post(msg: JsonRpcMessage, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...this.headers };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    if (this.protocolVersion) headers["MCP-Protocol-Version"] = this.protocolVersion;
    const res = await this.fetchFn(this.url, { method: "POST", headers, body: JSON.stringify(msg), signal });
    const session = res.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    return res;
  }

  private async fail(res: Response): Promise<never> {
    const text = (await bodyStart(res, 4096).catch(() => "")).slice(0, 500);
    // 404 with a session means the server forgot it: the client re-initializes.
    if (res.status === 404 && this.sessionId) {
      this.sessionId = undefined;
      throw new HaloError(`${this.label}: MCP session expired`, { code: "MCP_SESSION_EXPIRED", retryable: true });
    }
    const challenge = bearerChallenge(res.headers.get("www-authenticate"));
    // A token without the scope a tool needs: a person signs in again, approving more (Halo never widens on its own).
    if (res.status === 403 && this.connection && challenge?.error === "insufficient_scope") {
      throw new AuthRequired(this.connection, `${this.label}'s server wants more access than it was granted${challenge.scope ? ` (scope: ${challenge.scope.slice(0, 200)})` : ""}; add it to scopes: and sign in again`);
    }
    const auth =
      res.status === 401 && !this.connection && challenge
        ? ` (this server signs in with OAuth: add auth: "discover" to the tool${challenge.resource_metadata ? "" : " (or auth: <an OAuth declaration>)"} and run halo auth login ${this.label})`
        : res.status === 401 || res.status === 403
          ? this.connection
            ? ` (it refused ${this.connection}'s token)`
            : " (check the tool's apiKey:)"
          : "";
    throw new HaloError(`${this.label}: MCP server answered ${res.status}${auth}${text ? `: ${text}` : ""}`, { code: "TOOL_FAILED", retryable: res.status === 429 || res.status >= 500 });
  }

  async request(msg: JsonRpcMessage, signal: AbortSignal): Promise<JsonRpcMessage> {
    const res = await this.post(msg, signal);
    if (!res.ok) return this.fail(res);
    const type = res.headers.get("content-type") ?? "";
    const handle = (m: JsonRpcMessage): JsonRpcMessage | undefined => {
      if (m.method !== undefined) {
        if (m.id !== undefined && m.id !== null) void this.post(answerServerRequest(m)).catch(() => {});
        else this.onNotification?.(m);
        return undefined;
      }
      return m.id === msg.id ? m : undefined;
    };
    if (type.includes("text/event-stream") && res.body) {
      for await (const data of sseMessages(boundedChunks(res.body, this.maxBytes, this.tooBig), this.maxBytes, this.tooBig)) {
        let parsed: JsonRpcMessage | JsonRpcMessage[];
        try {
          parsed = JSON.parse(data);
        } catch {
          continue;
        }
        for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
          const found = handle(m);
          // Returning stops the stream: the rest of the body is let go.
          if (found) return found;
        }
      }
      throw new HaloError(`${this.label}: MCP server closed the stream without answering ${msg.method}`, { code: "TOOL_FAILED", retryable: true });
    }
    const text = await boundedText(res.body, this.maxBytes, this.tooBig);
    let parsed: JsonRpcMessage | JsonRpcMessage[];
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new HaloError(`${this.label}: MCP server sent a response that is not JSON: ${text.slice(0, 200)}`, { code: "TOOL_FAILED" });
    }
    for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
      const found = handle(m);
      if (found) return found;
    }
    throw new HaloError(`${this.label}: MCP server did not answer ${msg.method}`, { code: "TOOL_FAILED" });
  }

  async notify(msg: JsonRpcMessage): Promise<void> {
    const res = await this.post(msg);
    if (!res.ok && res.status !== 202) return this.fail(res);
    await res.body?.cancel().catch(() => {});
  }

  async close(): Promise<void> {
    // End the session, when the server gave us one (it may answer 405: that's fine).
    if (!this.sessionId) return;
    const headers: Record<string, string> = { ...this.headers, "Mcp-Session-Id": this.sessionId };
    if (this.protocolVersion) headers["MCP-Protocol-Version"] = this.protocolVersion;
    this.sessionId = undefined;
    await this.fetchFn(this.url, { method: "DELETE", headers, signal: AbortSignal.timeout(2000) }).then((r) => r.body?.cancel(), () => {});
  }
}

// ── Client ──

export type McpToolInfo = McpToolDefinition;

/** Wait `ms`, or until the signal aborts (then reject with its reason). */
function sleepUnless(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => (clearTimeout(timer), reject(signal.reason));
    const timer = setTimeout(() => (signal.removeEventListener("abort", onAbort), resolve()), ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export type McpTarget =
  | { kind: "stdio"; argv: string[]; env: Record<string, string>; cwd?: string }
  | { kind: "http"; url: string; headers: Record<string, string> };

/** A connection to one MCP server, initialized once and reconnected when it drops. */
export class McpClient {
  private transport?: Transport;
  private ready?: Promise<Transport>;
  private nextId = 1;
  private toolCache?: McpToolInfo[];
  /** Requests that carry a progressToken (their id), and what to do with each progress notification. */
  private progress = new Map<unknown, (p: McpProgress) => void>();
  /** What the server said about itself in initialize. */
  server?: { protocolVersion: string; capabilities: Record<string, unknown>; serverInfo?: { name: string; version?: string }; instructions?: string };

  constructor(
    readonly label: string,
    private target: McpTarget,
    private fetchFn: typeof fetch = fetch,
    private timeoutMs = DEFAULT_TIMEOUT_MS,
    private maxMs = DEFAULT_MAX_MS,
    /** The OAuth connection whose broker signs this client's requests (fetchFn), if any. */
    readonly connection?: string,
    lifetime: Partial<McpLifetime> = {},
    limits: Partial<McpLimits> = {},
  ) {
    this.life = { ...DEFAULT_LIFETIME, startMs: timeoutMs, ...lifetime };
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  private readonly life: McpLifetime;
  private readonly limits: McpLimits;
  /** When the server last exited by itself, within the restart window (ms since epoch). */
  private exits: number[] = [];
  private lastStderr = "";
  private inFlight = 0;
  private idleTimer?: ReturnType<typeof setTimeout>;

  /** Where the tokens a signed client sends are reported, for the runs' secret masking. */
  readonly secretSinks = new Set<(name: string, value: string) => void>();

  /** The running stdio server's process id (its group's), if one is running. */
  get pid(): number | undefined {
    return this.transport instanceof StdioTransport && this.transport.alive ? this.transport.pid : undefined;
  }

  private open(): Transport {
    const t = this.target;
    if (t.kind === "http") return new HttpTransport(this.label, t.url, t.headers, this.fetchFn, this.connection, this.limits.maxResponseBytes);
    const transport = new StdioTransport(this.label, t.argv, t.env, t.cwd, this.life.killGraceMs, this.limits.maxResponseBytes);
    transport.onExit = (e) => {
      // A server that ran a good while before exiting starts the count again.
      if (e.ranMs >= this.life.cleanRunMs) this.exits = [];
      this.exits.push(Date.now());
      this.lastStderr = e.stderr;
    };
    return transport;
  }

  /**
   * Before starting a server that exited by itself: wait (0.5s, doubling with each recent exit, up
   * to the cap), or refuse with MCP_CRASHING after too many exits in the window.
   */
  private async restartWait(signal: AbortSignal): Promise<void> {
    if (!this.exits.length) return;
    const now = Date.now();
    this.exits = this.exits.filter((t) => now - t < this.life.windowMs);
    const n = this.exits.length;
    if (n >= this.life.maxExits) {
      const again = Math.ceil((this.exits[0]! + this.life.windowMs - now) / 1000);
      throw new HaloError(
        `${this.label}: the MCP server exited ${n} times in ${Math.round(this.life.windowMs / 60_000) || 1} minute(s), so Halo stopped starting it; it tries again in ${again}s${this.lastStderr ? `. Its last output: ${this.lastStderr}` : ""}`,
        { code: "MCP_CRASHING" },
      );
    }
    if (!n) return;
    const wait = this.exits[n - 1]! + Math.min(this.life.backoffMs * 2 ** (n - 1), this.life.backoffCapMs) - now;
    if (wait > 0) await sleepUnless(wait, signal);
  }

  private connect(signal: AbortSignal): Promise<Transport> {
    if (this.ready && this.transport?.alive !== false) return this.ready;
    this.toolCache = undefined;
    this.transport = undefined;
    let opened: Transport | undefined;
    const ready = (async () => {
      await this.restartWait(signal);
      const transport = (opened = this.open());
      transport.onNotification = (m) => {
        if (m.method === "notifications/tools/list_changed") this.toolCache = undefined;
        if (m.method === "notifications/progress") {
          const p = m.params ?? {};
          this.progress.get(p.progressToken)?.({ progress: Number(p.progress), ...(typeof p.total === "number" ? { total: p.total } : {}), ...(typeof p.message === "string" ? { message: p.message.slice(0, 500) } : {}) });
        }
      };
      this.transport = transport;
      // initialize has its own limit (start_ms): `npx -y` may download the server first.
      const init = await this.send(transport, "initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }, signal, undefined, this.life.startMs);
      if (!MCP_SUPPORTED_VERSIONS.includes(init?.protocolVersion)) {
        await transport.close();
        throw new HaloError(`${this.label}: MCP server speaks protocol version ${init?.protocolVersion}, Halo supports ${MCP_SUPPORTED_VERSIONS.join(", ")}`, { code: "TOOL_CONFIG" });
      }
      transport.protocolVersion = init.protocolVersion;
      this.server = { protocolVersion: init.protocolVersion, capabilities: init.capabilities ?? {}, serverInfo: init.serverInfo, instructions: init.instructions };
      await transport.notify({ jsonrpc: "2.0", method: "notifications/initialized" });
      return transport;
    })();
    this.ready = ready;
    // A failed connect isn't cached: the next call tries again.
    ready.catch(() => {
      if (this.ready === ready) {
        this.ready = undefined;
        this.transport = undefined;
      }
      void opened?.close().catch(() => {});
    });
    return ready;
  }

  /**
   * Send one request. It may go `timeoutMs` without an answer; with `onProgress`, it carries a
   * progressToken, and each progress notification for it restarts that wait, up to `maxMs` in all.
   */
  private async send(transport: Transport, method: string, params: unknown, signal: AbortSignal, onProgress?: (p: McpProgress) => void, limitMs = this.timeoutMs): Promise<any> {
    const id = this.nextId++;
    const timer = new AbortController();
    let why: string | undefined;
    const stop = (reason: string) => {
      why = reason;
      timer.abort(new TimeoutError(reason));
    };
    const idleText = `${this.label}: MCP ${method} took longer than ${limitMs}ms${onProgress ? " without reporting progress" : ""}${method === "initialize" && limitMs !== this.timeoutMs ? " (start_ms)" : ""}`;
    let idle = setTimeout(() => stop(idleText), limitMs);
    const total = onProgress ? setTimeout(() => stop(`${this.label}: MCP ${method} took longer than ${this.maxMs}ms in all (max_ms)`), this.maxMs) : undefined;
    if (onProgress) {
      params = { ...(params as object), _meta: { ...((params as { _meta?: object })._meta ?? {}), progressToken: id } };
      this.progress.set(id, (p) => {
        clearTimeout(idle);
        idle = setTimeout(() => stop(idleText), limitMs);
        try {
          onProgress(p);
        } catch {}
      });
    }
    try {
      const res = await transport.request({ jsonrpc: "2.0", id, method, params }, AbortSignal.any([signal, timer.signal]));
      if (res.error) throw new McpError(`${this.label}: ${method} failed: ${res.error.message}`, res.error.code, res.error.data);
      return res.result;
    } catch (err) {
      if (why && !signal.aborted) throw new TimeoutError(why);
      throw err;
    } finally {
      clearTimeout(idle);
      clearTimeout(total);
      this.progress.delete(id);
    }
  }

  /** Send a request, connecting (or reconnecting) first. */
  async request(method: string, params: unknown, signal: AbortSignal = new AbortController().signal, onProgress?: (p: McpProgress) => void): Promise<any> {
    this.inFlight++;
    clearTimeout(this.idleTimer);
    try {
      return await this.send(await this.connect(signal), method, params, signal, onProgress);
    } catch (err) {
      // The HTTP server forgot our session: initialize again, once.
      if (err instanceof HaloError && err.code === "MCP_SESSION_EXPIRED") {
        this.ready = undefined;
        return this.send(await this.connect(signal), method, params, signal, onProgress);
      }
      throw err;
    } finally {
      this.inFlight--;
      this.armIdle();
    }
  }

  /** With idle_ms, stop a stdio server that has had no requests for that long. The next call starts it again. */
  private armIdle(): void {
    if (this.inFlight || !(this.life.idleMs > 0) || this.target.kind !== "stdio" || !this.transport) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.inFlight) void this.close();
    }, this.life.idleMs);
    // An idle server never keeps Halo running.
    (this.idleTimer as { unref?: () => void }).unref?.();
  }

  /**
   * Every item of a paginated list, following `nextCursor`. A server that never stops sending a
   * cursor, or sends a huge list, can't hold Halo: it is cut off at max_pages: pages or max_items: items.
   */
  private async listAll(method: string, key: string, signal?: AbortSignal): Promise<unknown[]> {
    const { maxPages, maxItems } = this.limits;
    const items: unknown[] = [];
    for (let pages = 1, cursor: string | undefined; ; pages++) {
      const page = await this.request(method, cursor ? { cursor } : {}, signal);
      const got: unknown[] = Array.isArray(page?.[key]) ? page[key] : [];
      if (items.length + got.length > maxItems) {
        throw new HaloError(`${this.label}: the MCP server's ${method} returned more than ${maxItems} items, so Halo stopped reading it; raise the limit with max_items: on the declaration (now max_items: ${maxItems})`, { code: "MCP_LIMIT" });
      }
      for (const item of got) items.push(item);
      cursor = typeof page?.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined;
      if (!cursor) return items;
      if (pages >= maxPages) {
        throw new HaloError(`${this.label}: the MCP server's ${method} went on for more than ${maxPages} pages (it kept sending a nextCursor), so Halo stopped reading it; raise the limit with max_pages: on the declaration (now max_pages: ${maxPages})`, { code: "MCP_LIMIT" });
      }
    }
  }

  /** All the server's tools, following `nextCursor`. Cached until the server says they changed. */
  async listTools(signal?: AbortSignal): Promise<McpToolInfo[]> {
    if (this.toolCache && this.transport?.alive) return this.toolCache;
    const tools = (await this.listAll("tools/list", "tools", signal)) as McpToolInfo[];
    this.toolCache = tools;
    return tools;
  }

  async listResources(signal?: AbortSignal): Promise<unknown[]> {
    return this.listAll("resources/list", "resources", signal);
  }

  async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    const t = this.transport;
    this.transport = undefined;
    this.ready = undefined;
    this.toolCache = undefined;
    await t?.close().catch(() => {});
  }
}

// ── Connections per declaration ──

const clients = new Map<string, McpClient>();

type Config = (name: string | number) => unknown;

/** Where a declaration's server lives: a URL (positional or `url:`) or a command. */
export function mcpTarget(label: string, config: Config, environ: Record<string, string | undefined> = process.env, projectDir = process.cwd()): McpTarget {
  const first = config(0);
  const url = config("url") ?? (typeof first === "string" && /^https?:\/\//i.test(first.trim()) ? first.trim() : undefined);
  if (url !== undefined) {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) throw new HaloError(`Tool "${label}": MCP url: must be an http(s) URL`, { code: "TOOL_CONFIG" });
    const headers: Record<string, string> = {};
    const extra = config("headers");
    if (extra && typeof extra === "object") for (const [k, v] of Object.entries(extra)) headers[k] = String(v);
    const key = config("apiKey");
    if (typeof key === "string" && key) headers.Authorization = `Bearer ${key}`;
    return { kind: "http", url, headers };
  }
  const command = first ?? config("command");
  if (typeof command !== "string" || !command.trim()) {
    throw new HaloError(`Tool "${label}" needs a server command or url:, e.g. MCP("npx -y @modelcontextprotocol/server-everything") or MCP(url: "https://example.com/mcp")`, { code: "TOOL_CONFIG" });
  }
  const cwdArg = config("cwd");
  if (cwdArg !== undefined && cwdArg !== null && (typeof cwdArg !== "string" || !cwdArg)) throw new HaloError(`Tool "${label}": cwd: must be a folder, e.g. cwd: "."`, { code: "TOOL_CONFIG" });
  const cwd = typeof cwdArg === "string" ? resolve(projectDir, cwdArg) : undefined;
  let argv = splitCommand(command);
  // Without cwd: the server starts in a private empty folder, so paths in the command mean the project's files.
  if (cwd === undefined) argv = resolveCommandPaths(argv, projectDir);
  // Bun loads .env from its working folder: in the project's own folder, that is the project's secrets.
  else if (cwd === resolve(projectDir)) argv = withoutBunEnvFile(argv);
  // The child sees only PATH and HOME, plus what the declaration passes on.
  const env: Record<string, string> = {};
  for (const name of ["PATH", "HOME"]) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  // Passed-on variables come from the runtime's environment (RuntimeConfig.env), like Env.NAME does.
  const pass = config("env");
  if (Array.isArray(pass)) {
    for (const name of pass) {
      if (typeof name !== "string") throw new HaloError(`Tool "${label}": env: lists variable names, e.g. env: ["GITHUB_TOKEN"]`, { code: "TOOL_CONFIG" });
      if (environ[name] !== undefined) env[name] = environ[name]!;
    }
  } else if (pass && typeof pass === "object") {
    for (const [k, v] of Object.entries(pass)) if (v !== undefined && v !== null) env[k] = typeof v === "string" ? v : JSON.stringify(v);
  } else if (pass !== undefined && pass !== null) {
    throw new HaloError(`Tool "${label}": env: must be a list of variable names, e.g. env: ["GITHUB_TOKEN"]`, { code: "TOOL_CONFIG" });
  }
  return { kind: "stdio", argv, env, ...(cwd !== undefined ? { cwd } : {}) };
}

/**
 * Make the command's relative paths absolute, against the project folder, for a server that
 * starts somewhere else: a program named by path (`./bin/server`, `dist/server.js`), an
 * argument that is `.`, `..` or starts with `./` or `../` (also after `--flag=`), and any
 * other argument that names a file or folder that exists in the project (`bun server.ts`).
 * A bare program name (`npx`, `bun`) is still found on PATH.
 */
export function resolveCommandPaths(argv: string[], projectDir: string): string[] {
  const explicit = (a: string) => a === "." || a === ".." || a.startsWith("./") || a.startsWith("../");
  return argv.map((arg, i) => {
    if (!arg || isAbsolute(arg)) return arg;
    if (i === 0) return arg.includes("/") ? resolve(projectDir, arg) : arg;
    if (explicit(arg)) return resolve(projectDir, arg);
    const flag = arg.match(/^(--?[\w-]+=)(.+)$/);
    if (flag) return explicit(flag[2]!) ? flag[1] + resolve(projectDir, flag[2]!) : arg;
    if (arg.startsWith("-") || arg.includes("://") || arg.startsWith("@")) return arg;
    return existsSync(join(projectDir, arg)) ? resolve(projectDir, arg) : arg;
  });
}

/** `bun <script>` or `bun run ...` with --no-env-file, so Bun doesn't read the folder's .env. */
function withoutBunEnvFile(argv: string[]): string[] {
  const [exe, next] = argv;
  const bun = !!exe && /^bun(\.exe|\.native)?$/i.test(basename(exe));
  if (!bun || next === undefined || next === "x" || argv.includes("--no-env-file")) return argv;
  return [exe, "--no-env-file", ...argv.slice(1)];
}

/** An OAuth connection that signs an HTTP MCP client's requests, through the broker. */
export interface McpAuth {
  conn: OAuthConnection;
  broker: TokenBroker;
}

/**
 * The shared client for a declaration's config (a new one when the config differs). With `auth`,
 * every request goes through the broker: the token is added for the server's origin only, a 401
 * refreshes and retries once, and a redirect to another origin is refused. One client per account,
 * so two people's runs never share a session.
 */
export function mcpClient(label: string, config: Config, fetchFn: typeof fetch = fetch, environ?: Record<string, string | undefined>, auth?: McpAuth, options: { serving?: boolean } = {}): McpClient {
  const target = mcpTarget(label, config, environ);
  const ms = (name: string, fallback: number, zero = false) => {
    const n = Number(config(name) ?? fallback);
    return Number.isFinite(n) && (n > 0 || (zero && n === 0)) ? n : fallback;
  };
  const timeoutMs = ms("timeout_ms", DEFAULT_TIMEOUT_MS);
  const maxMs = Math.max(timeoutMs, ms("max_ms", DEFAULT_MAX_MS));
  // A server that sits unused is stopped under halo serve and halo mcp (never for halo run), unless idle_ms: says otherwise.
  const lifetime = { startMs: ms("start_ms", timeoutMs), idleMs: ms("idle_ms", options.serving ? SERVING_IDLE_MS : 0, true), killGraceMs: ms("kill_grace_ms", DEFAULT_KILL_GRACE_MS) };
  const limits = { maxPages: ms("max_pages", DEFAULT_LIMITS.maxPages), maxItems: ms("max_items", DEFAULT_LIMITS.maxItems), maxResponseBytes: ms("max_response_bytes", DEFAULT_LIMITS.maxResponseBytes) };
  const signer = auth && target.kind === "http" ? auth : undefined;
  const c = signer?.conn;
  // Hash the config, so keys and tokens don't sit in the map's keys as plain text.
  const key = String(Bun.hash(JSON.stringify([target, timeoutMs, maxMs, lifetime, limits, c ? [connectionId(c), c.tokenUrl, c.clientSecret ?? "", c.resource ?? "", c.scopes] : null])));
  let client = clients.get(key);
  if (!client) {
    if (signer && target.kind === "http") {
      const origin = new URL(target.url).origin;
      let made: McpClient | undefined;
      const signed = ((url: string | URL | Request, init: RequestInit = {}) =>
        signer.broker.fetch(signer.conn, String(url instanceof Request ? url.url : url), init, {
          origins: [origin],
          fetch: fetchFn,
          signal: init.signal ?? undefined,
          onSecret: (n, v) => {
            for (const s of made?.secretSinks ?? []) s(n, v);
          },
          crossOriginRedirects: "refuse",
        })) as typeof fetch;
      client = made = new McpClient(label, target, signed, timeoutMs, maxMs, signer.conn.name, lifetime, limits);
    } else {
      client = new McpClient(label, target, fetchFn, timeoutMs, maxMs, undefined, lifetime, limits);
    }
    clients.set(key, client);
  }
  return client;
}

/**
 * The client for a tool call (or a listing of its methods), signed with the tool's `auth:` when it
 * has one: a declared OAuth connection, or (`auth: "discover"`) the one stored for its server.
 */
async function clientFor(tool: ToolDeclaration, config: Config, services: ToolServices): Promise<McpClient> {
  const name = authName(tool);
  const options = { serving: services.serving === true };
  if (name === undefined) return mcpClient(tool.name, config, services.fetch, services.env, undefined, options);
  const target = mcpTarget(tool.name, config, services.env);
  if (target.kind !== "http") throw new HaloError(`Tool "${tool.name}": auth: is for an MCP server reached by url:; a command's server signs in by itself`, { code: "TOOL_CONFIG" });
  const oauth = services.oauth;
  const conn = name === "discover" ? await oauth?.discovered?.(tool, target.url) : oauth?.connection(tool);
  if (!conn) throw new HaloError(`Tool "${tool.name}": auth: needs a runtime that signs requests (this one has no OAuth broker)`, { code: "TOOL_CONFIG" });
  const client = mcpClient(tool.name, config, services.fetch, services.env, { conn, broker: oauth?.broker ?? defaultBroker() }, options);
  if (oauth?.secret) client.secretSinks.add(oauth.secret);
  return client;
}

/** Shut down every MCP connection (stdio servers exit). Call from the runtime's close(). */
export async function closeMcpClients(): Promise<void> {
  const all = [...clients.values()];
  clients.clear();
  await Promise.all(all.map((c) => c.close()));
}

// ── Results ──

function maybeJson(text: string): unknown {
  if (/^\s*[[{"]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {}
  }
  return text;
}

function contentItem(item: any): unknown {
  switch (item?.type) {
    case "text":
      return item.text;
    case "image":
    case "audio":
      return { type: item.type, mimeType: item.mimeType, data: item.data };
    case "resource":
      return item.resource?.text !== undefined ? maybeJson(item.resource.text) : item.resource;
    default:
      return item;
  }
}

/** A tools/call result as a Halo value: structuredContent, else the text (JSON parsed), else the content items. */
export function mcpResultValue(result: any): unknown {
  if (result?.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent;
  const content: any[] = Array.isArray(result?.content) ? result.content : [];
  if (content.every((c) => c?.type === "text")) return maybeJson(content.map((c) => c.text).join("\n"));
  const items = content.map(contentItem);
  return items.length === 1 ? items[0] : items;
}

function errorText(result: any): string {
  const content: any[] = Array.isArray(result?.content) ? result.content : [];
  const text = content.filter((c) => c?.type === "text").map((c) => c.text).join("\n").trim();
  return text || "the tool reported an error";
}

// ── Provider ──

/** Map a server tool to the method an agent sees, with its effect under the declaration (by default, its annotations'). */
export function mcpToolMethod(tool: McpToolInfo, effect: ToolEffect = annotationEffect(tool.annotations)): ToolMethod {
  return {
    name: tool.name,
    description: tool.description ?? tool.annotations?.title ?? tool.title ?? tool.name,
    params: tool.inputSchema ?? { type: "object", properties: {} },
    effect,
  };
}

/** A server tool as the declaration and halo.lock leave it. */
interface Vetted {
  effect: ToolEffect;
  /** Not offered, and a pipeline's call fails: hidden by other: "hide" (TOOL_METHOD), or drifted (MCP_DRIFT). */
  refused?: { code: "TOOL_METHOD" | "MCP_DRIFT"; message: string };
  /** Changed or new since halo.lock, under drift: "warn": offered, and reported. */
  drift?: string;
}

export function driftMode(config: Config): McpDrift {
  const d = config("drift");
  return (MCP_DRIFT as readonly unknown[]).includes(d) ? (d as McpDrift) : "refuse";
}

/**
 * Each server tool's effect (declared read:/write:/external: first, then other:), and whether
 * halo.lock still vouches for it. A tool with no lock entry for its declaration isn't checked.
 */
function vet(decl: ToolDeclaration, config: Config, services: ToolServices, tools: McpToolInfo[]): Map<string, Vetted> {
  const declared = declaredEffects((k) => config(k));
  const mode = driftMode(config);
  const entry = mode === "off" ? undefined : services.mcpLock?.(decl);
  const drift = entry ? compareTools(entry, tools) : undefined;
  const name = bareName(decl.name);
  const out = new Map<string, Vetted>();
  for (const t of tools) {
    const e = mcpEffect(declared, t.name, () => annotationEffect(t.annotations));
    if (e.hidden) {
      out.set(t.name, { effect: "external", refused: { code: "TOOL_METHOD", message: `${name}.${t.name} is not offered: no read:, write: or external: pattern on ${name} names it, and it says other: "hide"` } });
      continue;
    }
    const what = drift?.changed.includes(t.name) ? `${name}.${t.name}'s definition changed since halo.lock pinned it` : drift?.added.includes(t.name) ? `${name}.${t.name} is new since halo.lock pinned ${name}'s tools` : undefined;
    if (what && mode === "refuse") {
      out.set(t.name, {
        effect: e.effect,
        refused: { code: "MCP_DRIFT", message: `${what}, so it is refused: a server can change what a tool says to steer the model. Read it with \`halo mcp diff\`, then accept it with \`halo mcp lock ${name}\`` },
      });
    } else out.set(t.name, { effect: e.effect, ...(what ? { drift: `${what} (drift: "warn" lets it through)` } : {}) });
  }
  return out;
}

const reportDrift = (decl: ToolDeclaration, services: ToolServices, message: string) => services.violation?.({ policy: decl.name, rule: "MCP_DRIFT", message });

/**
 * What a declaration's server offers now, and what it said about itself, for `halo mcp lock` and
 * `halo mcp diff`: it connects as a call would (env:, apiKey:, auth:), and reads the full tool list.
 */
export async function mcpServerTools(decl: ToolDeclaration, config: Config, services: ToolServices, signal?: AbortSignal): Promise<{ tools: McpToolInfo[]; server: McpClient["server"] }> {
  const client = await clientFor(decl, config, services);
  const tools = await client.listTools(signal);
  return { tools, server: client.server };
}

/** Call args: named args, plus an explicit positional object merged in, or a lone value for the tool's first required param. */
function toolArguments(call: ToolCall, tool: McpToolInfo | undefined): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  if (!call.implicitInput) {
    const [first, ...more] = call.positional;
    if (more.length) throw new HaloError(`${call.tool.name}.${call.method}: pass MCP tool arguments by name, e.g. ${call.tool.name}.${call.method}(query: "...")`, { code: "TOOL_ARGUMENT" });
    if (first && typeof first === "object" && !Array.isArray(first)) Object.assign(args, first);
    else if (first !== undefined) {
      const schema = tool?.inputSchema;
      const name = schema?.required?.[0] ?? (schema?.properties && Object.keys(schema.properties).length === 1 ? Object.keys(schema.properties)[0] : undefined);
      if (!name) throw new HaloError(`${call.tool.name}.${call.method}: pass MCP tool arguments by name, e.g. ${call.tool.name}.${call.method}(name: value)`, { code: "TOOL_ARGUMENT" });
      args[name] = first;
    }
  }
  Object.assign(args, call.named);
  return args;
}

export const mcpProvider: ToolProvider = async (call, services) => {
  const client = await clientFor(call.tool, call.config, services);
  const signal = call.signal;
  switch (call.method) {
    case "list_tools":
      return client.listTools(signal);
    case "list_resources":
      return client.listResources(signal);
    case "read_resource": {
      const uri = call.named.uri ?? (call.implicitInput ? undefined : call.positional[0]);
      if (typeof uri !== "string" || !uri) throw new HaloError(`${call.tool.name}.read_resource needs uri: "..."`, { code: "TOOL_ARGUMENT" });
      const res = await client.request("resources/read", { uri }, signal);
      const contents: any[] = Array.isArray(res?.contents) ? res.contents : [];
      const values = contents.map((c) => (c.text !== undefined ? maybeJson(c.text) : { uri: c.uri, mimeType: c.mimeType, blob: c.blob }));
      return values.length === 1 ? values[0] : values;
    }
  }
  const tools = await client.listTools(signal);
  const vetted = vet(call.tool, call.config, services, tools);
  const tool = tools.find((t) => t.name === call.method);
  if (!tool) {
    const names = [...tools.filter((t) => !vetted.get(t.name)?.refused).map((t) => t.name), ...BUILTIN_METHODS];
    throw new HaloError(`MCP tool "${call.tool.name}" has no method "${call.method}" (use ${names.join(", ")})`, { code: "TOOL_METHOD" });
  }
  const v = vetted.get(tool.name)!;
  if (v.refused) throw new HaloError(v.refused.message, { code: v.refused.code });
  if (v.drift) reportDrift(call.tool, services, v.drift);
  // A file goes to the server inline, as a data: URI string.
  const args = await inlineFiles(toolArguments(call, tool), (ref) => {
    if (!services.media) throw new HaloError(`${call.tool.name}: this runtime can't read the files its runs hold, so it can't send them`, { code: "TOOL_CONFIG" });
    return services.media(ref);
  });
  // A progressToken on every call: a server that reports progress keeps a long call alive (up to max_ms).
  const result = await client.request("tools/call", { name: tool.name, arguments: args }, signal, (p) => services.progress?.(p));
  if (result?.isError) throw new HaloError(`${call.tool.name}.${call.method}: ${errorText(result)}`, { code: "TOOL_FAILED" });
  return mcpResultValue(result);
};

export const MCP_INFO: ProviderInfo = {
  description: "A Model Context Protocol server's tools, over stdio (a command) or Streamable HTTP (url:).",
  methods: async (ctx: ToolInfoContext, services: ToolServices): Promise<ToolMethod[]> => {
    const client = await clientFor(ctx.tool, ctx.config, services);
    const tools = await client.listTools(ctx.signal);
    const vetted = vet(ctx.tool, ctx.config, services, tools);
    const methods: ToolMethod[] = [];
    for (const t of tools) {
      // A server tool named like one of Halo's own methods can't be called (Halo's wins), so it isn't offered.
      if (BUILTIN_METHODS.has(t.name)) continue;
      // Hidden (other: "hide") and drifted tools are never shown to a model.
      const v = vetted.get(t.name)!;
      if (v.refused) continue;
      if (v.drift) reportDrift(ctx.tool, services, v.drift);
      methods.push(mcpToolMethod(t, v.effect));
    }
    // Resources are offered to agents only when the server has some.
    if (client.server?.capabilities.resources) {
      methods.push(
        { name: "list_resources", description: "List the resources this server offers (uri, name, description).", params: { type: "object", properties: {} }, effect: "read" },
        { name: "read_resource", description: "Read one resource by its uri.", params: { type: "object", properties: { uri: { type: "string", description: "The resource's uri" } }, required: ["uri"] }, effect: "read" },
      );
    }
    return methods;
  },
};
