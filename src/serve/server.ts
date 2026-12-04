/**
 * `halo serve`: run Halo pipelines as a service.
 *
 *   - HTTP API: list pipelines, start runs, resume paused runs
 *   - Webhooks: POST /hooks/<path> starts a pipeline with the JSON body as its arguments
 *   - Schedules: cron expressions start pipelines
 *   - Watches: a change in a URL, file, or command's output starts a pipeline
 *   - Slack: Approve/Reject buttons on pause notices answer the run (with a signing secret)
 *   - MCP: the pipelines as tools at /mcp
 *   - Approvals: a run that pauses at `|! yield` / `~> listen` gets a signed
 *     approve/reject link (and an optional Slack notification)
 *   - Halo Studio at /, reading the same telemetry
 *
 * It listens on localhost unless given a token, because run data includes
 * prompts and answers, and the API starts runs that spend money.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { checkLinked, entryPipelines, isPrivate } from "../linker/index.js";
import { linkFile } from "../linker/node.js";
import type { ParseResult, PipelineDeclaration } from "../parser/types.js";
import { isOptionalType } from "../parser/type-expr.js";
import { AdapterRegistry } from "../runtime/adapter.js";
import { FileRunStore, HaloRuntime, SignalError, type RunResult, type RunSnapshot, type RuntimeConfig, type RuntimeEvent } from "../runtime/runtime.js";
import { readSnapshot } from "../runtime/snapshots.js";
import { readSteps, stepsPathFor } from "../runtime/history.js";
import { mailFromRaw } from "../runtime/mail/provider.js";
import { mockEverything, splitMocks } from "../runtime/mocks.js";
import { showHidden } from "../runtime/hidden-chars.js";
import { redirectProblem } from "../runtime/redirect.js";
import { SIGNATURE_HEADER, signBody } from "../runtime/signing.js";
import { SqliteTelemetry } from "../runtime/telemetry.js";
import { walletNames, walletUnsafeTool } from "../runtime/wallet-rules.js";
import { readMcpLock } from "../runtime/mcp-lock.js";
import { mcpDeclarations, pinnedEntry, startupDrift } from "../runtime/mcp-pin.js";
import { answerToEvent, APPROVED, formatValue, isPlainObject } from "../runtime/values.js";
import { checkTimeZone, CronError, nextSlot, parseCron, slotsBetween, type CronSchedule } from "./cron.js";
import { parseDuration } from "../parser/builtins.js";
import { annotationsFromEffects, createMcpServer, describePipelineTool, pipelineEffects, type McpToolAnnotations } from "./mcp-server.js";
import { evolveApi, type EvolveConfig } from "./evolve-api.js";
import { pruneRecordings, Recorder } from "../runtime/replay.js";
import { MirroredBlobStore, openStateStore, StateMirror, StateStoreError } from "./state-mirror.js";
import { incomingText, twilioSignature, twiml } from "../runtime/providers/sms.js";
import { collectMedia, FileBlobStore, isMediaRef, mapMedia, MediaBytes, mediaLabel } from "../runtime/media.js";
import { checkWatchConfig, diff, readSource, reading, watchInterval, watchKey, type Reading, type WatchConfig } from "./watch.js";
import { loadPackageProviders } from "../registry/resolver.js";
import { pausePath } from "../registry/hosted.js";
import { checkPackageHeader, consumerKeys, keyOf, loadServedPackage, PACKAGE_KEYS_ENV, PackageServeError, UsageLog, type ServedPackage, type UsageRow } from "./package.js";
import pkg from "../../package.json" with { type: "json" };
import studioPage from "../../studio/index.html";
import { privateDir, privateFile } from "../runtime/private-files.js";
import { authorizationRequest, checkRedirect, type OAuthConnection } from "../runtime/oauth.js";
import { discoveredConnection, discoverMcp, prepareMcpLogin, probeMcp } from "../runtime/mcp-auth.js";
import { chainProblem, digestOf, hop, parseChain } from "../remote/digest.js";
import { discoveryProblems, exposeRules, mayCall } from "../remote/expose.js";
import { buildManifest, pipelineEntry, publicManifest } from "../remote/manifest.js";
import { remoteRuntimeConfig, remoteValidateOptions } from "../remote/project.js";
import { H, MANIFEST_PATH, type DiscoveryConfig, type ManifestInstance, type ManifestPipeline, type PeerConfig } from "../remote/types.js";
import { loadPeers, peerMay } from "./peers.js";
import { a2aProblems, a2aSettings, createA2AServer, type RunSignal } from "../a2a/server.js";
import { TaskIndex } from "../a2a/tasks.js";
import type { RunView } from "../a2a/map.js";
import { A2A_PATH, A2AError, AGENT_CARD_PATH, type A2AConfig } from "../a2a/types.js";

/** halo.json (all optional). Strings like "Env.NAME" are read from the environment. */
export interface ServeConfig {
  /** .halo files or folders to load. Default: the current folder. */
  files?: string[];
  port?: number;
  /** Interface to listen on. Default 127.0.0.1; anything else requires a token. */
  host?: string;
  /** API token (or set HALO_SERVE_TOKEN). Required for every /api request when set. Its holder is the "operator", an admin. */
  token?: string;
  /**
   * The people who use this server, each with an API token of their own ("Env.ALICE_TOKEN"). A
   * request with `Authorization: Bearer <alice's token>` is alice: the runs she starts are hers,
   * and she sees and acts on (answers, stops, resumes, rewinds, raises the budget of) only those.
   * `admin: true` sees and acts on everyone's. `slack` is their Slack user id ("U0123"): only then
   * do Slack buttons they click act as them. A connection declared `as: "invoker"` uses the token
   * of the person who started the run.
   */
  users?: Record<string, ServeUser>;
  /** Halo to Halo: how this instance describes itself to others, and which pipelines its peers may see and call (proposals/halo-discovery.md). */
  discovery?: DiscoveryConfig;
  /**
   * Instances that may call this one, each with a token of its own ("Env.HR_TOKEN", a plain token, or
   * "sha256:<hex>" to keep only a hash). A peer is limited to what `discovery.expose` names and to a
   * small API (see peers.ts), and can never answer a run's approval. Needs a `token` or `users`.
   */
  peers?: Record<string, PeerConfig>;
  /** Speak A2A (Agent2Agent 1.0): an agent card, and the pipelines as skills at /a2a. Off unless `enabled`. See a2a/types.ts. */
  a2a?: A2AConfig;
  /** Base URL for approval links, e.g. https://halo.example.com, or "Env.X". Default: HALO_PUBLIC_URL, else the server's own address. */
  publicUrl?: string;
  /** IANA time zone for schedules that don't name one, e.g. "Europe/London". Default: the server's. */
  timezone?: string;
  schedules?: ScheduleConfig[];
  /** POST /hooks/<path> starts <pipeline>. With a secret, requests must carry it (or a GitHub signature). */
  /**
   * `twilio`: the Twilio auth token ("Env.TWILIO_AUTH_TOKEN"): the request's signature is checked,
   * and the pipeline gets the message as { from, to, text, media }. `reply: true` answers the
   * sender with the run's output when it is text and ready within 10 seconds.
   * `secretInQuery: true` also accepts the secret as ?secret= (for senders that can't set a header;
   * URLs end up in logs and proxies, so it's off by default and x-halo-secret is required).
   */
  webhooks?: Array<{ path: string; pipeline: string; secret?: string; twilio?: string; reply?: boolean; secretInQuery?: boolean }>;
  /**
   * `slack`: a Slack incoming-webhook URL, to announce paused runs.
   * `webhook`: your app's URL. Halo POSTs there when a run completes, halts, fails or pauses,
   * signed with `secret` (see runtime/signing.ts). `events` narrows which: "completed",
   * "halted", "failed", "paused".
   */
  notify?: { slack?: string; webhook?: string; secret?: string; events?: string[] };
  /**
   * `store`: where a copy of the state folder is kept, for hosts whose disk doesn't outlive a
   * deploy: "s3://bucket/prefix" (S3, R2, GCS, MinIO; credentials from S3_* or AWS_*
   * variables), a folder on a shared mount, or "Env.NAME". Default: HALO_STATE_STORE.
   * `every`: how often databases are copied (default "30s"); other files go as they change.
   */
  state?: { store?: string; every?: string };
  /**
   * Pick up runs that were cut short when the server last stopped or died, at the stage
   * they were on. That stage runs again, so its tools should honour idempotency keys.
   */
  resumeRuns?: boolean;
  /**
   * A mocks file (as `halo run --mocks` reads) for dry runs: a start request with
   * `"dryRun": true` answers every model and tool from it, and nothing is sent anywhere.
   */
  mocks?: string;
  /** Start pipelines when a URL, file, or command's output changes (see watch.ts). */
  watches?: WatchConfig[];
  /**
   * Your Slack app's signing secret. With it, pause notices get Approve/Reject buttons, and
   * clicks on them (and on Slack tool buttons from a run) are received at /slack/actions.
   */
  slack?: { signingSecret?: string };
  /** Folder for runs, telemetry, and paused runs. Default .halo */
  stateDir?: string;
  /** Serve the pipelines as MCP tools at /mcp (behind the API token). Default true. */
  mcp?: boolean;
  /**
   * `serve: true` records every run to <stateDir>/recordings, as `halo run` does, so `halo replay`,
   * `halo compare` and `halo evolve` can use production traffic. Recordings aren't redacted.
   * `keep` is how many to keep (default 50).
   */
  recordings?: { serve?: boolean; keep?: number };
  /** How files reach models that can't take them: `transcribe` ("openai" or "gemini") for audio. */
  media?: { transcribe?: string; transcribeModel?: string };
  /** Model prices in USD per million tokens, by model as written in .halo files (see RuntimeConfig.prices). */
  prices?: RuntimeConfig["prices"];
  /** Defaults for `halo evolve` and Studio's Evolve tab. */
  evolve?: EvolveConfig;
}

/** One entry of halo.json `users`. */
export interface ServeUser {
  /** Their API token, usually "Env.NAME". */
  token: string;
  /** Sees and acts on every run, like the operator. */
  admin?: boolean;
  /** Their Slack user id, so the Slack buttons they click act as them. */
  slack?: string;
}

/** Who a request (or a Slack click) comes from. */
interface Caller {
  /** What runs they start record as meta.owner: "operator" or "user:<name>". */
  owner: string;
  admin: boolean;
  /** The user's name, for a user. */
  user?: string;
  /** The peer's name, for another Halo instance (owner is then "peer:<name>"). */
  peer?: string;
}

const OPERATOR: Caller = { owner: "operator", admin: true };

/** One entry of halo.json `schedules`. */
export interface ScheduleConfig {
  pipeline: string;
  /** 5-field cron: minute hour day-of-month month day-of-week. */
  cron: string;
  args?: Record<string, unknown>;
  /** IANA time zone. Default: `timezone`, else the server's. */
  tz?: string;
  /** While this schedule's last run is still running or paused: "skip" the slot (default) or "allow" another run. */
  overlap?: "skip" | "allow";
  /** How late a missed slot may still run, once, e.g. "1h" (default) or "24h"; "none" never runs late. */
  catchup?: string;
}

/** A schedule as `halo serve` sees it: its config, its next slot, and what happened last. */
export interface ScheduleInfo {
  pipeline: string;
  cron: string;
  /** The zone it runs in (the server's, by name, when the config names none). */
  tz: string;
  next?: string;
  lastSlot?: string;
  lastRunId?: string;
  lastStatus?: string;
  skipped: number;
  missed: number;
}

/** What `halo serve` keeps per schedule in <stateDir>/schedules.json, so restarts neither repeat nor forget. */
interface ScheduleState {
  /** When the schedule was first seen (it never catches up on slots before this). */
  since?: string;
  /** The last slot handled: run, skipped, or missed. */
  lastSlot?: string;
  lastRunId?: string;
  lastStatus?: string;
  lastStartedAt?: string;
  skipped: number;
  missed: number;
}

const MINUTE = 60_000;
/** A slot this late is still on time (a slow timer, a restart within the minute). */
const ON_TIME = 90_000;
/** How far back a restart looks for missed slots to count. */
const MISSED_LOOKBACK = 31 * 24 * 60 * MINUTE;
/** A scheduler lock without a heartbeat for this long is abandoned. */
const LOCK_STALE = 150_000;

export interface ServeOptions extends ServeConfig {
  env?: Record<string, string | undefined>;
  /** Extra runtime options (adapters' fetch, mocks are set per runtime via onRuntime). */
  runtime?: Partial<RuntimeConfig>;
  /** The project folder whose halo.lock lists installed tool packages. Default: the current folder. */
  root?: string;
  /** Called for each loaded runtime, e.g. to install mocks in tests. */
  onRuntime?: (runtime: HaloRuntime, file: string) => void;
  /** Serve Halo Studio at /. Default true. */
  studio?: boolean;
  /** Set to "PORT" when the host was chosen because PORT is set (see listenAddress), to explain a refusal. */
  hostFrom?: string;
  /** The pushed project version being served (`halo serve` with HALO_PROJECT), for /healthz. */
  project?: string;
  /** Every run is a dry run (`halo serve --mocks <file>`): no model is called and no tool runs. */
  dryRun?: boolean;
  /**
   * Start even when a locked MCP server's tools changed since halo.lock pinned them (`--allow-drift`).
   * The changed tools are still refused at run time, unless their declaration says drift: "warn".
   */
  allowDrift?: boolean;
  /** How long to wait before each further try of a run callback. Default 2s, 10s, 60s. */
  callbackRetryMs?: number[];
  /** Start the cron timer. Default true (tests call tick() instead). */
  scheduler?: boolean;
  logger?: Pick<Console, "log" | "warn" | "error">;
  fetch?: typeof fetch;
  /**
   * `halo serve --package [dir]`: serve only this package's hosted pipelines, to consumers with
   * keys, checking the Halo-Package header (see package.ts). `files` and `root` are ignored.
   */
  package?: string;
  /** Consumer keys for --package, by consumer id (merged with HALO_PACKAGE_KEYS and the keys file). */
  packageKeys?: Record<string, string>;
  /** A JSON file of consumer keys for --package. Default <stateDir>/package-keys.json (if it exists). */
  keysFile?: string;
}

interface Entry {
  name: string;
  file: string;
  runtime: HaloRuntime;
  /** The same file with every model and tool mocked, for dry runs (made when first needed). */
  dry?: HaloRuntime;
  decl: PipelineDeclaration;
  ast: ParseResult;
  /** Absolute path of the file. */
  path: string;
}

export interface HaloServer {
  url: string;
  port: number;
  pipelines: string[];
  /**
   * Run the schedules due at `now`, and (once each) a missed slot still within its catch-up window.
   * Returns the ids of the runs started. Only the process holding the state folder's scheduler lock starts any.
   */
  tick(now?: Date): string[];
  /** Every schedule with its zone, next slot, and last outcome. */
  schedules(): ScheduleInfo[];
  /** Check every watch now; resolves with the runs started by changes. */
  checkWatches(): Promise<string[]>;
  /** Start a run as the API would; resolves with its id. */
  start(pipeline: string, args: Record<string, unknown>, source: string, how?: StartOptions): string;
  /** The runs that were cut short last time and picked up when this server started. */
  resumed: string[];
  /** Wait for a started run to finish its current stretch (complete, halt, pause, or fail). */
  settled(runId: string): Promise<RunResult | undefined>;
  /** The signed link answering a paused run's current pause (undefined if it isn't paused). */
  approvalUrl(runId: string): Promise<string | undefined>;
  /** With --package: runs, cost and tokens per consumer key. */
  usage(since?: number): UsageRow[];
  stop(): Promise<void>;
}

export class ServeError extends Error {}

/** How a run is started, beyond its arguments. */
export interface StartOptions {
  /**
   * Starting again with the same key (for the same pipeline) returns the first run instead of
   * starting another. The key also seeds each tool call's own idempotency key.
   */
  idempotencyKey?: string;
  /** Answer every model and tool from mocks. */
  dryRun?: boolean;
  /** Who starts it ("user:alice", "operator"); by default, from the source: the API's is the operator's, a webhook's, schedule's or watch's the service's. */
  owner?: string;
  /** The `instance/Pipeline` hops this run was reached through (a call from another Halo instance), else just this one. */
  callChain?: string[];
  /** What the calling instance allows this run to spend in all (USD). */
  budgetCap?: number;
}

/** What a run callback carries. */
export interface RunCallback {
  /** Unique per event; the same on every retry of its delivery. */
  id: string;
  type: "run.completed" | "run.halted" | "run.failed" | "run.paused";
  at: string;
  runId: string;
  pipeline: string;
  status: "completed" | "halted" | "failed" | "paused";
  output?: unknown;
  error?: string;
  cost?: number;
  durationMs?: number;
  /** For a paused run: what it waits for, and the link that answers it. */
  waitingFor?: string;
  approveUrl?: string;
  idempotencyKey?: string;
  dryRun?: boolean;
}

/** A start with a key keeps its run this long, so a late retry still finds it. */
const IDEMPOTENCY_KEEP = 7 * 24 * 60 * 60_000;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

function collectHaloFiles(targets: string[]): string[] {
  const files: string[] = [];
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) {
      for (const e of readdirSync(p).sort()) if (!e.startsWith(".") && e !== "node_modules") walk(join(p, e));
    } else if (p.endsWith(".halo")) files.push(p);
  };
  for (const t of targets) {
    if (!existsSync(t)) throw new ServeError(`Not found: ${t}`);
    walk(t);
  }
  return files;
}

function safeEqual(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

function pidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return Response.json(body, { status, ...(headers ? { headers } : {}) });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/**
 * An address that may be an `href` on a page this server renders: an http(s) URL, or one of Halo's
 * own relative blob paths. Anything else (`javascript:`, `data:`, `//host`, a name with control
 * characters) is not a link; the caller shows it as text.
 */
export function safeLink(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  if (/^\/(?:api\/blobs\/[0-9a-f]{64}|approve\/[\w-]+\/file\/[0-9a-f]{64}\?sig=[0-9a-f]+)$/.test(url)) return url;
  // Parsed the way a browser will: `java\tscript:` and a leading space are still seen for what they are.
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Headers for a page this server renders for a person who holds a link (approval, connect): it
 * loads nothing but its own pictures, sound and video, can't be put in a frame, and doesn't send its
 * address (which carries the signature) anywhere. `formTo` is an extra place a form may send the
 * browser: Chrome checks `form-action` against redirects too, so the Connect button's sign-in
 * address has to be named for it to work.
 */
export function pageHeaders(formTo?: string): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; form-action 'self'${formTo && /^https?:\/\/[^\s;,']+$/.test(formTo) ? ` ${formTo}` : ""}; frame-ancestors 'none'; base-uri 'none'`,
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
}

/** Headers for Studio's own page: it can't be framed, and says nothing about where it was opened from. Its scripts are left alone. */
const STUDIO_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

/**
 * `text` as HTML, with each of `strings` found in it marked as written by an agent: a model's
 * words can sit in the middle of a question, so a person is shown which ones they are.
 */
export function markAgentText(text: string, strings: string[]): string {
  const found = [...new Set(strings)].filter((s) => s.trim().length >= 3 && text.includes(s)).sort((a, b) => b.length - a.length);
  if (!found.length) return escapeHtml(text);
  const spans: Array<[number, number]> = [];
  for (const s of found) {
    for (let at = text.indexOf(s); at !== -1; at = text.indexOf(s, at + s.length)) {
      if (!spans.some(([a, b]) => at < b && at + s.length > a)) spans.push([at, at + s.length]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  let out = "";
  let from = 0;
  for (const [a, b] of spans) {
    out += `${escapeHtml(text.slice(from, a))}<mark>${escapeHtml(text.slice(a, b))}</mark><small class="agent">written by the agent</small>`;
    from = b;
  }
  return out + escapeHtml(text.slice(from));
}

/** Arguments for a pipeline from a JSON body: matching fields by name, else the whole body as the only parameter. */
/** A webhook body as a pipeline's arguments: its matching fields, or the whole body for a one-parameter pipeline. */
export function argsFromBody(decl: PipelineDeclaration, body: unknown): Record<string, unknown> {
  const params = decl.params.map((p) => p.name);
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const obj = body as Record<string, unknown>;
    const args = Object.fromEntries(params.filter((p) => Object.hasOwn(obj, p)).map((p) => [p, obj[p]]));
    if (Object.keys(args).length || params.length !== 1) return args;
  }
  return params.length === 1 && body !== undefined ? { [params[0]!]: body } : {};
}

export async function startServer(options: ServeOptions = {}): Promise<HaloServer> {
  const env = options.env ?? Bun.env;
  const logger = options.logger ?? console;
  const fromEnv = (v: string | undefined) => (v && /^Env\.\w+$/.test(v) ? env[v.slice(4)] : v);
  // The public address differs per deployment: it can name a variable, or come from HALO_PUBLIC_URL.
  const publicUrl = fromEnv(options.publicUrl) || env.HALO_PUBLIC_URL || platformPublicUrl(env);
  if (publicUrl && !/^https?:\/\/[^/]/.test(publicUrl)) throw new ServeError(`publicUrl "${publicUrl}" must be an http(s) URL`);
  options = { ...options, publicUrl };
  const host = options.host ?? "127.0.0.1";
  const token = fromEnv(options.token) ?? env.HALO_SERVE_TOKEN;
  // A token that names an unset variable must not silently turn into "no token".
  if (options.token !== undefined && !token) throw new ServeError(`The API token "${options.token}" is empty or not set`);
  // People, each with a token of their own. A token that names an unset variable is refused like the operator's.
  const users = new Map<string, { token: string; admin: boolean; slack?: string }>();
  for (const [name, u] of Object.entries(options.users ?? {})) {
    if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(name) || ["local", "operator", "service"].includes(name)) throw new ServeError(`users: "${name}" can't be a user's name (letters, digits, _ . -; not local, operator or service)`);
    const raw = u && typeof u === "object" ? u.token : undefined;
    const t = typeof raw === "string" ? fromEnv(raw) : undefined;
    if (!t) throw new ServeError(`users.${name}.token ${raw === undefined ? "is missing" : `"${raw}" is empty or not set`}`);
    if ((token && safeEqual(t, token)) || [...users.values()].some((o) => safeEqual(o.token, t))) throw new ServeError(`users.${name}.token is the same as another token: each person needs their own`);
    if (u.slack !== undefined && (typeof u.slack !== "string" || !/^[UW][A-Z0-9]+$/.test(u.slack))) throw new ServeError(`users.${name}.slack "${u.slack}" should be a Slack user id, like U0123ABCD`);
    users.set(name, { token: t, admin: u.admin === true, ...(u.slack ? { slack: u.slack } : {}) });
  }
  // Other Halo instances that call this one, each with a token of its own (see peers.ts).
  const loadedPeers = loadPeers(options.peers, fromEnv, [...(token ? [token] : []), ...[...users.values()].map((u) => u.token)]);
  const peerProblems = [...loadedPeers.problems];
  // Without a token every caller is the operator, so a peer's token would mean nothing.
  if (Object.keys(options.peers ?? {}).length && !token && !users.size) peerProblems.push("peers need a token or users: without one every caller is the operator (set HALO_SERVE_TOKEN)");
  if (peerProblems.length) throw new ServeError(`Problems with peers:\n  ${peerProblems.join("\n  ")}`);
  const peers = loadedPeers.table;
  // --package: only the package's hosted pipelines, behind consumer keys.
  let served: ServedPackage | undefined;
  try {
    served = options.package !== undefined ? loadServedPackage(options.package) : undefined;
  } catch (err) {
    if (err instanceof PackageServeError) throw new ServeError(err.message);
    throw err;
  }
  if (!LOOPBACK.has(host) && !token && !users.size && !served) {
    const why = options.hostFrom === "PORT" ? " (PORT is set, so Halo listens on every interface; set HALO_HOST=127.0.0.1 to keep it local)" : "";
    throw new ServeError(`Refusing to listen on ${host} without a token: set HALO_SERVE_TOKEN (runs spend money and their data includes prompts)${why}`);
  }

  const startedAt = new Date().toISOString();
  /** What was deployed, when the host says: an image tag or digest, a commit. */
  const build = env.HALO_BUILD?.trim() || undefined;
  const stateDir = resolve(options.stateDir ?? ".halo");
  // Paused runs, recordings, telemetry and the link-signing secret: this user's alone.
  privateDir(stateDir);
  // A host without a lasting disk gets its state back from the store, before anything reads the folder.
  const storeAt = fromEnv(options.state?.store) ?? env.HALO_STATE_STORE;
  if (options.state?.store !== undefined && !storeAt) throw new ServeError(`state.store "${options.state.store}" is empty or not set`);
  let mirror: StateMirror | undefined;
  if (storeAt) {
    const everyMs = options.state?.every === undefined ? 30_000 : parseDuration(options.state.every);
    if (!(everyMs >= 1000)) throw new ServeError(`state.every must be a duration of at least 1s, like 30s or 2m (got "${options.state?.every}")`);
    try {
      mirror = new StateMirror(stateDir, openStateStore(storeAt, env), { everyMs, logger });
      const restored = await mirror.restore();
      logger.log(`[halo] State is kept in ${mirror.store.label}${restored ? ` (${restored} file(s) restored)` : ""}`);
    } catch (err) {
      if (err instanceof StateStoreError) throw new ServeError(err.message);
      throw err;
    }
  }
  const runStore = new FileRunStore(join(stateDir, "runs"));
  // Images and documents runs are given or make, by hash. With a store, each is copied up when made.
  const blobs = mirror ? new MirroredBlobStore(stateDir, mirror.store) : new FileBlobStore(join(stateDir, "blobs"));
  /** Runs in progress, as they were after their last finished stage. */
  const progressStore = options.resumeRuns ? new FileRunStore(join(stateDir, "running")) : undefined;
  // With a store, everything a run keeps lives in the state folder, so it is all copied.
  const kept = mirror ? { threadPath: join(stateDir, "threads.sqlite"), vectorPath: join(stateDir, "vectors.sqlite"), checkpointDir: join(stateDir, "checkpoints") } : {};
  const telemetry = new SqliteTelemetry(join(stateDir, "telemetry.db"));
  let keys: ReturnType<typeof consumerKeys> | undefined;
  let usage: UsageLog | undefined;
  if (served) {
    try {
      keys = consumerKeys({ keys: options.packageKeys, keysFile: options.keysFile, stateDir, env });
    } catch (err) {
      if (err instanceof PackageServeError) throw new ServeError(err.message);
      throw err;
    }
    if (!keys.count()) {
      throw new ServeError(`${served.manifest.name}: no consumer keys. Issue one per consumer in ${PACKAGE_KEYS_ENV}="acme=<key>,..." or ${join(stateDir, "package-keys.json")} ({ "acme": "<key>" })`);
    }
    usage = new UsageLog(join(stateDir, "telemetry.db"));
  }

  // Approval links are signed with the token, or with a secret kept in the state folder.
  const secretFile = join(stateDir, "serve-secret");
  let signingKey = token;
  if (!signingKey) {
    if (!existsSync(secretFile)) writeFileSync(secretFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    privateFile(secretFile);
    signingKey = (await Bun.file(secretFile).text()).trim();
  }
  // A link answers one particular pause of one run, so it can't be replayed on a later pause.
  const sign = (runId: string, pauseId: string) => createHmac("sha256", signingKey!).update(`approve:${runId}:${pauseId}`).digest("hex").slice(0, 32);

  // ── Dry runs ──
  let fileMocks: ReturnType<typeof splitMocks> | undefined;
  if (options.mocks) {
    const mocksFile = resolve(options.root ?? ".", options.mocks);
    if (!existsSync(mocksFile)) throw new ServeError(`Mocks file not found: ${options.mocks}`);
    try {
      fileMocks = splitMocks(JSON.parse(readFileSync(mocksFile, "utf8")), options.mocks);
    } catch (err) {
      throw new ServeError(err instanceof SyntaxError ? `Mocks file ${options.mocks} is not valid JSON: ${err.message}` : err instanceof Error ? err.message : String(err));
    }
  }
  const mockForDryRun = (rt: HaloRuntime, ast: ParseResult) => {
    mockEverything(rt, ast, fileMocks?.live);
    if (fileMocks) rt.mockAll(fileMocks.mocks);
  };

  // ── Load pipelines ──
  const registry = new AdapterRegistry();
  if (served) options = { ...options, root: served.dir, files: [...new Set(Object.values(served.sources))], studio: false, schedules: [], webhooks: [], watches: [] };
  const installed = await loadPackageProviders(options.root ?? process.cwd()).catch((err: unknown) => {
    throw new ServeError(err instanceof Error ? err.message : String(err));
  });
  const entries = new Map<string, Entry>();
  const runtimes: HaloRuntime[] = [];
  // Recording: runs share a runtime, so each run's calls find their recorder through the async context.
  const recordingsDir = options.recordings?.serve ? join(stateDir, "recordings") : undefined;
  const recording = new AsyncLocalStorage<Recorder>();
  const recorder = recordingsDir ? { recorder: (c: Parameters<Recorder["record"]>[0]) => recording.getStore()?.record(c) } : {};
  // A2A streams follow a run through its events: who is listening, the stage each run is on, and when each last did anything.
  const a2aOn = options.a2a?.enabled === true && !served;
  const runWatchers = new Map<string, Set<(signal: RunSignal) => void>>();
  const currentStage = new Map<string, Extract<RunSignal, { kind: "stage" }>>();
  const touched = new Map<string, number>();
  const watchEvent = (e: RuntimeEvent) => {
    if (!("runId" in e) || !e.runId) return;
    touched.delete(e.runId);
    touched.set(e.runId, Date.now());
    if (touched.size > 2000) touched.delete(touched.keys().next().value!);
    const stage = e.type === "stage" && e.status === "start" ? ({ kind: "stage", pipeline: e.pipeline, index: e.index, label: e.label } as const) : undefined;
    const over = (e.type === "run" && e.status !== "start") || e.type === "paused";
    if (stage) currentStage.set(e.runId, stage);
    if (over) currentStage.delete(e.runId);
    const signal: RunSignal | undefined = stage ?? (over ? { kind: "end" } : undefined);
    if (signal) for (const listener of runWatchers.get(e.runId) ?? []) listener(signal);
  };
  const onEvent = (e: RuntimeEvent) => {
    telemetry.handler(e);
    options.runtime?.onEvent?.(e);
    if (a2aOn) watchEvent(e);
    if (e.type === "paused") void announcePause(e.runId);
    // A stage ended, or a run started, paused or ended: what is on disk changed.
    if (e.type === "run" || e.type === "paused" || (e.type === "stage" && e.status === "end")) mirror?.touch();
  };
  // `Halo(...)` tools in served pipelines: halo.json's remotes and halo.lock's pins, and this instance's own name for call chains.
  const instanceName = options.discovery?.instance?.name ?? "halo";
  const remoteConfig = { ...remoteRuntimeConfig(resolve(options.root ?? process.cwd()), env), ...(options.discovery?.instance?.name ? { instance: options.discovery.instance.name } : {}) };
  const files = collectHaloFiles(options.files?.length ? options.files : ["."]);
  /** The programs this process loads, by file: a wallet in one is only as safe as every other one here. */
  const loaded: Array<{ rel: string; ast: ParseResult }> = [];
  if (!files.length) throw new ServeError(`No .halo files found in ${(options.files ?? ["."]).join(", ")}`);
  /** Pipelines marked @private, by name, with the file they're in: for messages that name one. */
  const privateNames = new Map<string, string>();
  for (const file of files) {
    const rel = relative(process.cwd(), file) || file;
    // Each file is linked with everything it `use`s, so its pipelines can call pipelines in other files.
    const linked = linkFile(file, served ? { root: served.dir, projectModels: served.manifest.models } : options.root ? { root: options.root } : {});
    const ast = linked.program;
    if (ast.errors.length) throw new ServeError(`${rel} has syntax errors:\n  ${ast.errors.join("\n  ")}`);
    // Pipelines this server's schedules, webhooks and watches start run as the service: an invoker connection there is a warning.
    const serviceStarted = [...new Set([...(options.schedules ?? []), ...(options.webhooks ?? []), ...(options.watches ?? [])].map((x) => x.pipeline))];
    const diags = checkLinked(linked, { canHandleModel: (id) => !!registry.findAdapter(id), toolProviders: installed.map((p) => p.name), serviceStarted, remotes: remoteValidateOptions(resolve(options.root ?? process.cwd())) });
    const errors = diags.filter((d) => d.severity === "error");
    const where = (d: { file: string; line?: number }) => `${d.file === resolve(file) ? "" : `${relative(process.cwd(), d.file)}:`}${d.line ?? "?"}`;
    for (const d of diags) if (d.severity === "warning" && (d.message.includes('as: "invoker"') || /isn't pinned/.test(d.message))) logger.warn(`[halo] ${rel}:${where(d)}: ${d.message}`);
    if (errors.length) throw new ServeError(`${rel} has errors:\n  ${errors.map((d) => `${where(d)}: ${d.message}`).join("\n  ")}`);
    // A package serves only its hosted exports, and only ones that can't pause.
    const hostedHere = served ? served.manifest.hosted!.exports.filter((n) => served.sources[n] === file) : undefined;
    for (const name of hostedHere ?? []) {
      const pause = pausePath(ast, name);
      if (pause) throw new ServeError(`${served!.manifest.name}: hosted pipeline ${name} can pause (${pause}). Hosted pipelines can't pause yet`);
    }
    // @private pipelines are only for the file's other pipelines: no API route, MCP tool, Studio form or trigger.
    for (const p of entryPipelines(ast, { includePrivate: true })) if (isPrivate(p)) privateNames.set(p.name, rel);
    for (const name of hostedHere ?? []) if (privateNames.get(name) === rel) throw new ServeError(`${served!.manifest.name}: hosted pipeline ${name} is @private; a hosted export has to be callable from outside`);
    const own = entryPipelines(ast).filter((p) => !hostedHere || hostedHere.includes(p.name));
    if (!own.length) continue;
    const runtime = new HaloRuntime({ logger, projectRoot: resolve(options.root ?? process.cwd()), ...kept, blobs, media: options.media, prices: options.prices, walletLog: join(stateDir, "wallet.log"), ...remoteConfig, ...options.runtime, ...recorder, env, runStore, progressStore, onEvent, serving: true }).load(ast);
    for (const p of installed) runtime.registerToolProvider(p.name, p.provider, p.info);
    options.onRuntime?.(runtime, rel);
    runtimes.push(runtime);
    loaded.push({ rel, ast });
    if (options.dryRun) mockForDryRun(runtime, ast);
    for (const decl of own) {
      const prev = entries.get(decl.name);
      if (prev) throw new ServeError(`Pipeline "${decl.name}" is declared in both ${prev.file} and ${rel}`);
      entries.set(decl.name, { name: decl.name, file: rel, runtime, decl, ast, path: resolve(file) });
    }
  }

  // Each program is checked on its own (a wallet can't share one with Bash, Code...), but every file
  // served here runs in this one process: a tool in another file that runs commands as you could read
  // the wallet's source (the Keychain, 1Password, the environment) just as well.
  for (const w of loaded) {
    const browser = w.ast.tools.find((t) => walletNames(t));
    if (!browser) continue;
    for (const o of loaded) {
      if (o === w) continue;
      const unsafe = o.ast.tools.find((t) => walletUnsafeTool(t));
      if (!unsafe) continue;
      throw new ServeError(
        `${w.rel} has a wallet (${browser.name} has wallet:), and ${o.rel} has tool "${unsafe.name}", which ${walletUnsafeTool(unsafe)}. ` +
          `Every file served here runs in one process, so they can't be served together: serve them from separate processes (a separate halo serve for each, with its own stateDir)`,
      );
    }
  }

  // MCP servers whose tools changed since halo.lock pinned them: found at deploy time, not in the middle of a run.
  const pinned = readMcpLock(resolve(options.root ?? process.cwd()));
  if (Object.keys(pinned).length && !options.dryRun) {
    const programs = loaded.map((l, i) => ({ ast: l.ast, rt: runtimes[i]! }));
    const { drifted, unreadable } = await startupDrift(mcpDeclarations(programs, resolve(options.root ?? process.cwd())), pinned);
    for (const u of unreadable) logger.warn(`[halo] couldn't compare ${u} with halo.lock; its calls are still checked`);
    if (drifted.length && !options.allowDrift) {
      await Promise.all(runtimes.map((r) => r.close()));
      throw new ServeError(`These MCP servers' tools changed since halo.lock pinned them:\n  ${drifted.join("\n  ")}\nRun halo mcp diff to read them and halo mcp lock to accept them, or start with --allow-drift (the changed tools are still refused)`);
    }
    for (const d of drifted) logger.warn(`[halo] drifted (refused until locked): ${d}`);
  }
  // What peers may see and call: only what `discovery.expose` names. The operator and users aren't limited by it.
  const discoveryIssues = discoveryProblems(options.discovery, [...entries.keys()], peers.names);
  if (discoveryIssues.length) throw new ServeError(`Problems with discovery:\n  ${discoveryIssues.join("\n  ")}`);
  const exposed = exposeRules(options.discovery?.expose);
  if (peers.names.length && (exposed === undefined || (exposed !== "all" && !exposed.size))) logger.warn(`[halo] peers are configured, but discovery.expose exposes no pipeline, so they can call nothing`);
  /** Whether `caller` may see and call a pipeline (one this server serves): everyone but a peer, who needs it exposed to them. */
  const visibleTo = (caller: Caller, name: string) => entries.has(name) && (!caller.peer || mayCall(exposed, name, caller.peer));
  const a2aIssues = a2aProblems(options.a2a, [...entries.keys()]);
  if (a2aIssues.length) throw new ServeError(`Problems with a2a:\n  ${a2aIssues.join("\n  ")}`);
  if (options.a2a?.enabled === true && served) logger.warn(`[halo] a2a is ignored when serving a package (--package): a package's server answers only its hosted pipelines`);
  if (a2aOn && options.a2a?.answerGates) logger.warn(`[halo] a2a.answerGates is on: an agent calling over A2A that owns a run can answer its |! yield and approval pauses (a peer never can)`);

  const entry = (name: string) => {
    const e = entries.get(name);
    if (!e && privateNames.has(name)) throw new ServeError(`Pipeline "${name}" in ${privateNames.get(name)} is @private: only that file's other pipelines can call it, so it can't be started by the API, a schedule, a webhook or a watch`);
    if (!e) throw new ServeError(`Unknown pipeline "${name}" (have: ${[...entries.keys()].join(", ")})`);
    return e;
  };

  /** The runtime a run of this entry uses: the real one, or (for a dry run) one where nothing is real. */
  const dryRuntimes = new Map<string, HaloRuntime>();
  const runtimeFor = (e: Entry, dry: boolean | undefined): HaloRuntime => {
    if (!dry || options.dryRun) return e.runtime;
    let rt = dryRuntimes.get(e.path);
    if (!rt) {
      // Thread state stays in memory, so a rehearsal never changes a real thread.
      rt = new HaloRuntime({ logger, projectRoot: resolve(options.root ?? process.cwd()), ...kept, blobs, media: options.media, prices: options.prices, walletLog: join(stateDir, "wallet.log"), ...remoteConfig, ...options.runtime, env, runStore, progressStore, onEvent, threadPath: ":memory:", serving: true }).load(e.ast);
      for (const p of installed) rt.registerToolProvider(p.name, p.provider, p.info);
      mockForDryRun(rt, e.ast);
      dryRuntimes.set(e.path, rt);
      runtimes.push(rt);
    }
    return rt;
  };

  // ── Triggers from config ──
  const schedules: Array<{ key: string; label: string; pipeline: string; cron: CronSchedule; tz?: string; args: Record<string, unknown>; overlap: "skip" | "allow"; catchupMs: number }> = [];
  for (const s of options.schedules ?? []) {
    entry(s.pipeline);
    const tz = s.tz ?? options.timezone;
    const where = `Schedule "${s.cron}" for ${s.pipeline}`;
    let cron: CronSchedule;
    try {
      cron = parseCron(s.cron);
      if (tz) checkTimeZone(tz);
    } catch (err) {
      throw new ServeError(`${where}: ${err instanceof CronError ? err.message : err}`);
    }
    if (s.overlap !== undefined && s.overlap !== "skip" && s.overlap !== "allow") throw new ServeError(`${where}: overlap must be "skip" or "allow" (got "${s.overlap}")`);
    const catchupMs = s.catchup === "none" ? 0 : parseDuration(s.catchup ?? "1h");
    if (!(catchupMs >= 0)) throw new ServeError(`${where}: catchup must be "none" or a duration like 30m or 24h (got "${s.catchup}")`);
    const key = `${s.pipeline} ${cron.source.trim().split(/\s+/).join(" ")}${tz ? ` ${tz}` : ""}`;
    if (schedules.some((x) => x.key === key)) throw new ServeError(`${where} is listed twice`);
    schedules.push({ key, label: `"${cron.source}"${tz ? ` (${tz})` : ""}`, pipeline: s.pipeline, cron, tz, args: s.args ?? {}, overlap: s.overlap ?? "skip", catchupMs });
  }
  const scheduleFile = join(stateDir, "schedules.json");
  let scheduleState: Record<string, ScheduleState> = {};
  try {
    if (existsSync(scheduleFile)) scheduleState = JSON.parse(readFileSync(scheduleFile, "utf8"));
  } catch (err) {
    logger.warn(`[halo] ${scheduleFile} could not be read, so schedules start fresh: ${err instanceof Error ? err.message : err}`);
  }
  const saveSchedules = () => {
    try {
      writeFileSync(`${scheduleFile}.tmp`, JSON.stringify(scheduleState, null, 2));
      renameSync(`${scheduleFile}.tmp`, scheduleFile);
      mirror?.touch();
    } catch (err) {
      logger.error(`[halo] could not save ${scheduleFile}: ${err instanceof Error ? err.message : err}`);
    }
  };
  const stateOf = (key: string) => (scheduleState[key] ??= { skipped: 0, missed: 0 });
  /** Which schedule started each run, so its outcome is recorded when the run ends (again, after a resume). */
  const scheduledRuns = new Map<string, string>();
  const webhooks = new Map<string, { pipeline: string; secret?: string; twilio?: string; reply?: boolean; secretInQuery?: boolean }>();
  for (const w of options.webhooks ?? []) {
    entry(w.pipeline);
    const path = w.path.replace(/^\/+|\/+$/g, "");
    if (!/^[\w./-]+$/.test(path)) throw new ServeError(`Webhook path "${w.path}" may only use letters, digits, _ . / -`);
    const secret = fromEnv(w.secret);
    // A secret that names an unset variable must not silently turn into "no secret".
    if (w.secret !== undefined && !secret) throw new ServeError(`Webhook /hooks/${path} has secret "${w.secret}", but it is empty or not set`);
    const twilio = fromEnv(w.twilio);
    if (w.twilio !== undefined && !twilio) throw new ServeError(`Webhook /hooks/${path} has twilio "${w.twilio}", but it is empty or not set`);
    if (secret === undefined && twilio === undefined) logger.warn(`[halo] Webhook /hooks/${path} has no secret: anyone who can reach this server can start ${w.pipeline}`);
    webhooks.set(path, { pipeline: w.pipeline, secret, twilio, reply: w.reply === true, secretInQuery: w.secretInQuery === true });
  }
  const slackUrl = fromEnv(options.notify?.slack);
  const callbackUrl = fromEnv(options.notify?.webhook);
  const callbackSecret = fromEnv(options.notify?.secret);
  if (options.notify?.webhook !== undefined) {
    if (!callbackUrl || !/^https?:\/\/[^/]/.test(callbackUrl)) throw new ServeError(`notify.webhook "${options.notify.webhook}" must be an http(s) URL (it is empty or not set)`);
    // An unsigned callback could be sent by anyone who knows the URL, so there is no unsigned mode.
    if (!callbackSecret) throw new ServeError(`notify.webhook needs notify.secret (e.g. "Env.HALO_CALLBACK_SECRET"): your app uses it to check that a callback came from this server`);
  }
  const CALLBACK_EVENTS = ["completed", "halted", "failed", "paused"];
  const unknownEvents = (options.notify?.events ?? []).filter((e) => !CALLBACK_EVENTS.includes(e));
  if (unknownEvents.length) throw new ServeError(`notify.events: ${unknownEvents.join(", ")} is not one of ${CALLBACK_EVENTS.join(", ")}`);
  const callbackEvents = new Set(options.notify?.events ?? CALLBACK_EVENTS);
  const slackSecret = fromEnv(options.slack?.signingSecret);
  if (options.slack?.signingSecret !== undefined && !slackSecret) throw new ServeError(`slack.signingSecret "${options.slack.signingSecret}" is empty or not set`);

  const watches = (options.watches ?? []).map((w) => {
    entry(w.pipeline);
    try {
      checkWatchConfig(w);
    } catch (err) {
      throw new ServeError(err instanceof Error ? err.message : String(err));
    }
    return { config: w, key: watchKey(w), every: watchInterval(w), busy: false };
  });
  const watchFile = join(stateDir, "watches.json");
  const readings: Record<string, Reading> = existsSync(watchFile) ? JSON.parse(await Bun.file(watchFile).text()) : {};

  // ── Runs ──
  const inflight = new Map<string, Promise<RunResult | undefined>>();
  // Recent outcomes, so a caller asking after a fast run finished still gets its result.
  const recent = new Map<string, RunResult | undefined>();
  /** Why recent runs failed, for callers waiting on them. */
  const failures = new Map<string, string>();
  const remember = (runId: string, r: RunResult | undefined) => {
    recent.delete(runId);
    recent.set(runId, r);
    if (recent.size > 500) recent.delete(recent.keys().next().value!);
  };
  const track = (runId: string, label: string, work: Promise<RunResult>) => {
    const p = work.then(
      (r) => {
        logger.log(`[halo] ${label} ${r.status} (run ${runId.slice(0, 8)})`);
        remember(runId, r);
        scheduledRunEnded(runId, r.status);
        const meta = r.context.meta;
        void (async () =>
          callback({
            type: `run.${r.status}`,
            runId,
            pipeline: label,
            status: r.status,
            output: r.output,
            cost: meta.cost,
            durationMs: meta.durationMs,
            ...(r.status === "paused" ? { waitingFor: meta.paused?.waitingFor, approveUrl: await approvalUrl(runId) } : {}),
            idempotencyKey: meta.idempotencyKey,
            dryRun: meta.dryRun,
          }))();
        return r;
      },
      (err: unknown) => {
        const error = err instanceof Error ? err.message : String(err);
        logger.error(`[halo] ${label} failed (run ${runId.slice(0, 8)}): ${error}`);
        failures.set(runId, error);
        if (failures.size > 500) failures.delete(failures.keys().next().value!);
        remember(runId, undefined);
        scheduledRunEnded(runId, "error");
        callback({ type: "run.failed", runId, pipeline: label, status: "failed", error, ...started.get(runId) });
        return undefined;
      },
    );
    inflight.set(runId, p);
    void p.finally(() => {
      if (inflight.get(runId) === p) inflight.delete(runId);
    });
    return p;
  };

  // ── Run callbacks ──
  /** How each run this process started was started, for the callback of one that fails. */
  const started = new Map<string, { idempotencyKey?: string; dryRun?: boolean }>();
  const deliveries = new Set<Promise<void>>();
  let stopping = false;
  const callbackDelays = options.callbackRetryMs ?? [2_000, 10_000, 60_000];
  function callback(event: Omit<RunCallback, "id" | "at">) {
    if (!callbackUrl || !callbackSecret || !callbackEvents.has(event.status)) return;
    const full: RunCallback = { id: crypto.randomUUID(), at: new Date().toISOString(), ...event };
    const body = JSON.stringify(full);
    const deliver = async () => {
      for (let attempt = 0; ; attempt++) {
        let problem: string;
        try {
          const res = await (options.fetch ?? fetch)(callbackUrl, {
            method: "POST",
            // Signed afresh each try, so a late retry isn't refused as stale.
            headers: { "Content-Type": "application/json", "User-Agent": `halo/${pkg.version}`, "Halo-Event": full.type, "Halo-Delivery": full.id, [SIGNATURE_HEADER]: signBody(callbackSecret, body) },
            body,
            signal: AbortSignal.timeout(15_000),
            redirect: "manual",
          });
          if (res.ok) return;
          problem = redirectProblem(res, callbackUrl) ?? `answered ${res.status}`;
          // The app said no (not "try later"): sending it again won't change that.
          if (res.status < 500 && res.status !== 408 && res.status !== 429) attempt = callbackDelays.length;
        } catch (err) {
          problem = err instanceof Error ? err.message : String(err);
        }
        const wait = callbackDelays[attempt];
        if (wait === undefined || stopping) {
          logger.warn(`[halo] Callback ${full.type} for run ${full.runId.slice(0, 8)} was not delivered: ${callbackUrl} ${problem}`);
          return;
        }
        await new Promise((r) => setTimeout(r, wait));
      }
    };
    const p = deliver();
    deliveries.add(p);
    void p.finally(() => deliveries.delete(p));
  }

  // ── Starting a run once ──
  const idempotencyFile = join(stateDir, "idempotency.json");
  let idempotent: Record<string, { runId: string; at: number }> = {};
  try {
    if (existsSync(idempotencyFile)) idempotent = JSON.parse(readFileSync(idempotencyFile, "utf8"));
  } catch (err) {
    logger.warn(`[halo] ${idempotencyFile} could not be read, so earlier idempotency keys are forgotten: ${err instanceof Error ? err.message : err}`);
  }
  const saveIdempotent = () => {
    const cutoff = Date.now() - IDEMPOTENCY_KEEP;
    for (const [k, v] of Object.entries(idempotent)) if (v.at < cutoff) delete idempotent[k];
    try {
      writeFileSync(`${idempotencyFile}.tmp`, JSON.stringify(idempotent));
      renameSync(`${idempotencyFile}.tmp`, idempotencyFile);
      mirror?.touch();
    } catch (err) {
      logger.error(`[halo] could not save ${idempotencyFile}: ${err instanceof Error ? err.message : err}`);
    }
  };

  /** Start a run, or find the run an earlier start with the same idempotency key began. */
  const startOnce = (pipeline: string, args: Record<string, unknown>, source: string, how: StartOptions = {}): { runId: string; duplicate: boolean } => {
    const e = entry(pipeline);
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new ServeError(`${pipeline} needs its arguments as a JSON object`);
    const missing = e.decl.params.filter((p) => !Object.hasOwn(args, p.name) && !isOptionalType(p.type)).map((p) => p.name);
    if (missing.length) throw new ServeError(`${pipeline} needs ${missing.join(", ")}`);
    const dryRun = how.dryRun || options.dryRun || undefined;
    const key = how.idempotencyKey?.trim() || undefined;
    if (key !== undefined && key.length > 255) throw new ServeError("An idempotency key is at most 255 characters");
    // Who owns the run: the person who started it (a user, or the operator: the serve token's holder,
    // through the API, Studio or MCP); the service, for a webhook, a text, a schedule or a watch; a
    // package's consumer. Only the owner (or an admin) sees it and acts on it, and an invoker
    // connection uses the owner's tokens.
    const owner = how.owner ?? (/^consumer\b/.test(source) ? `consumer:${source.replace(/^consumer\s*/, "")}` : /^(API|MCP)\b/.test(source) ? "operator" : "service");
    // A rehearsal and the real thing are different runs, even with one key; and one user's or peer's key never finds another's run.
    const slot = key === undefined ? undefined : `${dryRun ? "dry:" : ""}${/^(user|peer):/.test(owner) ? `${owner}\n` : ""}${pipeline}\n${key}`;
    const earlier = slot === undefined ? undefined : idempotent[slot];
    if (earlier && Date.now() - earlier.at < IDEMPOTENCY_KEEP) {
      logger.log(`[halo] ${pipeline} asked for again by ${source} with the same idempotency key (run ${earlier.runId.slice(0, 8)})`);
      return { runId: earlier.runId, duplicate: true };
    }
    const runId = crypto.randomUUID();
    if (slot !== undefined) {
      idempotent[slot] = { runId, at: Date.now() };
      saveIdempotent();
    }
    started.set(runId, { idempotencyKey: key, dryRun });
    if (started.size > 2000) started.delete(started.keys().next().value!);
    logger.log(`[halo] ${pipeline} started by ${source}${dryRun ? " as a dry run" : ""} (run ${runId.slice(0, 8)})`);
    const rt = runtimeFor(e, dryRun);
    // An Image or Document argument may be a data: URI or an https URL; never a path on this machine.
    const work = () => rt.run(pipeline, args, { runId, idempotencyKey: key, dryRun, media: "urls", owner, callChain: how.callChain ?? [hop(instanceName, pipeline)], budgetCap: how.budgetCap });
    // A dry run's answers are made up, so it isn't kept as something to replay or learn from.
    track(runId, pipeline, dryRun ? work() : recorded(runId, pipeline, args, work));
    return { runId, duplicate: false };
  };
  const start = (pipeline: string, args: Record<string, unknown>, source: string, how?: StartOptions) => startOnce(pipeline, args, source, how).runId;

  /** Writes how a recorded run ended (each time it ends: a run that pauses ends, then ends again after resuming). */
  function ended(rec: Recorder, work: Promise<RunResult>): Promise<RunResult> {
    return work.then(
      (r) => (rec.finish({ status: r.status, output: r.output }), r),
      (err: unknown) => {
        rec.finish({ status: "error", error: err instanceof Error ? err.message : String(err) });
        throw err;
      },
    );
  }

  /** Runs `work` with a recorder for `runId` (when serve records). */
  function recorded(runId: string, pipeline: string, args: Record<string, unknown>, work: () => Promise<RunResult>): Promise<RunResult> {
    if (!recordingsDir) return work();
    pruneRecordings(recordingsDir, options.recordings?.keep ?? 50);
    const rec = new Recorder(recordingsDir, runId);
    rec.start(pipeline, args);
    return ended(rec, recording.run(rec, work));
  }

  const settled = (runId: string) => inflight.get(runId) ?? Promise.resolve(recent.get(runId));

  // ── Stopping, resuming and rewinding runs, and raising their budgets ──
  const checkpointDir = options.runtime?.checkpointDir ?? kept.checkpointDir ?? ".halo/checkpoints";
  /** The @checkpoint file of a run, if it has one. */
  const checkpointOf = (runId: string): string | undefined => {
    if (!/^[\w-]+$/.test(runId) || !existsSync(checkpointDir)) return undefined;
    const file = readdirSync(checkpointDir).find((f) => f.endsWith(`-${runId}.json`));
    return file ? join(checkpointDir, file) : undefined;
  };
  /** The runtime running a run right now, if one of this server's is. */
  const runningIn = (runId: string) => runtimes.find((rt) => rt.isRunning(runId));
  /** How a run ended, from its telemetry: the last end or error row. */
  const endOf = (runId: string): { status: string; stopped?: boolean; output?: unknown; error?: string; cost?: number; durationMs?: number; waitingFor?: string } | undefined => {
    const end = telemetry.run(runId).findLast((r) => r.type === "stream_end" || r.type === "error");
    if (!end) return undefined;
    let payload: Record<string, unknown> = {};
    try {
      payload = typeof end.payload === "string" ? (JSON.parse(end.payload) as Record<string, unknown>) : {};
    } catch {}
    const cost = typeof payload.cost === "number" ? { cost: payload.cost } : {};
    const durationMs = typeof end.duration_ms === "number" ? { durationMs: end.duration_ms } : {};
    if (end.type === "error") return { status: "error", ...(payload.stopped ? { stopped: true } : {}), ...(typeof payload.error === "string" ? { error: payload.error } : {}), ...cost, ...durationMs };
    return { status: String(payload.status ?? "completed"), ...(payload.output !== undefined ? { output: payload.output } : {}), ...(typeof payload.waitingFor === "string" ? { waitingFor: payload.waitingFor } : {}), ...cost, ...durationMs };
  };
  /** What Studio needs to offer stop, resume, rewind and a budget extension for a run. */
  const controlsFor = async (runId: string, pipeline: string | undefined) => {
    const cp = checkpointOf(runId);
    const snap = cp ? await readSnapshot(cp) : undefined;
    const name = snap?.pipeline ?? pipeline;
    const e = name ? entries.get(name) : undefined;
    const live = runningIn(runId)?.liveRun(runId);
    const paused = await runStore.load(runId);
    const limits = e?.runtime.spendLimits() ?? [];
    const steps = cp && existsSync(stepsPathFor(cp)) ? (await readSteps(stepsPathFor(cp))).length : 0;
    const end = live ? undefined : endOf(runId);
    return {
      stoppable: !!live,
      resumable: !live && !inflight.has(runId) && !paused?.waitingFor && !!snap && !!e && end?.status !== "completed",
      rewindable: !live && !!e && steps > 0,
      steps,
      stopped: !!end?.stopped,
      budget: limits.length
        ? { limit: limits[0]!, limits, added: live?.budgetAdded ?? paused?.meta.budgetAdded ?? snap?.meta.budgetAdded ?? 0, spent: live?.cost ?? paused?.meta.cost ?? snap?.meta.cost ?? null }
        : null,
    };
  };
  const positiveUsd = (v: unknown, what: string): number | undefined => {
    if (v === undefined || v === null) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0 || n > 10_000) throw new ServeError(`${what} must be a positive amount of USD, at most 10000`);
    return n;
  };

  function scheduledRunEnded(runId: string, status: string) {
    const key = scheduledRuns.get(runId);
    const st = key ? scheduleState[key] : undefined;
    if (!st || st.lastRunId !== runId) return;
    st.lastStatus = status;
    saveSchedules();
  }

  /**
   * Work on a paused run's saved state one piece at a time: an answer claiming it, or a budget
   * raise rewriting it. Otherwise a raise that read the pause could write it back after an answer
   * claimed it, and the same pause could be answered again.
   */
  const runLocks = new Map<string, Promise<unknown>>();
  const exclusive = <T>(runId: string, work: () => Promise<T>): Promise<T> => {
    const next = (runLocks.get(runId) ?? Promise.resolve()).then(work, work);
    const tail = next.catch(() => {});
    runLocks.set(runId, tail);
    void tail.then(() => runLocks.get(runId) === tail && runLocks.delete(runId));
    return next;
  };

  /**
   * Claim a paused run and continue it. Resolves once the claim succeeds (the
   * run continues in the background) or with an error message: not paused,
   * a different event expected, or already answered by someone else.
   */
  const resume = async (runId: string, payload: unknown, event?: string, pauseId?: string): Promise<{ work: Promise<RunResult | undefined> } | { error: string; status: number }> => {
    let snap = await runStore.load(runId);
    // Paused on another server since this one started (a deploy in progress): its files are in the store.
    if (!snap && mirror && /^[\w-]+$/.test(runId) && (await mirror.pull(`runs/${runId}.json`))) {
      await mirror.pull(`runs/${runId}.log.jsonl`);
      snap = await runStore.load(runId);
    }
    if (snap?.waitingFor === undefined) return { error: "That run is not paused", status: 409 };
    try {
      // The resumed run keeps appending to its recording (the answer to the pause is recorded too).
      const rec = recordingsDir && !snap.meta.dryRun ? new Recorder(recordingsDir, runId) : undefined;
      const waitingFor = event ?? snap.waitingFor;
      // A dry run continues as one, wherever it was started.
      const claim = () => exclusive(runId, () => runtimeFor(entry(snap.pipeline), snap.meta.dryRun).resumePaused(runId, waitingFor, payload, { pauseId }));
      // The run continues inside the recorder's context; a failed claim (already answered, wrong event) records nothing.
      const claimed = rec ? await recording.run(rec, claim) : await claim();
      logger.log(`[halo] ${claimed.pipeline} resumed (run ${runId.slice(0, 8)})`);
      return { work: track(runId, claimed.pipeline, rec ? ended(rec, claimed.result) : claimed.result) };
    } catch (err) {
      if (err instanceof SignalError) return { error: err.message, status: 409 };
      throw err;
    }
  };

  /** An answer that says nothing: missing, null, blank, or {}. A yield takes it as approve; an approval refuses it. */
  const blankAnswer = (v: unknown) => v === undefined || v === null || (typeof v === "string" && !v.trim()) || (isPlainObject(v) && !Object.keys(v).length);
  const APPROVAL_FORMS =
    'This run is waiting for approval of a tool call, and an empty answer doesn\'t give it: send {"answer": "approve"} (or yes, y, ok, okay, allow, approved), {"payload": {"approved": true}}, or {"answer": "reject"} (or a reason, such as {"answer": "no, write to drafts/"}), or {"payload": {"approved": false, "reason": "..."}}';

  /**
   * Who gave an answer, and how, as this server knows it, over anything the answer says itself, so
   * a caller can't name someone else: `by` the user (or "operator", the token's holder; none for a
   * link, which anyone holding it can use), `via` "api", "approval-link" or "slack". Only an object
   * answer carries them.
   */
  const answeredBy = (answer: unknown, by: string | undefined, via: "api" | "approval-link" | "slack"): unknown => {
    if (!isPlainObject(answer)) return answer;
    const { by: _by, via: _via, ...said } = answer;
    return { ...said, ...(by !== undefined ? { by } : {}), via };
  };

  /** For a run paused because a branch's agent waits for approval: which branch the pause asks about. */
  const branchAsking = (snap: RunSnapshot): { kind: "fanout" | "each"; index: number; of: number; waiting: number[] } | { kind: "branch"; arm: number } | undefined => {
    const b = snap.waitingFor !== undefined && snap.branches?.stage === snap.nextStage ? snap.branches : undefined;
    if (!b) return undefined;
    if (b.kind === "branch") return { kind: "branch", arm: b.arm };
    return { kind: b.kind, index: b.asking, of: b.count, waiting: Object.keys(b.waiting).map(Number).sort((x, y) => x - y) };
  };

  let baseUrl = "";
  const linkFor = (runId: string, pauseId: string) => `${(options.publicUrl ?? baseUrl).replace(/\/+$/, "")}/approve/${runId}?sig=${sign(runId, pauseId)}`;
  const approvalUrl = async (runId: string) => {
    const snap = await runStore.load(runId);
    const pauseId = snap?.waitingFor !== undefined ? snap.meta.paused?.id : undefined;
    return pauseId ? linkFor(runId, pauseId) : undefined;
  };

  // ── Connecting an OAuth connection for a paused run (/connect) ──
  //
  // A run waiting for `connect:Google` gets a link: signed with the serve key under its own label
  // (so an approval signature can't be replayed as one), for that pause, that connection and the
  // person it was made for, good for 10 minutes and once. Opening it shows a page; going on sends
  // the person to the provider, with state and a PKCE verifier kept in <stateDir>/connect (0600, 10
  // minutes). The callback checks them, stores the token (an invoker connection's under the run's
  // user), and resumes the run.
  //
  // Who is offered one: for an invoker connection (`as: "invoker"`), only the run's own user, whose
  // token it becomes. For a service connection (one token every run shares), an admin (the operator,
  // or a user with admin: true), for a run a person started: whoever opens the link chooses the
  // account. A run a webhook, schedule or watch started is connected with halo auth login on the host.
  //
  // A link posted to Slack (the announcement of an operator's run) is read by everyone in the
  // channel, so it is signed as posted, and going on with one asks for HALO_SERVE_TOKEN: having the
  // link isn't enough to choose the account every later run acts as.
  const CONNECT_MS = 10 * 60_000;
  const connectDir = join(stateDir, "connect");
  /** The operator's links keep the 1.12.0 form; a user's name their user in the signature (and in ?as=); a posted one says so (and ?via=post). */
  const signConnect = (runId: string, pauseId: string, connection: string, who: string, exp: number, posted = false) =>
    createHmac("sha256", signingKey!)
      .update(`${who === "operator" ? `connect:${runId}:${pauseId}:${connection}:${exp}` : `connect:${runId}:${pauseId}:${connection}:${who}:${exp}`}${posted ? ":posted" : ""}`)
      .digest("hex")
      .slice(0, 32);
  const waitingConnection = (snap: { waitingFor?: string } | undefined) => (snap?.waitingFor?.startsWith("connect:") ? snap.waitingFor.slice("connect:".length) : undefined);
  /** The person an owner names ("operator", "user:alice"), while they can still sign in here. */
  const callerOf = (owner: string | undefined): Caller | undefined => {
    if (owner === "operator") return token || !users.size ? OPERATOR : undefined;
    const name = owner?.startsWith("user:") ? owner.slice("user:".length) : undefined;
    const u = name ? users.get(name) : undefined;
    return u ? { owner: owner!, admin: u.admin, user: name } : undefined;
  };
  type PausedSnap = { pipeline: string; waitingFor?: string; meta: { owner?: string; dryRun?: boolean; paused?: { id?: string; message?: string } } };
  /** Whether `caller` may be offered a link to connect what a paused run waits for. */
  const connectOffered = (snap: PausedSnap, caller: Caller | undefined): boolean => {
    const connection = waitingConnection(snap);
    if (served || !caller || !connection || !snap.meta.paused?.id) return false;
    let as: "invoker" | "service" | undefined;
    try {
      as = runtimeFor(entry(snap.pipeline), snap.meta.dryRun).connectionAs(connection);
    } catch {
      return false;
    }
    const owner = snap.meta.owner;
    if (as === "invoker") return !!owner?.startsWith("user:") && owner === caller.owner;
    if (as === "service") return caller.admin && (owner === "operator" || !!owner?.startsWith("user:"));
    return false;
  };
  /** A link to connect what the run waits for, for `caller`; `posted` for one that goes to a channel (spending it then needs the serve token). */
  const connectUrl = async (runId: string, caller: Caller | undefined, posted = false): Promise<string | undefined> => {
    const snap = await runStore.load(runId);
    const connection = waitingConnection(snap);
    if (!snap || !connection || !caller || !connectOffered(snap, caller)) return undefined;
    const exp = Date.now() + CONNECT_MS;
    const as = caller.owner === "operator" ? "" : `&as=${encodeURIComponent(caller.owner)}`;
    return `${(options.publicUrl ?? baseUrl).replace(/\/+$/, "")}/connect/${runId}/${encodeURIComponent(connection)}?exp=${exp}${as}${posted ? "&via=post" : ""}&sig=${signConnect(runId, snap.meta.paused!.id!, connection, caller.owner, exp, posted)}`;
  };
  const connectRedirect = () => `${(options.publicUrl ?? baseUrl).replace(/\/+$/, "")}/connect/callback`;
  /** Discovery for a link under serve: the server's URLs mustn't reach inside the network (loopback only when serve itself is on loopback). */
  const discoveryGuard = { blockPrivate: true, allowLoopback: LOOPBACK.has(host) };
  const pendingPath = (state: string) => join(connectDir, `${createHmac("sha256", "halo-connect-state").update(state).digest("hex").slice(0, 40)}.json`);
  const usedFile = join(connectDir, "used.json");
  /** Remember a link's signature as spent (until it expires); false if it already was. */
  const spend = (sig: string, exp: number): boolean => {
    privateDir(connectDir);
    let used: Record<string, number> = {};
    try {
      used = JSON.parse(readFileSync(usedFile, "utf8"));
    } catch {}
    for (const [k, until] of Object.entries(used)) if (until < Date.now()) delete used[k];
    if (Object.hasOwn(used, sig)) return false;
    used[sig] = exp;
    writeFileSync(`${usedFile}.tmp`, JSON.stringify(used), { mode: 0o600 });
    renameSync(`${usedFile}.tmp`, usedFile);
    return true;
  };
  /** The paused run a connect link is for, and who it was made for, or why it can't be used. */
  const linkedConnect = async (runId: string, connection: string, url: URL) => {
    const exp = Number(url.searchParams.get("exp"));
    const sig = url.searchParams.get("sig") ?? "";
    const who = url.searchParams.get("as") ?? "operator";
    const posted = url.searchParams.get("via") === "post";
    const snap = await runStore.load(runId);
    const pauseId = snap?.meta.paused?.id;
    if (!snap || !pauseId || waitingConnection(snap) !== connection || !Number.isFinite(exp) || !safeEqual(sig, signConnect(runId, pauseId, connection, who, exp, posted))) return { error: "This link is invalid, or the run is no longer waiting for it." };
    if (exp < Date.now()) return { error: "This link has expired. Open the run in Halo Studio for a new one." };
    if (!connectOffered(snap, callerOf(who))) return { error: "This run can't be connected from a link." };
    return { snap, pauseId, sig, exp, who, posted };
  };
  const connectPage = (title: string, body: string, status = 200, formTo?: string) =>
    new Response(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Halo: connect</title><style>body{font:15px/1.5 -apple-system,system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;color:#1f2937}button{font:inherit;padding:8px 16px;border-radius:8px;border:1px solid #10b981;background:#10b981;color:#fff;cursor:pointer}.note{color:#6b7280}</style><h2>${escapeHtml(title)}</h2>${body}`,
      { status, headers: { ...pageHeaders(formTo), "Cache-Control": "no-store" } },
    );

  async function connectRoute(req: Request, url: URL, runId: string, connection: string): Promise<Response> {
    const linked = await linkedConnect(runId, connection, url);
    if ("error" in linked) return connectPage("Can't connect", `<p>${escapeHtml(linked.error!)}</p>`, 403);
    const { snap, pauseId, sig, exp, who, posted } = linked;
    // A posted link is for whoever also holds the serve token (with no token, anyone here is the operator).
    const needsToken = posted && !!token;
    const rt = runtimeFor(entry(snap.pipeline), snap.meta.dryRun);
    // An MCP tool with auth: "discover": its server says where to sign in (fetched with the SSRF checks).
    let discover: ReturnType<HaloRuntime["discoverTarget"]>;
    let conn: OAuthConnection | undefined;
    let shown: { host: string; origin: string; scopes: string[]; dynamic: boolean };
    try {
      discover = rt.discoverTarget(connection, snap.meta.owner);
      if (discover) {
        const d = await discoverMcp(discover.url, { challenge: (await probeMcp(discover.url, { fetch: options.fetch })) ?? {}, scopes: discover.settings.scopes, fetch: options.fetch, guard: discoveryGuard });
        shown = { host: new URL(d.authorizeUrl).host, origin: new URL(d.authorizeUrl).origin, scopes: d.scopes, dynamic: !discover.settings.clientId };
      } else {
        conn = rt.connection(connection, snap.meta.owner);
        if (!conn.authorizeUrl || conn.grant !== "authorization_code") return connectPage("Can't connect here", `<p>${escapeHtml(connection)} doesn't sign in through a browser (${escapeHtml(conn.grant)}). Run <code>halo auth login ${escapeHtml(connection)}</code> on the server, then resume the run.</p>`, 409);
        shown = { host: new URL(conn.authorizeUrl).host, origin: new URL(conn.authorizeUrl).origin, scopes: conn.scopes, dynamic: false };
      }
    } catch (err) {
      return connectPage("Can't connect", `<p>${escapeHtml(err instanceof Error ? err.message : String(err))}</p>`, 409);
    }
    const as = rt.connectionAs(connection);
    const person = who.startsWith("user:") ? who.slice("user:".length) : undefined;
    // A GET only shows the page (link previews open links too); going on is a POST, which spends the link.
    if (req.method === "GET") {
      const note = person
        ? `This link is for ${escapeHtml(person)}. ${as === "invoker" ? `The account you sign in with is the one ${escapeHtml(person)}'s runs act as.` : "The account you sign in with is the one every run that uses it acts as."} It works once, until ${escapeHtml(new Date(exp).toISOString().slice(11, 16))} UTC.`
        : needsToken
          ? `The account you sign in with is the one this run acts as. This link was posted to a channel, so going on asks for this server's token (HALO_SERVE_TOKEN). It works once, until ${escapeHtml(new Date(exp).toISOString().slice(11, 16))} UTC.`
          : `Whoever opens this link chooses the account this run acts as. Until Halo knows who you are, it is offered only for runs this server's operator started. It works once, until ${escapeHtml(new Date(exp).toISOString().slice(11, 16))} UTC.`;
      return connectPage(
        `Connect ${connection}`,
        `<p>${escapeHtml(snap.pipeline)} is waiting for ${escapeHtml(connection)}${snap.meta.paused?.message ? `: ${escapeHtml(showHidden(snap.meta.paused.message))}` : "."}</p>
<p>You'll sign in at <strong>${escapeHtml(shown.host)}</strong>${shown.scopes.length ? `, which will ask to allow: ${shown.scopes.map(escapeHtml).join(", ")}` : ""}.${discover ? ` ${escapeHtml(new URL(discover.url).host)} named it as its sign-in.` : ""}${shown.dynamic ? " Halo registers itself there as a new client (dynamic client registration)." : ""}</p>
<p class="note">${note}</p>
<form method="post" action="${escapeHtml(url.pathname + url.search)}">${needsToken ? `<p><label>Server token <input type="password" name="token" autocomplete="off" required></label></p>` : ""}<button>Continue to ${escapeHtml(shown.host)}</button></form>`,
        200,
        shown.origin,
      );
    }
    // Checked before the link is spent, so a wrong guess doesn't use it up for the operator.
    if (needsToken) {
      let given = "";
      try {
        const form = await req.formData();
        given = String(form.get("token") ?? "");
      } catch {}
      if (!given || !safeEqual(given, token!)) {
        logger.warn(`[halo] run ${runId.slice(0, 8)}: a posted link to connect ${connection} was used without the server token; refused`);
        return connectPage("Can't connect", "<p>This link was posted to a channel, so it needs this server's token. Go back and enter it, or open the run in Halo Studio.</p>", 403);
      }
    }
    if (!spend(sig, exp)) return connectPage("Can't connect", "<p>This link was already used. Open the run in Halo Studio for a new one.</p>", 403);
    try {
      if (discover) conn = await prepareMcpLogin({ name: connection, url: discover.url, project: discover.project, user: discover.user, settings: discover.settings, redirectUri: connectRedirect(), store: rt.tokenBroker.store, fetch: options.fetch, guard: discoveryGuard });
    } catch (err) {
      return connectPage("Can't connect", `<p>${escapeHtml(err instanceof Error ? err.message : String(err))}</p>`, 409);
    }
    const auth = authorizationRequest(conn!, connectRedirect());
    privateDir(connectDir);
    writeFileSync(pendingPath(auth.state), JSON.stringify({ runId, pauseId, connection, pipeline: snap.pipeline, state: auth.state, verifier: auth.verifier, redirectUri: connectRedirect(), until: Date.now() + CONNECT_MS, who, ...(discover ? { discover: true } : {}) }), { mode: 0o600 });
    logger.log(`[halo] run ${runId.slice(0, 8)}: ${person ?? "someone"} opened ${person ? "their" : "its"} link to connect ${connection} at ${shown.host}`);
    return new Response(null, { status: 303, headers: { Location: auth.url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }

  async function connectCallback(url: URL): Promise<Response> {
    const state = url.searchParams.get("state") ?? "";
    const file = pendingPath(state);
    let pending: { runId: string; pauseId: string; connection: string; pipeline: string; state: string; verifier: string; redirectUri: string; until: number; who?: string; discover?: boolean } | undefined;
    try {
      pending = JSON.parse(readFileSync(file, "utf8"));
    } catch {}
    // One use: the pending sign-in goes whatever happens next.
    try {
      rmSync(file, { force: true });
    } catch {}
    if (!pending || pending.until < Date.now()) return connectPage("Can't connect", "<p>This sign-in is unknown or expired. Open the run in Halo Studio for a new link.</p>", 403);
    const snap = await runStore.load(pending.runId);
    if (!snap || snap.meta.paused?.id !== pending.pauseId || waitingConnection(snap) !== pending.connection) return connectPage("Nothing to connect", "<p>The run is no longer waiting for this connection.</p>", 409);
    // Still offered to the person the link was made for (a user removed since, or the run's owner changed: no).
    if (!connectOffered(snap, callerOf(pending.who ?? "operator"))) return connectPage("Can't connect", "<p>This run can't be connected from this link.</p>", 403);
    try {
      const rt = runtimeFor(entry(snap.pipeline), snap.meta.dryRun);
      // The token is kept for the run's owner's user (an invoker connection), or shared (a service one).
      const target = pending.discover ? rt.discoverTarget(pending.connection, snap.meta.owner) : undefined;
      const conn = target ? await discoveredConnection(rt.tokenBroker.store, { name: pending.connection, url: target.url, project: target.project, user: target.user, settings: target.settings }) : rt.connection(pending.connection, snap.meta.owner);
      const code = checkRedirect(conn, url.searchParams, pending.state);
      const got = await rt.tokenBroker.exchangeCode(conn, code, pending.verifier, pending.redirectUri, { fetch: options.fetch });
      logger.log(`[halo] ${pending.connection} connected${got.account ? ` as ${got.account}` : ""}${conn.user && conn.user !== "local" ? ` for ${conn.user}` : ""} for run ${pending.runId.slice(0, 8)}`);
      const outcome = await resume(pending.runId, { connected: true }, `connect:${pending.connection}`, pending.pauseId);
      return connectPage(`Connected ${pending.connection}`, `<p>${got.account ? `Signed in as ${escapeHtml(showHidden(got.account))}. ` : ""}${"work" in outcome ? "The run continues." : `The run didn't continue: ${escapeHtml(outcome.error)}`}</p><p class="note">You can close this tab.</p>`);
    } catch (err) {
      return connectPage("Can't connect", `<p>${escapeHtml(err instanceof Error ? err.message : String(err))}</p>`, 400);
    }
  }

  async function announcePause(runId: string) {
    const snap = await runStore.load(runId);
    if (!snap?.waitingFor) return;
    const what = snap.waitingFor === "yield" ? "a human" : snap.waitingFor;
    const link = snap.meta.paused?.id ? linkFor(runId, snap.meta.paused.id) : "(no link: resume it with the API)";
    const connection = waitingConnection(snap);
    // A link in the announcement is read by the whole channel: only for the operator's own runs, and
    // signed as posted, so going on with it asks for the serve token.
    const connect = connection && snap.meta.owner === "operator" ? await connectUrl(runId, OPERATOR, true) : undefined;
    const text = `‖ ${snap.pipeline} is waiting for ${what}${snap.meta.paused?.message ? `: ${showHidden(snap.meta.paused.message)}` : ""}\nRespond: ${link}${connect ? `\nConnect: ${connect}` : ""}`;
    logger.log(`[halo] ${text.replace("\n", " · ")}`);
    if (!slackUrl) return;
    // With a signing secret, Slack can tell us about clicks: answer right in the message.
    const pauseId = snap.meta.paused?.id;
    // A person's run: a Connect button that asks Slack who clicked, and answers them alone with their link.
    const personal = !!connection && !connect && users.size > 0 && !!snap.meta.owner?.startsWith("user:");
    const blocks =
      slackSecret && pauseId && !walletPause(snap)
        ? [
            { type: "section", text: { type: "mrkdwn", text } },
            {
              type: "actions",
              elements: [
                ...(["approve", "reject"] as const).map((answer) => ({
                  type: "button",
                  text: { type: "plain_text", text: answer === "approve" ? "Approve" : "Reject" },
                  style: answer === "approve" ? "primary" : "danger",
                  action_id: `halo_${answer}`,
                  value: JSON.stringify({ runId, pauseId, answer, sig: sign(runId, pauseId) }),
                })),
                // A link button: Slack opens it in the browser, and never sees the token or the code.
                ...(connect ? [{ type: "button", text: { type: "plain_text", text: `Connect ${connection}` }, url: connect, action_id: "halo_connect" }] : []),
                ...(personal ? [{ type: "button", text: { type: "plain_text", text: `Connect ${connection}` }, action_id: "halo_connect_user", value: JSON.stringify({ runId, pauseId, connect: connection, sig: sign(runId, pauseId) }) }] : []),
              ],
            },
          ]
        : undefined;
    try {
      const res = await (options.fetch ?? fetch)(slackUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, blocks }), redirect: "manual" });
      const moved = redirectProblem(res, slackUrl);
      if (!res.ok) logger.warn(`[halo] Slack notification failed${moved ? `: ${moved}` : ` (${res.status})`}`);
    } catch (err) {
      logger.warn(`[halo] Slack notification failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  const checkWatch = async (w: (typeof watches)[number]): Promise<string | undefined> => {
    if (w.busy) return undefined;
    w.busy = true;
    try {
      const value = await readSource(w.config, { fetch: options.fetch ?? fetch, env });
      const now = reading(value);
      const last = readings[w.key];
      readings[w.key] = now;
      await Bun.write(watchFile, JSON.stringify(readings));
      if (last ? last.hash === now.hash : !w.config.runOnStart) return undefined;
      const changes = last ? diff(last.value, value) : [];
      const source = w.config.url ?? w.config.file ?? w.config.command;
      const body = { ...(w.config.args ?? {}), source, before: last?.value, after: value, changes };
      return start(w.config.pipeline, argsFromBody(entry(w.config.pipeline).decl, body), `a change in ${source}`);
    } catch (err) {
      logger.warn(`[halo] watch for ${w.config.pipeline} failed: ${err instanceof Error ? err.message : err}`);
      return undefined;
    } finally {
      w.busy = false;
    }
  };
  const checkWatches = async () => (await Promise.all(watches.map(checkWatch))).filter((id): id is string => !!id);

  // ── Scheduler ──
  // One `halo serve` per state folder runs the schedules; another one serves the API but doesn't fire them.
  const lockFile = join(stateDir, "scheduler.lock");
  const lockOwner = crypto.randomUUID();
  let lockHeldBy: string | undefined;
  const claimLock = (): boolean => {
    let lock: { owner?: string; pid?: number; host?: string; processStart?: number; heartbeat?: number } | undefined;
    try {
      lock = existsSync(lockFile) ? JSON.parse(readFileSync(lockFile, "utf8")) : undefined;
    } catch {}
    if (lock?.owner && lock.owner !== lockOwner && Date.now() - (lock.heartbeat ?? 0) < LOCK_STALE) {
      // A process on this machine that has exited (or whose pid now belongs to us after a restart) holds nothing.
      const sameHost = lock.host === hostname();
      const restarted = sameHost && lock.pid === process.pid && Math.abs((lock.processStart ?? 0) - performance.timeOrigin) > 1000;
      if (!sameHost || (!restarted && pidAlive(lock.pid))) {
        if (lockHeldBy !== lock.owner) logger.warn(`[halo] Another halo serve (pid ${lock.pid} on ${lock.host}) runs the schedules for ${stateDir}; this one won't until it stops.`);
        lockHeldBy = lock.owner;
        return false;
      }
    }
    if (lockHeldBy && lockHeldBy !== lockOwner) logger.log(`[halo] Taking over the schedules for ${stateDir}`);
    lockHeldBy = lockOwner;
    try {
      writeFileSync(`${lockFile}.${lockOwner}`, JSON.stringify({ owner: lockOwner, pid: process.pid, host: hostname(), processStart: performance.timeOrigin, heartbeat: Date.now() }));
      renameSync(`${lockFile}.${lockOwner}`, lockFile);
    } catch (err) {
      logger.error(`[halo] could not write ${lockFile}: ${err instanceof Error ? err.message : err}`);
    }
    return true;
  };

  /** A run is active while it is running, or paused (its snapshot is in the run store). */
  const active = (runId: string) => inflight.has(runId) || existsSync(join(stateDir, "runs", `${runId}.json`));
  /** The minute up to which each schedule's slots have been handled by this process. */
  const checked = new Map<string, number>();

  const tick = (now = new Date()) => {
    const started: string[] = [];
    if (!schedules.length || !claimLock()) return started;
    const t = now.getTime();
    const minute = Math.floor(t / MINUTE) * MINUTE;
    let dirty = false;
    for (const s of schedules) {
      const st = stateOf(s.key);
      if (!st.since) {
        // New schedules don't catch up on slots from before they existed.
        st.since = new Date(t - ON_TIME).toISOString();
        dirty = true;
      }
      const from = Math.max(Date.parse(st.lastSlot ?? st.since), checked.get(s.key) ?? -Infinity, minute - MISSED_LOOKBACK);
      checked.set(s.key, minute);
      if (from >= minute) continue;
      const slots = slotsBetween(s.cron, from, minute, s.tz);
      const slot = slots.at(-1);
      if (slot === undefined) continue;
      const late = t - slot;
      const tooLate = late > Math.max(s.catchupMs, ON_TIME);
      const missed = slots.length - 1 + (tooLate ? 1 : 0);
      st.lastSlot = new Date(slot).toISOString();
      dirty = true;
      if (missed) {
        st.missed += missed;
        logger.warn(`[halo] Schedule ${s.label} → ${s.pipeline} missed ${missed} run(s) while the server was stopped or asleep (the latest was due ${new Date(tooLate ? slot : slots.at(-2)!).toISOString()})`);
      }
      if (tooLate) continue;
      if (s.overlap === "skip" && st.lastRunId && active(st.lastRunId)) {
        st.skipped++;
        const paused = !inflight.has(st.lastRunId);
        logger.warn(`[halo] Schedule ${s.label} → ${s.pipeline} skipped: its last run (${st.lastRunId.slice(0, 8)}) is still ${paused ? "paused, waiting for an answer" : "running"}`);
        if (paused) void announcePause(st.lastRunId);
        continue;
      }
      try {
        const runId = start(s.pipeline, s.args, `schedule ${s.label}${late > ON_TIME ? `, ${Math.round(late / MINUTE)}m late` : ""}`);
        Object.assign(st, { lastRunId: runId, lastStatus: "running", lastStartedAt: now.toISOString() });
        scheduledRuns.set(runId, s.key);
        started.push(runId);
      } catch (err) {
        st.lastStatus = "error";
        logger.error(`[halo] schedule ${s.label} could not start ${s.pipeline}: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (dirty) saveSchedules();
    return started;
  };

  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const scheduleInfo = (): ScheduleInfo[] =>
    schedules.map((s) => {
      const st = scheduleState[s.key];
      const next = nextSlot(s.cron, Date.now(), s.tz);
      return {
        pipeline: s.pipeline,
        cron: s.cron.source,
        tz: s.tz ?? localZone,
        next: next === undefined ? undefined : new Date(next).toISOString(),
        lastSlot: st?.lastSlot,
        lastRunId: st?.lastRunId,
        lastStatus: st?.lastStatus,
        skipped: st?.skipped ?? 0,
        missed: st?.missed ?? 0,
      };
    });

  // ── HTTP ──
  /** A value with each image or document given the address to download it from. */
  const linkMedia = (v: unknown): unknown => {
    if (isMediaRef(v)) return { ...v, url: `/api/blobs/${v.sha256}` };
    if (Array.isArray(v)) return v.map(linkMedia);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, linkMedia(x)]));
    return v;
  };
  /**
   * A run started with files: multipart/form-data, with `args` (JSON) for the rest. Each file
   * field fills the parameter of its name: a list for an `Array<...>` parameter, else one file.
   */
  const uploadBody = async (req: Request, pipeline: string) => {
    const form = await req.formData();
    const text = (k: string) => (typeof form.get(k) === "string" ? (form.get(k) as string) : undefined);
    let args: Record<string, unknown> = {};
    try {
      args = text("args") ? JSON.parse(text("args")!) : {};
    } catch {
      throw new ServeError(`The "args" field is not valid JSON`);
    }
    const params = entries.get(pipeline)?.decl.params ?? [];
    const files = new Map<string, MediaBytes[]>();
    for (const [k, v] of form.entries()) {
      if (typeof v === "string") continue;
      files.set(k, [...(files.get(k) ?? []), new MediaBytes(new Uint8Array(await v.arrayBuffer()), { name: v.name })]);
    }
    for (const [k, list] of files) args[k] = /^(Array|List)</.test(params.find((p) => p.name === k)?.type ?? "") || list.length > 1 ? list : list[0];
    return { args, wait: text("wait") === "true", idempotencyKey: text("idempotencyKey"), dryRun: text("dryRun") === "true" };
  };

  /** An image is shown in place; anything else (a PDF) is a download. Never a type the browser would run. */
  const blobResponse = async (sha256: string): Promise<Response> => {
    const bytes = /^[0-9a-f]{64}$/.test(sha256) ? await blobs.get(sha256) : undefined;
    if (!bytes) return json({ error: "No such file" }, 404);
    const { sniff } = await import("../runtime/media.js");
    const type = sniff(bytes)?.type ?? "application/octet-stream";
    // Pictures, sound and video play in place; documents download.
    const inline = /^(image|audio|video)\//.test(type);
    return new Response(bytes, {
      headers: {
        "Content-Type": type,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Content-Disposition": inline ? "inline" : `attachment; filename="${sha256.slice(0, 12)}${type === "application/pdf" ? ".pdf" : ""}"`,
        "Cache-Control": "private, max-age=31536000, immutable",
      },
    });
  };
  /**
   * Who a request is from: the operator (HALO_SERVE_TOKEN, or anyone when there is no token and no
   * users, on loopback), a user (their own token), a peer (another instance's token), or nobody (undefined: refused).
   */
  const identify = (req: Request): Caller | undefined => {
    if (!token && !users.size) return OPERATOR;
    // Only the header: a token in the URL (?token=) ends up in access logs, proxies and browser history.
    // (Studio reads ?token= from its own page's address, client-side, and sends it as this header.)
    const header = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    if (!header) return undefined;
    let found: Caller | undefined = token && safeEqual(header, token) ? OPERATOR : undefined;
    // Every user's token is compared, so how long it takes doesn't say which one matched.
    for (const [name, u] of users) if (safeEqual(header, u.token) && !found) found = { owner: `user:${name}`, admin: u.admin, user: name };
    const peer = peers.match(header);
    return found ?? (peer ? { owner: `peer:${peer}`, admin: false, peer } : undefined);
  };
  const NO_TOKEN = users.size ? "Missing or wrong token (Authorization: Bearer <your token>)" : "Missing or wrong token (Authorization: Bearer <HALO_SERVE_TOKEN>)";

  /** Who started a run: its first start event, else its paused or checkpointed state. Undefined for a run from before 1.12. */
  const runOwner = async (runId: string): Promise<string | undefined> => {
    const told = telemetry.ownerOf(runId);
    if (told) return told;
    const paused = await runStore.load(runId);
    if (paused?.meta.owner) return paused.meta.owner;
    const cp = checkpointOf(runId);
    return cp ? (await readSnapshot(cp))?.meta.owner : undefined;
  };
  /** Whether a caller may see and act on a run: its owner, or an admin. */
  const mayAct = (caller: Caller, owner: string | undefined) => caller.admin || (owner !== undefined && owner === caller.owner);
  const NOT_YOURS = "This run was started by someone else: only they, or an admin, can act on it";

  // Hosts this server answers to: blocks DNS rebinding (a site resolving its own
  // name to 127.0.0.1 to read the API from the user's browser).
  const allowedHosts = new Set(["localhost", "127.0.0.1", "[::1]", host.includes(":") ? `[${host}]` : host]);
  if (options.publicUrl) allowedHosts.add(new URL(options.publicUrl).hostname);
  // Consumers reach a package's server at the endpoint its halo.json publishes.
  if (served) allowedHosts.add(new URL(served.manifest.hosted!.endpoint).hostname);
  /** Why a request looks like it came from another site's page, or undefined if it's fine. */
  const foreign = (req: Request, url: URL, checkHost = true): string | undefined => {
    const hostname = (req.headers.get("host") ?? url.host).replace(/:\d+$/, "");
    if (checkHost && !allowedHosts.has(hostname)) return `Host "${hostname}" is not allowed`;
    const origin = req.headers.get("origin");
    if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin) && !(options.publicUrl && origin === new URL(options.publicUrl).origin)) {
      return `Requests from ${origin} are not allowed`;
    }
    return undefined;
  };
  /** Why an /api request looks cross-site, or undefined if it's fine. */
  const crossSite = (req: Request, url: URL): string | undefined => {
    // A web page can send "simple" cross-site requests without asking; requiring JSON
    // (and a same-site Origin when the browser sends one) means only Studio and API clients get in.
    const refused = foreign(req, url);
    if (refused) return refused;
    const type = (req.headers.get("content-type") ?? "").toLowerCase();
    // Files come as multipart/form-data, which any page could post; only with a header a page
    // can't send to another site (Authorization, or Halo-Client) does it count as a client's.
    if (req.method === "POST" && type.startsWith("multipart/form-data") && /^\/api\/pipelines\/\w+\/runs$/.test(url.pathname) && (req.headers.has("authorization") || req.headers.has("halo-client"))) return undefined;
    if (req.method === "POST" && !type.startsWith("application/json")) {
      return "POST requests to /api must be Content-Type: application/json (or multipart/form-data, with an Authorization or Halo-Client header, to start a run with files)";
    }
    return undefined;
  };

  const readJson = async (req: Request): Promise<unknown> => {
    const text = await req.text();
    if (!text.trim()) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new ServeError("Request body must be JSON");
    }
  };

  /** The paused run a signed link answers, or undefined if the link is wrong or that pause is over. */
  const linkedPause = async (runId: string, url: URL) => {
    const snap = await runStore.load(runId);
    const pauseId = snap?.waitingFor !== undefined ? snap.meta.paused?.id : undefined;
    return snap && pauseId && safeEqual(url.searchParams.get("sig") ?? "", sign(runId, pauseId)) ? { snap, pauseId } : undefined;
  };

  /** A pause to type a wallet value, or to submit one: anyone holding a link could answer it, so only Studio (with the token) can. */
  const walletPause = (snap: { meta: { paused?: { key?: string } } }) => /^(wallet|submit):/.test(snap.meta.paused?.key ?? "");
  const WALLET_LINK = "This step types a value from a wallet (or submits one), so it can be answered only in Halo Studio, signed in with this server's token, not from a link.";

  /**
   * What a run's agents wrote, as text: the strings in the data an agent call stored (`as name`, else
   * under the agent's name). They are what a question can quote from a model.
   */
  const agentWords = (snap: { pipeline: string; data?: Record<string, unknown> }): string[] => {
    const e = entries.get(snap.pipeline);
    if (!e || !snap.data) return [];
    const agents = new Set(e.ast.agents.map((a) => a.name));
    const names = new Set<string>();
    const walk = (stages: PipelineDeclaration["pipeline"]) => {
      for (const st of stages) {
        const calls = st.kind === "call" ? [st] : st.kind === "fanout" ? st.stages : st.kind === "each" ? [st.call] : st.kind === "branch" ? st.arms.map((a) => a.call) : [];
        for (const c of calls) if (c.kind === "call" && agents.has(c.callee)) names.add(c.bind ?? c.callee);
      }
    };
    walk(e.decl.pipeline);
    const words: string[] = [];
    const leaves = (v: unknown, depth: number) => {
      if (typeof v === "string") words.push(showHidden(v));
      else if (depth < 8 && v !== null && typeof v === "object") for (const x of Object.values(v)) leaves(x, depth + 1);
    };
    for (const n of names) if (Object.hasOwn(snap.data, n)) leaves(snap.data[n], 0);
    return words;
  };

  const approvalPage = async (runId: string, url: URL, done?: string): Promise<Response> => {
    const linked = done ? undefined : await linkedPause(runId, url);
    if (!done && !linked) return new Response("This link is invalid, or that step was already answered.", { status: 403 });
    const snap = linked?.snap;
    const head = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Halo approval</title>
<style>body{font:15px/1.5 -apple-system,system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;color:#1f2937}
pre{background:#f3f4f6;padding:12px;border-radius:8px;white-space:pre-wrap;max-height:50vh;overflow:auto}
button{font:inherit;padding:8px 16px;border-radius:8px;border:1px solid #d1d5db;background:#fff;cursor:pointer;margin-right:8px}
mark{background:#fef3c7;color:inherit}small.agent{font-size:11px;color:#92400e;background:#fef3c7;border:1px solid #fcd34d;border-radius:4px;padding:0 4px;margin-left:4px;white-space:nowrap}
button.approve{background:#10b981;color:#fff;border-color:#10b981}input{font:inherit;padding:8px;border:1px solid #d1d5db;border-radius:8px;width:60%}</style>`;
    if (done) return new Response(`${head}<h2>${escapeHtml(done)}</h2>`, { headers: pageHeaders() });
    if (!snap?.waitingFor) return new Response(`${head}<h2>This run is no longer waiting.</h2>`, { headers: pageHeaders() });
    if (walletPause(snap)) return new Response(`${head}<h2>${escapeHtml(WALLET_LINK)}</h2>`, { status: 403, headers: pageHeaders() });
    const message = showHidden(snap.meta.paused?.message ?? (snap.waitingFor === "yield" ? "Approve this run?" : `Waiting for ${snap.waitingFor}`));
    const sig = sign(runId, linked!.pauseId);
    const action = `/approve/${runId}?sig=${sig}`;
    // The images and documents in what is being approved, shown so a person sees what they say yes to.
    const files = collectMedia(snap.current)
      .map((m) => {
        const src = escapeHtml(`/approve/${runId}/file/${m.sha256}?sig=${sig}`);
        const name = escapeHtml(showHidden(m.name ?? { image: "Image", document: "Document", audio: "Recording", video: "Video" }[m.$media]));
        if (m.url) {
          const link = safeLink(m.url);
          return link ? `<p><a href="${escapeHtml(link)}" target="_blank" rel="noreferrer">${name}</a> (YouTube)</p>` : `<p>${name}: ${escapeHtml(m.url)} (not a link: only http and https addresses are opened from here)</p>`;
        }
        if (m.$media === "audio") return `<p>${name}</p><audio src="${src}" controls preload="metadata" style="width:100%"></audio>`;
        if (m.$media === "video") return `<p>${name}</p><video src="${src}" controls preload="metadata" style="max-width:100%;max-height:360px;border-radius:8px"></video>`;
        return m.$media === "image" ? `<a href="${src}" target="_blank"><img src="${src}" alt="${name}" style="max-width:100%;max-height:360px;border-radius:8px;border:1px solid #e5e7eb"></a>` : `<p><a href="${src}">${name}</a> (PDF${m.pages ? `, ${m.pages} page${m.pages === 1 ? "" : "s"}` : ""})</p>`;
      })
      .join("\n");
    return new Response(
      `${head}<h2>${escapeHtml(snap.pipeline)} is waiting for you</h2>
<p>${markAgentText(message, agentWords(snap))}</p>
${files}
<details><summary>Current value</summary><pre>${escapeHtml(showHidden(formatValue(snap.current)))}</pre></details>
<form method="post" action="${escapeHtml(action)}">
<p><button class="approve" name="answer" value="approve">Approve</button><button name="answer" value="reject">Reject</button></p>
<p><input name="custom" placeholder="Or another answer (a word or JSON)"> <button name="answer" value="custom">Send</button></p>
</form>`,
      { headers: pageHeaders() },
    );
  };

  // ── Slack buttons ──
  /**
   * A click on a button in Slack. Slack signs each request with the app's signing secret.
   * Pause notices carry their run, pause, and a link signature; a Slack tool's buttons from a
   * run carry that run, and answer whatever it is waiting for when clicked.
   */
  async function slackAction(req: Request): Promise<Response> {
    if (!slackSecret) return json({ error: "Slack actions need slack.signingSecret in halo.json" }, 404);
    const raw = await req.text();
    const ts = req.headers.get("x-slack-request-timestamp") ?? "";
    const sig = req.headers.get("x-slack-signature") ?? "";
    if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return json({ error: "Stale or missing Slack timestamp" }, 401);
    if (!safeEqual(sig, `v0=${createHmac("sha256", slackSecret).update(`v0:${ts}:${raw}`).digest("hex")}`)) return json({ error: "Bad Slack signature" }, 401);
    let payload: { actions?: Array<{ value?: string }>; user?: { username?: string; name?: string; id?: string }; response_url?: string };
    try {
      payload = JSON.parse(new URLSearchParams(raw).get("payload") ?? "");
    } catch {
      return json({ error: "No Slack payload" }, 400);
    }
    let action: { runId?: string; pauseId?: string; answer?: string; sig?: string; after?: number; connect?: string };
    try {
      action = JSON.parse(payload.actions?.[0]?.value ?? "");
    } catch {
      return new Response("", { status: 200 }); // a button that isn't Halo's
    }
    if (!action.runId || !/^[\w-]+$/.test(action.runId)) return new Response("", { status: 200 });
    // A pause notice's button answers only that pause.
    if (action.pauseId !== undefined && !(action.sig && safeEqual(action.sig, sign(action.runId, action.pauseId)))) return json({ error: "Bad button signature" }, 403);
    /** Answer only the person who clicked (Slack shows it to them alone). */
    const tell = (text: string) => {
      if (payload.response_url && /^https:\/\/hooks\.slack\.com\//.test(payload.response_url)) {
        void (options.fetch ?? fetch)(payload.response_url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }), redirect: "manual" }).catch(() => {});
      }
      return new Response("", { status: 200 });
    };
    // With users, a click acts as the Halo user whose `slack` is the clicker's verified Slack id, and only then.
    const slackId = payload.user?.id;
    const mapped = users.size ? [...users].find(([, u]) => !!u.slack && !!slackId && u.slack === slackId) : undefined;
    const clicker: Caller | undefined = mapped ? { owner: `user:${mapped[0]}`, admin: mapped[1].admin, user: mapped[0] } : undefined;
    if (users.size && !clicker) return tell("Your Slack account isn't linked to a Halo user here, so this button can't act for you. Ask the server's operator to add your Slack id to halo.json's users.");
    // A person's Connect button: a link for them alone, if the run is theirs to connect.
    if (action.connect !== undefined) {
      const snap = await runStore.load(action.runId);
      if (!snap || snap.meta.paused?.id !== action.pauseId || waitingConnection(snap) !== action.connect) return tell("This run is no longer waiting for that connection.");
      const link = await connectUrl(action.runId, clicker);
      return tell(link ? `Connect ${action.connect} (this link is for you, works once, for 10 minutes): ${link}` : `This run's ${action.connect} can be connected only by the person who started it${clicker?.admin ? "" : " (or, for a shared connection, an admin)"}.`);
    }
    if (clicker && !mayAct(clicker, await runOwner(action.runId))) return tell(NOT_YOURS);
    // A wallet question can be answered only in Studio, with the token: a button anyone in the channel can press must not.
    const asked = await runStore.load(action.runId);
    if (asked && walletPause(asked)) return tell(WALLET_LINK);
    // A Slack tool's button answers only the run's next pause after the post, and never a tool-call approval.
    if (action.pauseId === undefined) {
      const snap = await runStore.load(action.runId);
      if (!snap || snap.waitingFor === "approval" || typeof action.after !== "number" || (snap.meta.pauses ?? 0) !== action.after + 1 || !snap.meta.paused?.id) {
        return new Response("", { status: 200 });
      }
      action.pauseId = snap.meta.paused.id;
    }
    const who = showHidden(clicker?.user ?? payload.user?.username ?? payload.user?.name ?? payload.user?.id ?? "someone");
    const answer = String(action.answer ?? "approve");
    const event = answerToEvent(answer);
    const outcome = await resume(action.runId, answeredBy(event, who, "slack"), undefined, action.pauseId);
    const text = "work" in outcome ? `${answer === "reject" ? "✗ Rejected" : "✓ Answered"} by ${who}: ${answer}` : `This step was already answered (${outcome.error}).`;
    // Replace the buttons with what happened. Slack sends response_url to its own domain.
    if (payload.response_url && /^https:\/\/hooks\.slack\.com\//.test(payload.response_url)) {
      void (options.fetch ?? fetch)(payload.response_url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ replace_original: true, text }), redirect: "manual" }).catch(() => {});
    }
    return new Response("", { status: 200 });
  }

  // ── MCP ──
  // Evolve runs (Studio's Evolve tab): their own runtimes, configured like the served ones but recording nothing.
  const evolveRoutes = evolveApi({
    stateDir,
    root: resolve(options.root ?? process.cwd()),
    pipelines: () => [...entries.values()].map((e) => ({ name: e.name, file: e.file, decl: e.decl, ast: e.ast, path: e.path })),
    runtime: () => {
      const rt = new HaloRuntime({ logger: { log() {}, warn() {} }, prices: options.prices, ...options.runtime, onEvent: undefined, recorder: undefined, env, threadPath: ":memory:" });
      for (const p of installed) rt.registerToolProvider(p.name, p.provider, p.info);
      return rt;
    },
    fence: { providerInfo: (provider) => runtimes[0]?.toolProviderInfo(provider) ?? new HaloRuntime({ logger: { log() {}, warn() {} } }).toolProviderInfo(provider) },
    validate: { canHandleModel: (id) => !!registry.findAdapter(id), toolProviders: installed.map((p) => p.name) },
    config: options.evolve,
    version: pkg.version,
    logger,
  });

  // --package: which consumer key a request (and the MCP calls inside it) came with, and metering per key.
  const callerKey = new AsyncLocalStorage<string>();
  const meter = (key: string, pipeline: string, runId: string, r: RunResult | undefined, t0: number) => {
    if (!usage || !served) return;
    const meta = r?.context.meta;
    usage.record({
      key,
      pkg: `${served.manifest.name}@${served.manifest.version}`,
      pipeline,
      runId,
      status: r?.status ?? "error",
      cost: meta?.cost ?? 0,
      prompt: meta?.tokens.prompt ?? 0,
      completion: meta?.tokens.completion ?? 0,
      durationMs: Math.round(performance.now() - t0),
    });
  };

  /** A request to a package's server (--package): consumers' keys, the Halo-Package header, hosted pipelines only. */
  const packageRequest = async (req: Request, url: URL, path: string): Promise<Response | undefined> => {
    const m = served!.manifest;
    const refusedPkg = crossSite(req, url);
    if (refusedPkg) return json({ error: refusedPkg, code: "forbidden" }, 403);
    const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const owner = !!token && safeEqual(bearer, token);
    const consumer = owner ? undefined : keys!.idOf(keyOf(req, m));
    if (!owner && !consumer) {
      const how = m.hosted!.auth?.type === "header" ? `${m.hosted!.auth.name}: <key>` : "Authorization: Bearer <key>";
      return json({ error: `Missing or unknown key: send the key the publisher of ${m.name} issued you (${how}; Halo reads it from ${m.hosted!.auth?.env ?? "the variable the package names"})`, code: "unauthorized" }, 401);
    }
    const who = consumer ?? "owner";
    if (path === "/mcp") {
      if (options.mcp === false) return json({ error: "Not found", code: "not_found" }, 404);
      const bad = checkPackageHeader(req, m, false);
      if (bad) return json(bad.body, bad.status);
      // A request id is the caller's own: one consumer can't cancel another's run.
      return callerKey.run(who, () => mcp.handleHttp(req, consumer ? `consumer:${consumer}` : "owner"));
    }
    const startRun = path.match(/^\/api\/pipelines\/(\w+)\/runs$/);
    if (startRun && req.method === "POST") {
      const bad = checkPackageHeader(req, m);
      if (bad) return json(bad.body, bad.status);
      const name = startRun[1]!;
      if (!entries.has(name)) return json({ error: `${name} is not a hosted pipeline of ${m.name} (it serves ${[...entries.keys()].join(", ")})`, code: "not_found" }, 404);
      const body = ((await readJson(req)) ?? {}) as { args?: Record<string, unknown> };
      const t0 = performance.now();
      const runId = start(name, body.args ?? {}, `consumer ${who}`);
      const result = await settled(runId);
      meter(who, name, runId, result, t0);
      if (!result) return json({ runId, status: "error", error: failures.get(runId) ?? "The run failed", code: "run_failed" }, 500);
      // A consumer can't fetch this server's files, so each one in the answer goes inline.
      let output: unknown;
      try {
        output = await mapMedia(result.output, async (ref) => {
          const bytes = await blobs.get(ref.sha256);
          if (!bytes) throw new Error(`the bytes of ${mediaLabel(ref)} are missing`);
          return { ...ref, data: Buffer.from(bytes).toString("base64") };
        });
      } catch (err) {
        return json({ runId, status: "error", error: `${name}'s output couldn't be sent: ${err instanceof Error ? err.message : String(err)}`, code: "media_output" }, 500);
      }
      return json({ runId, status: result.status, output });
    }
    if (path === "/api/pipelines" && req.method === "GET") {
      return json([...entries.values()].map((e) => ({ name: e.name, params: e.decl.params, returnType: e.decl.returnType })));
    }
    if (!owner) return json({ error: `A consumer key can only run ${m.name}'s hosted pipelines`, code: "forbidden" }, 403);
    if (path === "/api/usage" && req.method === "GET") return json(usage!.byKey(Number(url.searchParams.get("since") ?? 0) || 0));
    return undefined;
  };

  // Each pipeline's plan, once: its tool's description and annotations say what it can do.
  const toolInfo = new Map<string, { description: string; annotations: McpToolAnnotations }>();
  const mcpTool = (e: Entry) => {
    let info = toolInfo.get(e.name);
    if (!info) {
      const effects = pipelineEffects(e.ast, e.name, (provider) => e.runtime.toolProviderInfo(provider), pinnedEntry(pinned, resolve(options.root ?? process.cwd())));
      info = { description: describePipelineTool({ name: e.name, params: e.decl.params, returnType: e.decl.returnType, file: basename(e.file) }, effects), annotations: effects ? annotationsFromEffects(effects) : {} };
      toolInfo.set(e.name, info);
    }
    return info;
  };
  const mcp = createMcpServer(
    {
      // The caller is "peer:<name>" for a peer, which sees only what is exposed to it.
      list: (caller) => [...entries.values()].filter((e) => !caller?.startsWith("peer:") || mayCall(exposed, e.name, caller)).map((e) => ({ name: e.name, params: e.decl.params, ...mcpTool(e) })),
      call: async (name, args, signal, caller) => {
        const e = entry(name);
        const runId = crypto.randomUUID();
        // The caller is "owner" (the operator's token), "user:<name>", or a package's "consumer:<id>".
        const owner = !caller || caller === "owner" ? "operator" : caller;
        logger.log(`[halo] ${name} started by MCP${owner === "operator" ? "" : ` for ${owner}`} (run ${runId.slice(0, 8)})`);
        const t0 = performance.now();
        const work = e.runtime.run(name, args, { runId, signal, owner, callChain: [hop(instanceName, name)] });
        track(runId, name, work);
        const key = callerKey.getStore();
        try {
          const r = await work;
          if (key) meter(key, name, runId, r, t0);
          // A peer is not given the approval link: it lets whoever opens it answer, and that is this instance's people's to do.
          const approveUrl = r.status === "paused" && !owner.startsWith("peer:") ? await approvalUrl(runId) : undefined;
          return { status: r.status, output: r.output, runId, waitingFor: r.context.meta.paused?.waitingFor, ...(approveUrl ? { approveUrl } : {}) };
        } catch (err) {
          if (key) meter(key, name, runId, undefined, t0);
          return { status: "failed", runId, error: err instanceof Error ? err.message : String(err) };
        }
      },
    },
    { name: "halo", version: pkg.version },
  );

  const studioPath = `/_halo-studio-${crypto.randomUUID()}`;
  const bound: { port?: number } = {};
  const loopback = host === "0.0.0.0" || host === "" ? "127.0.0.1" : host === "::" ? "[::1]" : host.includes(":") ? `[${host}]` : host;
  // ── Halo to Halo: the manifest, a pipeline's plan, preconditions on a call, and a run's state ──
  const environment = options.discovery?.instance?.environment ?? remoteConfig.remotes?.environment;
  const manifestInstance: ManifestInstance = { name: instanceName, ...(environment ? { environment } : {}), ...(options.discovery?.instance?.owner ? { owner: options.discovery.instance.owner } : {}) };
  const pipelineInfo = new Map<string, ManifestPipeline>();
  /** A pipeline as the manifest and /plan describe it, worked out once. */
  const manifestEntry = (e: Entry): ManifestPipeline => {
    let m = pipelineInfo.get(e.name);
    if (!m) {
      let source: string | undefined;
      try {
        source = readFileSync(e.path, "utf8");
      } catch {}
      m = pipelineEntry({ decl: e.decl, ast: e.ast, source }, { providerInfo: (p) => e.runtime.toolProviderInfo(p), prices: options.prices }, exposed instanceof Map ? exposed.get(e.name) : undefined);
      pipelineInfo.set(e.name, m);
    }
    return m;
  };
  /** What a caller pins: sent with every answer about a pipeline, so a change shows even when the call went through. */
  const identityHeaders = (m: ManifestPipeline) => ({ [H.contract]: m.contract, [H.effects]: m.effectsDigest, [H.instance]: instanceName });
  const NOT_AVAILABLE = () => json({ error: "No such pipeline", code: "not_found" }, 404);

  /** `GET /.well-known/halo.json`: everything the caller may call; or, when the instance says so, who this is and nothing else. */
  const manifestRoute = (req: Request, url: URL): Response => {
    const refused = crossSite(req, url);
    if (refused) return json({ error: refused }, 403);
    const caller = identify(req);
    if (!caller) {
      if (options.discovery?.public !== true) return json({ error: NO_TOKEN }, 401);
      return json(publicManifest({ halo: pkg.version, instance: manifestInstance, auth: { schemes: ["bearer"] } }), 200, { Vary: "Authorization", "Cache-Control": "public, max-age=60" });
    }
    const manifest = buildManifest({ halo: pkg.version, instance: manifestInstance, pipelines: [...entries.values()].filter((e) => visibleTo(caller, e.name)).map(manifestEntry), mcp: options.mcp !== false });
    // Over the whole document: the digest covers contracts and effects, not a pipeline's cost or description, and a cached 304 must not hide those.
    const etag = `"${digestOf(manifest).slice("sha256:".length)}"`;
    const headers = { ETag: etag, "Cache-Control": "private, no-cache", Vary: "Authorization" };
    const tags = (req.headers.get("if-none-match") ?? "").split(",").map((t) => t.trim().replace(/^W\//, ""));
    if (tags.includes(etag) || tags.includes("*")) return new Response(null, { status: 304, headers });
    return json(manifest, 200, headers);
  };

  /**
   * What a call must pass before it starts a run, from any caller that sends the Halo-* headers: the
   * chain of instances it came through (no loops, not too deep), then what the caller pinned (the
   * contract, the effects, the most it accepts a run to cost). Answers with the refusal, or with the
   * chain and budget the run gets.
   */
  const callGate = (e: Entry, req: Request): Response | { callChain: string[]; budgetCap?: number } => {
    const m = manifestEntry(e);
    const headers = identityHeaders(m);
    const chain = parseChain(req.headers.get(H.callChain));
    const here = hop(instanceName, e.name);
    const problem = chainProblem(chain, here, options.discovery?.maxDepth);
    if (problem) return json({ error: problem.message, code: problem.code === "loop" ? "loop_detected" : "chain_too_deep" }, 508, headers);
    // A USD amount: undefined when the header is absent, null when it isn't a number of at least 0.
    const amount = (name: string): number | null | undefined => {
      const raw = req.headers.get(name);
      if (raw === null) return undefined;
      const n = Number(raw);
      return raw.trim() && Number.isFinite(n) && n >= 0 ? n : null;
    };
    const maxCost = amount(H.maxCost);
    const budget = amount(H.budget);
    if (maxCost === null || budget === null) return json({ error: `${maxCost === null ? H.maxCost : H.budget} must be an amount of USD, 0 or more` }, 400, headers);
    const changed = (code: string, error: string) => json({ error, code, contract: m.contract, effectsDigest: m.effectsDigest, maxCost: m.plan.maxCost }, 409, headers);
    const wantContract = req.headers.get(H.expectContract);
    if (wantContract && wantContract !== m.contract) return changed("contract_changed", `The contract of ${e.name} is not the one you expected (${wantContract}): it is ${m.contract} now`);
    const wantEffects = req.headers.get(H.expectEffects);
    if (wantEffects && wantEffects !== m.effectsDigest) return changed("effects_changed", `What ${e.name} can do is not what you expected (${wantEffects}): it is ${m.effectsDigest} now`);
    if (maxCost !== undefined && (m.plan.maxCost === null || m.plan.maxCost > maxCost + 1e-9)) {
      return changed("cost_changed", m.plan.maxCost === null ? `The worst-case cost of ${e.name} is unknown, so it can't be held to $${maxCost}` : `The worst-case cost of ${e.name} is $${m.plan.maxCost}, more than the $${maxCost} you accept`);
    }
    return { callChain: [...chain, here], ...(budget !== undefined ? { budgetCap: budget } : {}) };
  };

  /**
   * A run's output for a caller: files as addresses to download from this server, or, for a peer (which can't fetch
   * this server's blobs), inline, as a hosted package's consumers get them.
   */
  const outputFor = async (caller: Caller | undefined, v: unknown): Promise<unknown> => {
    if (!caller?.peer) return linkMedia(v);
    return mapMedia(v, async (ref) => {
      const bytes = await blobs.get(ref.sha256);
      if (!bytes) throw new Error(`the bytes of ${mediaLabel(ref)} are missing`);
      return { ...ref, data: Buffer.from(bytes).toString("base64") };
    });
  };

  /**
   * Where a run stands, without its events: running, paused (and what for), or how it ended. Undefined for a run this server knows nothing of.
   * `shape` makes the output ready for the reader (default: files as `outputFor` gives them to `caller`).
   */
  const runState = async (runId: string, caller?: Caller, shape: (output: unknown) => Promise<unknown> = (v) => outputFor(caller, v)) => {
    if (inflight.has(runId)) return { runId, status: "running", done: false };
    const snap = await runStore.load(runId);
    const pausedState = (waitingFor: string, message?: string, approveUrl?: string) => ({ runId, status: "paused", done: false, paused: { waitingFor, ...(message ? { message } : {}), ...(approveUrl ? { approveUrl } : {}) } });
    if (snap?.waitingFor !== undefined) return pausedState(snap.waitingFor, snap.meta.paused?.message, await approvalUrl(runId));
    const last = recent.get(runId);
    if (last) {
      const meta = last.context.meta;
      return { runId, status: last.status, done: true, output: await shape(last.output), cost: meta.cost, durationMs: meta.durationMs, ...(meta.halted ? { halted: { condition: meta.halted.condition } } : {}) };
    }
    const end = endOf(runId);
    const error = failures.get(runId) ?? end?.error;
    if (!end && error === undefined) return undefined;
    if (end?.status === "paused") return pausedState(end.waitingFor ?? "unknown");
    const status = end?.status ?? "error";
    let halted: { condition: string } | undefined;
    if (status === "halted") {
      const cp = checkpointOf(runId);
      const condition = cp ? (await readSnapshot(cp))?.meta.halted?.condition : undefined;
      if (condition !== undefined) halted = { condition };
    }
    return { runId, status, done: true, ...(end?.output !== undefined ? { output: await shape(end.output) } : {}), ...(error !== undefined ? { error } : {}), ...(end?.cost !== undefined ? { cost: end.cost } : {}), ...(end?.durationMs !== undefined ? { durationMs: end.durationMs } : {}), ...(halted ? { halted } : {}) };
  };

  // ── A2A: the agent card and /a2a (see a2a/server.ts) ──
  /** A pipeline everyone may call who may call any: exposed to every peer. */
  const exposedToAll = (name: string) => exposed === "all" || (exposed instanceof Map && exposed.get(name)?.to === "*");
  const a2aTasks = a2aOn ? new TaskIndex(join(stateDir, "a2a-tasks.json"), { warn: (m) => logger.warn(`[halo] ${m}`), saved: () => mirror?.touch() }) : undefined;
  const a2a = a2aTasks
    ? createA2AServer({
        settings: a2aSettings(options.a2a!, instanceName),
        version: pkg.version,
        url: () => (options.publicUrl ?? baseUrl).replace(/\/+$/, ""),
        tasks: a2aTasks,
        logger,
        pipelines: (caller) => [...entries.values()].filter((e) => (caller === "anyone" ? exposedToAll(e.name) : visibleTo(caller, e.name))).map(manifestEntry),
        async start(skill, args, o) {
          const gate = callGate(entry(skill), o.request);
          // The Halo-* headers work here as on the API: a loop, a chain too deep, a changed contract, a cost over what the caller accepts.
          if (gate instanceof Response) throw new A2AError("InvalidParamsError", ((await gate.json()) as { error?: string }).error ?? "This call was refused");
          try {
            // The key names the owner, so one caller's messageId never finds another's task.
            return startOnce(skill, args, `A2A (${o.caller.owner})`, { idempotencyKey: `a2a:${o.caller.owner}:${o.messageId}`, owner: o.caller.owner, ...gate });
          } catch (err) {
            if (err instanceof ServeError) throw new A2AError("InvalidParamsError", err.message);
            throw err;
          }
        },
        async load(runId, caller): Promise<RunView | undefined> {
          // Output as it is: this builds media parts from the blobs itself.
          const st = (await runState(runId, undefined, async (v) => v)) as { status: string; output?: unknown; error?: string; cost?: number; halted?: { condition: string }; paused?: { waitingFor: string; message?: string } } | undefined;
          if (!st) return undefined;
          const snap = st.paused ? await runStore.load(runId) : undefined;
          const pipeline = a2aTasks.get(runId)?.pipeline ?? snap?.pipeline ?? recent.get(runId)?.context.meta.pipeline ?? (telemetry.run(runId).find((r) => r.type === "stream_start")?.stage as string | undefined) ?? "";
          const waitingFor = st.paused?.waitingFor;
          const human = waitingFor === "yield" || waitingFor === "approval";
          const wallet = !!snap && walletPause(snap);
          // A link answers a pause for whoever opens it: never for a peer, and never for a pause only Studio answers.
          const approveUrl = !caller.peer && human && !wallet ? await approvalUrl(runId) : undefined;
          const connectLink = !caller.peer && waitingConnection(snap) ? await connectUrl(runId, caller) : undefined;
          return {
            runId,
            pipeline,
            status: st.status === "error" && endOf(runId)?.stopped ? "stopped" : (st.status as RunView["status"]),
            ...(st.output !== undefined ? { output: st.output } : {}),
            ...(st.error !== undefined ? { error: st.error } : {}),
            ...(st.cost !== undefined ? { cost: st.cost } : {}),
            ...(st.halted ? { halted: st.halted.condition } : {}),
            ...(waitingFor !== undefined ? { paused: { waitingFor, ...(st.paused!.message ? { message: st.paused!.message } : {}), ...(snap?.meta.paused?.id ? { id: snap.meta.paused.id } : {}), human, wallet } } : {}),
            updatedAt: touched.get(runId) ?? (Number(telemetry.run(runId).at(-1)?.timestamp) || Date.now()),
            ...(approveUrl ? { approveUrl } : {}),
            ...(connectLink ? { connectUrl: connectLink } : {}),
          };
        },
        ownerOf: runOwner,
        async list(caller) {
          return telemetry.listRuns(1000, caller.admin ? undefined : caller.owner).map((r) => ({ runId: r.run_id, startedAt: r.start_time, updatedAt: r.end_time }));
        },
        settled,
        async answer(runId, payload, o) {
          const outcome = await resume(runId, payload, o.event, o.pauseId);
          return "work" in outcome ? { work: outcome.work } : { error: outcome.error };
        },
        stop(runId, reason) {
          const rt = runningIn(runId);
          if (!rt) return false;
          logger.log(`[halo] run ${runId.slice(0, 8)} stopped: ${reason}`);
          return rt.stop(runId, reason);
        },
        async discard(runId, reason) {
          // Claimed like an answer is, so a concurrent answer and this can't both win.
          const snap = runStore.take ? await runStore.take(runId) : await runStore.load(runId);
          if (snap?.waitingFor === undefined) return false;
          if (!runStore.take) await runStore.delete(runId);
          await runStore.finished?.(runId);
          telemetry.handler({ type: "run", pipeline: snap.pipeline, runId, status: "error", error: reason, stopped: true });
          touched.set(runId, Date.now());
          // The paused result it left behind would still read as paused.
          remember(runId, undefined);
          failures.set(runId, reason);
          mirror?.touch();
          logger.log(`[halo] run ${runId.slice(0, 8)} (paused) ended: ${reason}`);
          return true;
        },
        watch(runId, listener) {
          const set = runWatchers.get(runId) ?? new Set();
          runWatchers.set(runId, set);
          set.add(listener);
          const now = currentStage.get(runId);
          if (now) listener(now);
          return () => {
            set.delete(listener);
            if (!set.size && runWatchers.get(runId) === set) runWatchers.delete(runId);
          };
        },
        readBlob: (sha256) => blobs.get(sha256),
      })
    : undefined;

  const server = Bun.serve({
    port: options.port ?? 8080,
    hostname: host,
    development: false,
    // A run's arguments may carry files: uploaded (multipart), or as data: URIs (a third larger than the file).
    maxRequestBodySize: 256 * 1024 * 1024,
    // Studio's page is Bun's bundled HTML, which has no place for headers. So Bun serves it at a path nobody is
    // told of, and "/" is that page with the headers added (see below).
    ...(options.studio === false ? {} : { routes: { [studioPath]: studioPage } }),
    async fetch(req, srv) {
      const url = new URL(req.url);
      const path = url.pathname;
      try {
        if (path === "/" && options.studio !== false && (req.method === "GET" || req.method === "HEAD")) {
          const inner = await fetch(`http://${loopback}:${bound.port}${studioPath}`, { method: req.method, headers: { "Accept-Encoding": "identity", ...(req.headers.get("if-none-match") ? { "If-None-Match": req.headers.get("if-none-match")! } : {}) } });
          const headers = new Headers(inner.headers);
          headers.delete("content-encoding");
          headers.delete("content-length");
          // Not a script policy (the page needs its own scripts): only that no one frames it, and what it sends along.
          for (const [k, v] of Object.entries(STUDIO_HEADERS)) headers.set(k, v);
          return new Response(req.method === "HEAD" ? null : inner.body, { status: inner.status, headers });
        }
        // Approval links carry their own signature; they work without the API token.
        // So does a file the paused run shows, and only while that pause waits.
        const approveFile = path.match(/^\/approve\/([\w-]+)\/file\/([0-9a-f]{64})$/);
        if (approveFile && req.method === "GET") {
          const linked = await linkedPause(approveFile[1]!, url);
          if (!linked || !collectMedia(linked.snap.current).some((m) => m.sha256 === approveFile[2])) return new Response("This link is invalid, or that step was already answered.", { status: 403 });
          return blobResponse(approveFile[2]!);
        }
        // Connect links carry their own signature too (see connectRoute).
        if (path === "/connect/callback" && req.method === "GET") return connectCallback(url);
        const connect = path.match(/^\/connect\/([\w-]+)\/([A-Za-z_][\w.]*)$/);
        if (connect && (req.method === "GET" || req.method === "POST")) return connectRoute(req, url, connect[1]!, connect[2]!);
        const approve = path.match(/^\/approve\/([\w-]+)$/);
        if (approve) {
          const runId = approve[1]!;
          if (req.method === "GET") return approvalPage(runId, url);
          if (req.method === "POST") {
            const linked = await linkedPause(runId, url);
            if (!linked) return new Response("This link is invalid, or that step was already answered.", { status: 403 });
            if (walletPause(linked.snap)) return new Response(WALLET_LINK, { status: 403 });
            const form = await req.formData().catch(() => new FormData());
            const choice = String(form.get("answer") ?? "approve");
            const answer = choice === "custom" ? String(form.get("custom") ?? "") : choice;
            // A tool call runs only on a person's answer: not on a form with nothing chosen or typed.
            if (linked.snap.waitingFor === "approval" && (!form.has("answer") || !answer.trim())) return new Response("Choose Approve or Reject, or type an answer, then send it.", { status: 400 });
            const outcome = await resume(runId, answeredBy(answer ? answerToEvent(answer) : APPROVED, undefined, "approval-link"), undefined, linked.pauseId);
            return approvalPage(runId, url, "work" in outcome ? `Thanks. The run continues with “${answer}”.` : "This step was already answered.");
          }
        }

        // For load balancers and hosts' health checks: no token, and nothing about the pipelines.
        // `version` and `build` let a host tell whether the process it reached is the one it just deployed.
        if (path === "/healthz" && req.method === "GET") return json({ ok: true, version: pkg.version, startedAt, ...(build ? { build } : {}), ...(options.project ? { project: options.project } : {}), ...(options.dryRun ? { dryRun: true } : {}) });

        if (path === "/slack/actions" && req.method === "POST") return slackAction(req);

        const hook = path.match(/^\/hooks\/(.+)$/);
        if (hook && req.method === "POST") {
          const target = webhooks.get(hook[1]!.replace(/\/+$/, ""));
          if (!target) return json({ error: "Unknown webhook" }, 404);
          const bytes = new Uint8Array(await req.arrayBuffer());
          const raw = new TextDecoder().decode(bytes);
          const form = /^application\/x-www-form-urlencoded\b/i.test(req.headers.get("content-type") ?? "");
          if (target.twilio) {
            // Twilio signs the address it called (the public one, behind a proxy) and the form fields.
            if (!form) return json({ error: "A Twilio webhook takes Twilio's form posts" }, 400);
            const called = options.publicUrl ? `${options.publicUrl.replace(/\/+$/, "")}${url.pathname}${url.search}` : req.url;
            if (!safeEqual(req.headers.get("x-twilio-signature") ?? "", twilioSignature(target.twilio, called, new URLSearchParams(raw)))) return json({ error: "Bad Twilio signature" }, 401);
            let message;
            try {
              message = await incomingText(new URLSearchParams(raw), { token: target.twilio, fetch: options.fetch ?? fetch });
            } catch (err) {
              return json({ error: `Couldn't fetch the message's pictures: ${err instanceof Error ? err.message : String(err)}` }, 502);
            }
            const sid = message.twilio.MessageSid;
            const begun = startOnce(target.pipeline, argsFromBody(entry(target.pipeline).decl, message), `text from ${message.from || "Twilio"} (/hooks/${hook[1]})`, { idempotencyKey: sid ? `sms:${sid}` : undefined });
            let reply: string | undefined;
            if (target.reply && !begun.duplicate) {
              const done = await Promise.race([settled(begun.runId), Bun.sleep(10_000).then(() => undefined)]);
              if (done?.status === "completed" && typeof done.output === "string" && done.output.trim()) reply = done.output.trim();
            }
            return new Response(twiml(reply), { headers: { "Content-Type": "text/xml; charset=utf-8" } });
          }
          if (target.secret) {
            const ghSig = req.headers.get("x-hub-signature-256");
            const given = req.headers.get("x-halo-secret");
            // ?secret= only where the config allows it: a secret in the URL ends up in logs and proxies.
            if (!ghSig && given === null && url.searchParams.has("secret") && !target.secretInQuery) {
              return json({ error: `Send the webhook secret in the x-halo-secret header, not ?secret= (or set "secretInQuery": true on /hooks/${hook[1]} for a sender that can only use the URL)` }, 401);
            }
            const ok = ghSig
              ? safeEqual(ghSig, `sha256=${createHmac("sha256", target.secret).update(raw).digest("hex")}`)
              : safeEqual(given ?? (target.secretInQuery ? url.searchParams.get("secret") : null) ?? "", target.secret);
            if (!ok) return json({ error: "Bad webhook secret or signature" }, 401);
          } else {
            // With no secret, at least keep other sites' pages (through the user's browser) out:
            // browsers send their Origin, and on loopback a foreign Host means DNS rebinding.
            // Senders reaching a public address use its name, which may not be publicUrl's.
            const refused = foreign(req, url, LOOPBACK.has(host));
            if (refused) return json({ error: refused }, 403);
          }
          let body: unknown;
          let messageId: string | undefined;
          if (/^message\/rfc822\b/i.test(req.headers.get("content-type") ?? "")) {
            // A whole email, as a mail route (Cloudflare Email Routing, a mail server's pipe) hands it over.
            const mail = mailFromRaw(bytes, { from: req.headers.get("x-envelope-from") ?? undefined, to: req.headers.get("x-envelope-to") ?? undefined });
            if (!mail.from && !mail.subject && !mail.text) return json({ error: "That is not an email message" }, 400);
            body = mail;
            // The same message delivered twice is one run.
            messageId = mail.messageId;
          } else if (form) {
            // A form post: its fields as an object (a field sent more than once, as a list).
            const fields: Record<string, string | string[]> = {};
            for (const [k, v] of new URLSearchParams(raw)) fields[k] = k in fields ? [fields[k]!, v].flat() : v;
            body = fields;
          } else {
            try {
              body = raw.trim() ? JSON.parse(raw) : undefined;
            } catch {
              return json({ error: "Webhook body must be JSON, a form post, or an email (message/rfc822)" }, 400);
            }
          }
          const begun = startOnce(target.pipeline, argsFromBody(entry(target.pipeline).decl, body), `webhook /hooks/${hook[1]}`, { idempotencyKey: req.headers.get("idempotency-key") || (messageId ? `mail:${messageId}`.slice(0, 255) : undefined) });
          return json({ runId: begun.runId, status: "running", ...(begun.duplicate ? { duplicate: true } : {}) }, 202);
        }

        if (served && (path === "/mcp" || path.startsWith("/api/"))) {
          const handled = await packageRequest(req, url, path);
          if (handled) return handled;
        }

        // What this instance offers other Halo instances (not under /api: it is where they look first).
        if (path === MANIFEST_PATH && req.method === "GET" && !served) return manifestRoute(req, url);

        // A2A: the card is public (it says as little as the operator allows); /a2a takes the same tokens as the API.
        if (a2a && path === AGENT_CARD_PATH && req.method === "GET") {
          const refusedCard = crossSite(req, url);
          return refusedCard ? json({ error: refusedCard }, 403) : a2a.card(req);
        }
        if (a2a && path === A2A_PATH) {
          const refusedA2a = crossSite(req, url);
          if (refusedA2a) return json({ error: refusedA2a }, 403);
          const a2aCaller = identify(req);
          if (!a2aCaller) return json({ error: NO_TOKEN }, 401, { "WWW-Authenticate": "Bearer" });
          if (a2aCaller.peer && !peerMay(req.method, path)) return json({ error: "Peers can't use this endpoint", code: "peer_forbidden" }, 403);
          if (req.method !== "POST") return json({ error: "A2A is JSON-RPC: POST a request here" }, 405, { Allow: "POST" });
          // A blocking call or a stream may go quiet for a while: Bun's default (10 s) would cut it.
          srv.timeout(req, 255);
          return a2a.handle(req, a2aCaller);
        }

        // Pipelines as MCP tools, for Claude, Cursor, and other agents. Same token as the API.
        if (path === "/mcp" && options.mcp !== false) {
          // The same checks as /api: no other site's pages (DNS rebinding, cross-site posts), then the token.
          const refusedMcp = crossSite(req, url);
          if (refusedMcp) return json({ error: refusedMcp }, 403);
          const mcpCaller = identify(req);
          if (!mcpCaller) return json({ error: NO_TOKEN }, 401);
          // A user's MCP calls start runs that are theirs (the operator's token stays "owner", as before).
          return mcp.handleHttp(req, mcpCaller.owner === "operator" ? "owner" : mcpCaller.owner);
        }

        if (!path.startsWith("/api/")) return new Response("Not found", { status: 404 });
        const refused = crossSite(req, url);
        if (refused) return json({ error: refused }, 403);
        const caller = identify(req);
        if (!caller) return json({ error: NO_TOKEN }, 401);
        // A peer is another instance, not a person: no run's prompts or outputs, and no answering of approvals.
        if (caller.peer && !peerMay(req.method, path)) return json({ error: "Peers can't use this endpoint", code: "peer_forbidden" }, 403);

        if (path === "/api/health") return json({ ok: true, pipelines: entries.size });

        // Who this is, for Studio: their name and whether they see everyone's runs.
        if (path === "/api/me" && req.method === "GET") return json({ owner: caller.owner, admin: caller.admin, ...(caller.user ? { user: caller.user } : {}), ...(caller.peer ? { peer: caller.peer } : {}), users: users.size > 0 });

        const blob = path.match(/^\/api\/blobs\/([0-9a-f]{64})$/);
        if (blob && req.method === "GET") return blobResponse(blob[1]!);

        if (path === "/api/evolve" || path.startsWith("/api/evolve/")) {
          // Evolve runs any pipeline on recorded traffic (everyone's): for admins.
          if (!caller.admin) return json({ error: "Evolve is for admins: it runs pipelines on everyone's recorded runs" }, 403);
          const handled = await evolveRoutes(req, path, readJson);
          if (handled) return handled;
        }

        if (path === "/api/pipelines" && req.method === "GET") {
          return json(
            [...entries.values()]
              .filter((e) => visibleTo(caller, e.name))
              .map((e) => ({
                name: e.name,
                file: e.file,
                params: e.decl.params,
                returnType: e.decl.returnType,
                // A peer isn't told how this instance triggers its own pipelines.
                schedules: caller.peer ? [] : scheduleInfo().filter((s) => s.pipeline === e.name),
                webhooks: caller.peer ? [] : [...webhooks].filter(([, w]) => w.pipeline === e.name).map(([p]) => `/hooks/${p}`),
              })),
          );
        }

        const planOf = path.match(/^\/api\/pipelines\/(\w+)\/plan$/);
        if (planOf && req.method === "GET") {
          if (!visibleTo(caller, planOf[1]!)) return NOT_AVAILABLE();
          const m = manifestEntry(entries.get(planOf[1]!)!);
          return json(m, 200, identityHeaders(m));
        }

        const startRun = path.match(/^\/api\/pipelines\/([\w]+)\/runs$/);
        if (startRun && req.method === "POST") {
          // A peer is told nothing about a pipeline it may not call, not even whether it exists.
          if (caller.peer && !visibleTo(caller, startRun[1]!)) return NOT_AVAILABLE();
          const gate = callGate(entry(startRun[1]!), req);
          if (gate instanceof Response) return gate;
          const multipart = (req.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data");
          const body = (multipart ? await uploadBody(req, startRun[1]!) : ((await readJson(req)) ?? {})) as { args?: Record<string, unknown>; wait?: boolean; idempotencyKey?: string; dryRun?: boolean };
          const dryRun = body.dryRun === true || /^(1|true)$/i.test(req.headers.get("halo-dry-run") ?? "");
          const who = caller.user ? `API (${caller.user})` : caller.peer ? `API (peer ${caller.peer})` : "API";
          const { runId, duplicate } = startOnce(startRun[1]!, body.args ?? {}, who, { idempotencyKey: req.headers.get("idempotency-key") ?? body.idempotencyKey, dryRun, owner: caller.owner, ...gate });
          const extra = { ...(duplicate ? { duplicate: true } : {}), ...(dryRun || options.dryRun ? { dryRun: true } : {}) };
          const headers = identityHeaders(manifestEntry(entry(startRun[1]!)));
          if (!body.wait) return json({ runId, status: inflight.has(runId) ? "running" : (recent.get(runId)?.status ?? "running"), ...extra }, 202, headers);
          const result = await settled(runId);
          // A paused run says what it waits for, and where this instance's people can answer it. A peer is not given the link:
          // it lets whoever opens it answer the pause, and the answer belongs to this instance's own people (who are told in their own channel).
          const paused = result?.status === "paused" ? { waitingFor: result.context.meta.paused?.waitingFor, ...(caller.peer ? {} : { approveUrl: await approvalUrl(runId) }) } : {};
          return json(result ? { runId, status: result.status, output: await outputFor(caller, result.output), cost: result.context.meta.cost, ...paused, ...extra } : { runId, status: "error", error: failures.get(runId), ...extra }, 200, headers);
        }

        // `running` says this server is working on it now; a run with no end and no `running` was started elsewhere (the CLI) or cut short.
        // A user sees their own runs; an admin (and the operator) everyone's.
        if (path === "/api/runs" && req.method === "GET") return json(telemetry.listRuns(Number(url.searchParams.get("limit") ?? 50), caller.admin ? undefined : caller.owner).map((r) => ({ ...r, running: inflight.has(r.run_id) })));

        // Everything below is about one run: only its owner, or an admin, sees it or acts on it.
        const about = path.match(/^\/api\/runs\/([\w-]+)(?:\/|$)/)?.[1];
        const ownerOfRun = about ? await runOwner(about) : undefined;
        if (about && !mayAct(caller, ownerOfRun)) return req.method === "GET" ? json({ error: "No such run" }, 404) : json({ error: NOT_YOURS }, 403);

        const run = path.match(/^\/api\/runs\/([\w-]+)$/);
        if (run && req.method === "GET") {
          const runId = run[1]!;
          const snap = await runStore.load(runId);
          const branch = snap ? branchAsking(snap) : undefined;
          const paused = snap?.waitingFor
            ? {
                waitingFor: snap.waitingFor,
                message: snap.meta.paused?.message,
                stage: snap.nextStage,
                ...(snap.meta.paused?.id ? { pauseId: snap.meta.paused.id } : {}),
                ...(branch ? { branch } : {}),
                approveUrl: await approvalUrl(runId),
                ...(waitingConnection(snap) ? { connection: waitingConnection(snap), connectUrl: await connectUrl(runId, caller) } : {}),
              }
            : undefined;
          const events = telemetry.run(runId);
          const pipeline = events.find((r) => r.type === "stream_start")?.stage as string | undefined;
          return json({ runId, running: inflight.has(runId), ...(ownerOfRun ? { owner: ownerOfRun } : {}), paused, controls: await controlsFor(runId, pipeline), events });
        }

        // A run's state without its events (what a calling instance polls).
        const resultOf = path.match(/^\/api\/runs\/([\w-]+)\/result$/);
        if (resultOf && req.method === "GET") {
          const state = await runState(resultOf[1]!, caller);
          if (!state) return json({ error: "No such run" }, 404);
          // The approval link answers the pause for whoever opens it: never for a peer (see the start response).
          if (caller.peer && "paused" in state) {
            const { approveUrl: _link, ...pause } = state.paused;
            return json({ ...state, paused: pause });
          }
          return json(state);
        }

        const control = path.match(/^\/api\/runs\/([\w-]+)\/(stop|budget|resume|rewind|steps)$/);
        if (control) {
          const runId = control[1]!;
          const action = control[2]!;
          if (action === "steps" && req.method === "GET") {
            const cp = checkpointOf(runId);
            if (!cp || !existsSync(stepsPathFor(cp))) return json({ error: "This run has no step history: only pipelines with @checkpoint keep one" }, 404);
            const steps = await readSteps(stepsPathFor(cp));
            return json({ runId, steps: steps.map((st) => ({ step: st.step, stage: st.stage, label: st.label, at: st.at, cost: st.cost, tokens: st.tokens, ...(st.halted ? { halted: true } : {}) })) });
          }
          if (req.method !== "POST") return json({ error: "Not found" }, 404);
          const body = ((await readJson(req)) ?? {}) as { reason?: string; add?: unknown; addBudget?: unknown; step?: unknown; wait?: boolean };

          if (action === "stop") {
            const rt = runningIn(runId);
            if (!rt) {
              const snap = await runStore.load(runId);
              return json({ error: snap?.waitingFor ? "This run is waiting for an answer, not running: reject it to end it" : "This run isn't running on this server" }, 409);
            }
            const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 200) : "Stopped from the API";
            rt.stop(runId, reason);
            logger.log(`[halo] run ${runId.slice(0, 8)} stopped: ${reason}`);
            await settled(runId);
            return json({ runId, status: "stopped", resumable: !!checkpointOf(runId) });
          }

          if (action === "budget") {
            const add = positiveUsd(body.add, "add");
            if (add === undefined) throw new ServeError('Send {"add": <USD>} to raise the run\'s budget');
            // One at a time with answers: a paused run that an answer claims meanwhile is raised as a running one.
            return exclusive(runId, async () => {
              const rt = runningIn(runId);
              if (rt) {
                const added = rt.extendBudget(runId, add)!;
                logger.log(`[halo] run ${runId.slice(0, 8)}: budget raised by $${add.toFixed(2)} ($${added.toFixed(2)} added in all)`);
                return json({ runId, added, spent: rt.liveRun(runId)?.cost ?? null });
              }
              // A paused run keeps the extension in its saved state, for when it is answered.
              const snap = await runStore.load(runId);
              if (snap?.waitingFor) {
                snap.meta.budgetAdded = (snap.meta.budgetAdded ?? 0) + add;
                await runStore.save(runId, snap);
                logger.log(`[halo] run ${runId.slice(0, 8)} (paused): budget raised by $${add.toFixed(2)}`);
                return json({ runId, added: snap.meta.budgetAdded, spent: snap.meta.cost });
              }
              return json({ error: checkpointOf(runId) ? "This run isn't running: resume it with addBudget to raise its budget" : "This run isn't running on this server" }, 409);
            });
          }

          // resume and rewind both start from the run's @checkpoint.
          if (runningIn(runId) || inflight.has(runId)) return json({ error: "This run is still running" }, 409);
          const cp = checkpointOf(runId);
          if (!cp) return json({ error: "This run has no checkpoint to continue from: only pipelines with @checkpoint can be resumed or rewound" }, 409);
          const snap = await readSnapshot(cp);
          if (!snap) return json({ error: "This run's checkpoint couldn't be read" }, 409);
          const e = entries.get(snap.pipeline);
          if (!e) return json({ error: `This run is of ${snap.pipeline}, which this server doesn't serve` }, 409);
          const addBudget = positiveUsd(body.addBudget, "addBudget");
          const rt = runtimeFor(e, snap.meta.dryRun);

          if (action === "resume") {
            if ((await runStore.load(runId))?.waitingFor) return json({ error: "This run is waiting for an answer: answer it with /signal" }, 409);
            if (endOf(runId)?.status === "completed") return json({ error: "This run completed. Rewind it to a step to run from there again" }, 409);
            logger.log(`[halo] ${snap.pipeline} resumed from its checkpoint (run ${runId.slice(0, 8)})${addBudget ? ` with $${addBudget.toFixed(2)} more budget` : ""}`);
            const p = track(runId, snap.pipeline, rt.resume(cp, { addBudget }));
            if (!body.wait) return json({ runId, status: "running" }, 202);
            const r = await p;
            return json(r ? { runId, status: r.status, output: linkMedia(r.output), cost: r.context.meta.cost } : { runId, status: "error", error: failures.get(runId) });
          }

          // rewind: a new run from an earlier step.
          const step = Number(body.step);
          if (!Number.isInteger(step) || step < 1) throw new ServeError('Send {"step": <n>}: the step to continue from (GET /api/runs/<id>/steps lists them)');
          const steps = existsSync(stepsPathFor(cp)) ? await readSteps(stepsPathFor(cp)) : [];
          if (!steps.some((st) => st.step === step)) return json({ error: `This run has no step ${step}` }, 400);
          const newId = crypto.randomUUID();
          logger.log(`[halo] ${snap.pipeline} rewound to step ${step} of run ${runId.slice(0, 8)} (run ${newId.slice(0, 8)})`);
          const p = track(newId, snap.pipeline, rt.rewind(cp, step, { runId: newId, addBudget }));
          if (!body.wait) return json({ runId: newId, rewoundFrom: { runId, step }, status: "running" }, 202);
          const r = await p;
          return json(r ? { runId: newId, rewoundFrom: { runId, step }, status: r.status, output: linkMedia(r.output), cost: r.context.meta.cost } : { runId: newId, rewoundFrom: { runId, step }, status: "error", error: failures.get(newId) });
        }

        const signal = path.match(/^\/api\/runs\/([\w-]+)\/signal$/);
        if (signal && req.method === "POST") {
          const body = ((await readJson(req)) ?? {}) as { event?: string; payload?: unknown; answer?: string; wait?: boolean; pauseId?: unknown };
          if (body.pauseId !== undefined && typeof body.pauseId !== "string") throw new ServeError("pauseId must be the string GET /api/runs/<id> gives as paused.pauseId");
          const snap = await runStore.load(signal[1]!);
          if (snap?.waitingFor === "approval") {
            // Branches waiting in a fan-out or each are asked one at a time, each with a new pause: an
            // answer without the pause it is for could land on whichever branch is asking by then.
            const branch = branchAsking(snap);
            if (body.pauseId === undefined && branch && branch.kind !== "branch") {
              return json({ error: "Branches of this run's stage wait for approval one at a time: send the pauseId of the one you are answering (GET /api/runs/<id> gives it as paused.pauseId)" }, 409);
            }
            // A tool call runs only on a person's answer, never on a request that says nothing.
            if (blankAnswer(body.payload) && blankAnswer(body.answer)) throw new ServeError(APPROVAL_FORMS);
          }
          const payload = body.payload !== undefined ? body.payload : body.answer !== undefined ? answerToEvent(body.answer) : APPROVED;
          const outcome = await resume(signal[1]!, answeredBy(payload, caller.user ?? "operator", "api"), body.event, body.pauseId);
          if (!("work" in outcome)) return json({ error: outcome.error }, outcome.status);
          if (!body.wait) return json({ runId: signal[1], status: "running" }, 202);
          const result = await outcome.work;
          return json(result ? { runId: signal[1], status: result.status, output: result.output } : { runId: signal[1], status: "error" });
        }

        return json({ error: "Not found" }, 404);
      } catch (err) {
        if (err instanceof ServeError) return json({ error: err.message }, 400);
        logger.error(`[halo] ${req.method} ${path} failed:`, err);
        return json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    },
  });
  bound.port = server.port;

  baseUrl = `http://${host.includes(":") ? `[${host}]` : host}:${server.port}`;
  if (!options.publicUrl && (host === "0.0.0.0" || host === "::")) {
    logger.warn(`Approval links will point at ${baseUrl}, which people can't open. Set HALO_PUBLIC_URL (or publicUrl in halo.json) to the address they reach this server at.`);
  }

  // Check schedules now (to catch up after a restart), then at the top of every minute.
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (options.scheduler !== false && schedules.length) {
    tick();
    const arm = () => {
      timer = setTimeout(() => {
        tick();
        arm();
      }, 60_000 - (Date.now() % 60_000) + 50);
    };
    arm();
  }

  // ── Runs cut short last time ──
  const MAX_RESUMES = 3;
  const resumed: string[] = [];
  if (progressStore) {
    const dir = join(stateDir, "running");
    const ids = existsSync(dir) ? readdirSync(dir).filter((f) => /^[\w-]+\.json$/.test(f)).map((f) => f.slice(0, -5)) : [];
    for (const runId of ids) {
      // Claimed, so two servers on one state folder don't both pick it up.
      const snap = await progressStore.take(runId);
      if (!snap) continue;
      await progressStore.finished(runId);
      const e = entries.get(snap.pipeline);
      const tries = snap.meta.resumes ?? 0;
      const giveUp = !e ? `its pipeline ${snap.pipeline} is no longer served` : tries >= MAX_RESUMES ? `it was picked up ${tries} times already and the server stopped each time` : undefined;
      if (giveUp) {
        logger.warn(`[halo] Run ${runId.slice(0, 8)} (${snap.pipeline}) was cut short and is not continued: ${giveUp}`);
        telemetry.handler({ type: "run", pipeline: snap.pipeline, runId, status: "error", error: `Cut short by a restart and not continued: ${giveUp}` });
        callback({ type: "run.failed", runId, pipeline: snap.pipeline, status: "failed", error: `Cut short by a restart and not continued: ${giveUp}`, idempotencyKey: snap.meta.idempotencyKey, dryRun: snap.meta.dryRun });
        continue;
      }
      const stage = snap.nextStage;
      logger.log(`[halo] ${snap.pipeline} was cut short; continuing at stage ${stage} (run ${runId.slice(0, 8)})`);
      started.set(runId, { idempotencyKey: snap.meta.idempotencyKey, dryRun: snap.meta.dryRun });
      const rec = recordingsDir && !snap.meta.dryRun ? new Recorder(recordingsDir, runId) : undefined;
      const work = () => runtimeFor(e!, snap.meta.dryRun).continueRun(snap);
      track(runId, snap.pipeline, rec ? ended(rec, recording.run(rec, work)) : work());
      resumed.push(runId);
    }
  }
  mirror?.start();

  const watchTimers = options.scheduler === false ? [] : watches.map((w) => setInterval(() => void checkWatch(w), w.every));
  if (options.scheduler !== false) void checkWatches();

  return {
    url: baseUrl,
    port: server.port!,
    pipelines: [...entries.keys()],
    tick,
    schedules: scheduleInfo,
    checkWatches,
    start,
    settled,
    approvalUrl,
    resumed,
    usage: (since = 0) => usage?.byKey(since) ?? [],
    async stop() {
      clearTimeout(timer);
      for (const t of watchTimers) clearInterval(t);
      if (lockHeldBy === lockOwner) {
        try {
          if (JSON.parse(readFileSync(lockFile, "utf8")).owner === lockOwner) rmSync(lockFile);
        } catch {}
      }
      a2a?.close();
      await server.stop(true);
      await Promise.allSettled([...inflight.values()]);
      a2aTasks?.flush();
      // Callbacks for what just ended get one try each; a retry that is waiting gives up.
      stopping = true;
      await Promise.race([Promise.allSettled([...deliveries]), new Promise((r) => setTimeout(r, 5_000))]);
      await Promise.all(runtimes.map((r) => r.close()));
      telemetry.close();
      usage?.close();
      // Last, with every database closed: the copy the next server starts from.
      await mirror?.stop();
    },
  };
}

/**
 * The address a hosting platform gives this app, from the variables it sets, for approval
 * links when neither publicUrl nor HALO_PUBLIC_URL says. Render gives a URL, Railway a
 * domain, and Fly the app's name (served at <name>.fly.dev).
 */
export function platformPublicUrl(env: Record<string, string | undefined>): string | undefined {
  if (env.RENDER_EXTERNAL_URL) return env.RENDER_EXTERNAL_URL;
  if (env.RAILWAY_PUBLIC_DOMAIN) return `https://${env.RAILWAY_PUBLIC_DOMAIN}`;
  if (env.FLY_APP_NAME) return `https://${env.FLY_APP_NAME}.fly.dev`;
  return undefined;
}

/**
 * Where `halo serve` listens, from (highest first) its flags, the environment, and halo.json.
 *
 * Hosting platforms (Render, Railway, Heroku, Cloud Run, Fly, ...) say which port to use in
 * PORT and expect the app on every interface. So PORT wins over halo.json's port, and when
 * it's set and nothing names a host, Halo listens on 0.0.0.0, which still needs a token.
 * HALO_HOST names the interface explicitly.
 */
export function listenAddress(
  flags: { port?: string; host?: string },
  config: Pick<ServeConfig, "port" | "host">,
  env: Record<string, string | undefined>,
): { port?: number; host?: string; from?: string } {
  const portFromEnv = env.PORT?.trim() || undefined;
  const raw = flags.port ?? portFromEnv ?? (config.port !== undefined ? String(config.port) : undefined);
  let port: number | undefined;
  if (raw !== undefined) {
    port = Number(raw);
    if (!/^\d+$/.test(raw.trim()) || port > 65535) {
      throw new ServeError(`${flags.port !== undefined ? "--port" : raw === portFromEnv ? "PORT" : "halo.json port"} must be a port number from 0 to 65535, not "${raw}"`);
    }
  }
  const hostFromEnv = env.HALO_HOST?.trim() || undefined;
  let host = flags.host ?? hostFromEnv ?? config.host;
  let from: string | undefined;
  if (host === undefined && flags.port === undefined && portFromEnv !== undefined) {
    host = "0.0.0.0";
    from = "PORT";
  }
  return { port, host, from };
}

export async function loadServeConfig(path?: string): Promise<ServeConfig> {
  const file = path ?? (existsSync("halo.json") ? "halo.json" : undefined);
  if (!file) return {};
  if (!existsSync(file)) throw new ServeError(`Config not found: ${file}`);
  try {
    return (await Bun.file(file).json()) as ServeConfig;
  } catch (err) {
    throw new ServeError(`${file} is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
}
