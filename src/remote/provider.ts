/**
 * The `Halo` tool provider: calls a pipeline on another Halo instance (proposals/halo-discovery.md).
 *
 *   tool Finance : Halo(remote: "finance")                  // a name halo.json `remotes` resolves per environment
 *   tool Legal   : Halo(url: Env.LEGAL_URL, apiKey: Env.LEGAL_PEER_TOKEN, pipelines: ["CheckClause"], maxCost: 0.5)
 *
 * A method is one of the remote's pipelines. Its parameters, effects and worst-case cost come from
 * the pin in halo.lock (`halo remote lock`), so `halo plan` and `halo validate` never ask the
 * network, and a change on the other side is refused before the remote runs anything (the
 * `Halo-Expect-*` headers). A call is the HTTP protocol in types.ts: start a run (idempotent), then
 * poll its result.
 *
 * A remote run that stops for a person is answered by the *remote's* people. The call keeps polling
 * for `hold_ms`; after that it pauses this run through services.approve(), with the remote run's id
 * in the key. Answering approve means "look again". Because the start is idempotent (the same
 * Idempotency-Key gives the same run id, `duplicate: true`), the stage that runs again when this
 * run resumes simply attaches to the same remote run, and never starts a second one.
 */

import { HaloError, HttpError } from "../runtime/errors.js";
import { inlineToBytes, mapMedia, mediaLabel } from "../runtime/media.js";
import type { JsonSchema, ProviderInfo, ToolCall, ToolEffect, ToolMethod, ToolProvider, ToolServices } from "../runtime/tools.js";
import { isApproval } from "../runtime/values.js";
import { haloTypeToJsonSchema } from "../serve/mcp-server.js";
import { formatChain, hop } from "./digest.js";
import { manifestProblem } from "./manifest.js";
import { envValue } from "./project.js";
import { EFFECT_RANK, H, MANIFEST_PATH, remoteKey, type Manifest, type ManifestPipeline, type ManifestPlan, type PinnedPipeline, type RemoteEffect, type RemotePin, type RemotesConfig, type RemotesLock } from "./types.js";

/** The provider's name in a `tool X : Halo(...)` declaration. */
export const HALO_PROVIDER = "Halo";

export interface RemoteProviderOptions {
  /** The pins in halo.lock (`remotes`), read each time they are used so a new pin shows without a restart. */
  lock?: () => RemotesLock | undefined;
  /** halo.json `remotes`: logical names by environment. */
  remotes?: RemotesConfig;
  /** The environment this instance runs in ("prod", "staging"). */
  environment?: string;
  /** Environment variables, for `Env.NAME` tokens. */
  env?: Record<string, string | undefined>;
}


const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_MS = 600_000;
const DEFAULT_HOLD_MS = 120_000;
const DEFAULT_POLL_MS = 1000;
const MAX_POLL_MS = 5000;
const STOP_TIMEOUT_MS = 5000;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

type Config = (name: string | number) => unknown;

interface Settings {
  url?: string;
  remote?: string;
  apiKey?: string;
  pipelines?: string[];
  maxCost?: number;
  timeoutMs: number;
  maxMs: number;
  holdMs: number;
  pollMs: number;
  pin: boolean;
  insecure: boolean;
}

const configError = (tool: string, message: string): never => {
  throw new HaloError(`Tool "${tool}": ${message}`, { code: "TOOL_CONFIG" });
};

function settingsOf(tool: string, config: Config): Settings {
  const bad = (message: string) => configError(tool, message);
  const first = config(0);
  const named = config("url");
  if (named !== undefined && first !== undefined) bad(`Halo takes its address once: either as the first argument or as url:`);
  const url = named ?? first;
  const remote = config("remote");
  if (url !== undefined && remote !== undefined) bad(`Halo takes url: or remote:, not both`);
  if (url === undefined && remote === undefined) bad(`Halo needs an instance: remote: "finance" (a name from halo.json remotes) or url: "https://finance.corp.example"`);
  if (url !== undefined && (typeof url !== "string" || !url.trim())) bad(`url: must be an address like "https://finance.corp.example"`);
  if (remote !== undefined && (typeof remote !== "string" || !remote.trim())) bad(`remote: must be a name from halo.json remotes, like "finance"`);
  // hold_ms: 0 pauses this run at once; maxCost: 0 accepts only pipelines that cost nothing. The rest must be above 0.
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
  const list = config("pipelines");
  const pipelines = list === undefined || list === null ? undefined : Array.isArray(list) ? list : [list];
  if (pipelines && !pipelines.every((p) => typeof p === "string" && p)) bad(`pipelines: lists pipeline names in quotes, like pipelines: ["CheckClause"]`);
  const apiKey = config("apiKey");
  if (apiKey !== undefined && apiKey !== null && typeof apiKey !== "string") bad(`apiKey: must be a token, usually apiKey: Env.NAME`);
  const maxCost = number("maxCost");
  return {
    ...(typeof url === "string" ? { url: url.trim() } : {}),
    ...(typeof remote === "string" ? { remote: remote.trim() } : {}),
    ...(typeof apiKey === "string" && apiKey ? { apiKey } : {}),
    ...(pipelines ? { pipelines: pipelines as string[] } : {}),
    ...(maxCost !== undefined ? { maxCost } : {}),
    timeoutMs: number("timeout_ms", DEFAULT_TIMEOUT_MS)!,
    maxMs: number("max_ms", DEFAULT_MAX_MS)!,
    holdMs: number("hold_ms", DEFAULT_HOLD_MS)!,
    pollMs: number("poll_ms", DEFAULT_POLL_MS)!,
    pin: flag("pin", true),
    insecure: flag("insecure", false),
  };
}

/** Why an address can't be called (or undefined): not http(s), carries a password, or sends the token in the clear. */
export function urlProblem(url: string, insecure = false): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `"${url}" isn't a web address`;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return `${url} must start with https://`;
  if (u.username || u.password) return `${u.origin} has a user name or password in it; give the token as apiKey: or in halo.json remotes`;
  if (u.protocol === "http:" && !LOOPBACK.has(u.hostname) && !insecure) return `${u.origin} is plain http, which would send the token in the clear: use https (insecure: true allows http on a network you trust)`;
  return undefined;
}

/** The key a declaration is pinned under: the logical name, else the address (with `Env.NAME` read from the environment). */
function keyOf(s: Settings, env: Record<string, string | undefined>): string {
  return s.remote !== undefined ? remoteKey({ remote: s.remote }) : remoteKey({ url: envValue(s.url, env) });
}

interface Target {
  key: string;
  url: string;
  token?: string;
  /** The variable the token is read from, for the message when it is missing. */
  tokenName?: string;
}

/** Where a declaration's calls go, in the environment this instance runs in. A staging instance never resolves a production peer. */
function targetOf(tool: ToolCall["tool"], s: Settings, options: RemoteProviderOptions, env: Record<string, string | undefined>): Target {
  const key = keyOf(s, env);
  let url: string;
  let token: string | undefined = s.apiKey;
  let tokenName = envName(tool.argList.find((a) => a.name === "apiKey")?.value);
  let insecure = s.insecure;
  if (s.remote !== undefined) {
    const entries = options.remotes?.[s.remote];
    const environment = options.environment;
    if (!entries) {
      const known = Object.keys(options.remotes ?? {});
      configError(tool.name, `remote "${s.remote}" isn't in halo.json remotes (${known.length ? `it has ${known.join(", ")}` : "it has none"}); \`halo remote add ${s.remote}\` adds it`);
    }
    const endpoint = entries![environment ?? ""];
    if (!endpoint) {
      configError(tool.name, `${s.remote} has ${Object.keys(entries!).join(", ") || "no environments"}; this instance runs in ${environment ?? "no environment"}: set HALO_ENV or halo.json "environment"${environment ? `, or add remotes.${s.remote}.${environment}` : ""}`);
    }
    url = endpoint!.url;
    insecure ||= endpoint!.insecure === true;
    if (token === undefined && endpoint!.token) {
      token = envValue(endpoint!.token, env);
      tokenName = envName({ kind: "string", value: endpoint!.token }) ?? tokenName;
    }
  } else {
    url = envValue(s.url, env) ?? "";
    if (!url) configError(tool.name, `url: ${s.url} has no value; set ${envName({ kind: "string", value: s.url! }) ?? "it"}`);
  }
  url = url.trim().replace(/\/+$/, "");
  const problem = urlProblem(url, insecure);
  if (problem) configError(tool.name, problem);
  return { key, url, ...(token ? { token } : {}), ...(tokenName ? { tokenName } : {}) };
}

function envName(value: { kind: string; value?: unknown; path?: string[] } | undefined): string | undefined {
  if (value?.kind === "ref" && value.path?.[0] === "Env") return value.path[1];
  if (value?.kind === "string" && typeof value.value === "string") return /^Env\.([A-Za-z_]\w*)$/.exec(value.value.trim())?.[1];
  return undefined;
}

const unpinned = (tool: string): HaloError => new HaloError(`Tool "${tool}" isn't pinned: run \`halo remote lock\` (the pin in halo.lock is what its calls are typed and checked against)`, { code: "TOOL_CONFIG" });

// ── Methods ──

const short = (digest: string | undefined) => (!digest ? "none" : digest.length > 19 ? `${digest.slice(0, 19)}…` : digest);
const money = (usd: number | null | undefined) => (usd === null || usd === undefined ? "unknown" : `$${usd >= 0.01 ? usd.toFixed(2) : usd.toFixed(4)}`);

/** What a remote pipeline can do, as the ToolEffect a policy checks: the highest reach in its plan; what it can't tell is treated as external. */
function effectOf(plan: ManifestPlan): ToolEffect {
  let top: RemoteEffect = "read";
  for (const e of plan.effects) if (EFFECT_RANK[e.effect] > EFFECT_RANK[top]) top = e.effect;
  return top === "unknown" ? "external" : top;
}

type Described = Pick<PinnedPipeline, "description" | "params" | "plan">;

function methodOf(name: string, p: Described, instance: string): ToolMethod {
  const properties: Record<string, JsonSchema> = {};
  for (const param of p.params) properties[param.name] = haloTypeToJsonSchema(param.type);
  return {
    name,
    description: p.description ?? `Runs ${name} on ${instance}`,
    params: { type: "object", properties, required: p.params.filter((param) => !/\?\s*$/.test(param.type)).map((param) => param.name) },
    effect: effectOf(p.plan),
    maxCost: p.plan.maxCost,
    pauses: p.plan.pauses,
  };
}

/** The pinned pipelines a declaration may call: all of them, or those its `pipelines:` names. */
function offered(pin: RemotePin, filter: string[] | undefined): Record<string, PinnedPipeline> {
  return Object.fromEntries(Object.entries(pin.pipelines).filter(([name]) => !filter || filter.includes(name)));
}

// ── The wire ──

interface Reply {
  status: number;
  json?: any;
  text: string;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      done();
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      done();
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

/** One request. Never follows a redirect (it would re-send the token somewhere else). Network trouble is retryable. */
async function send(fetchFn: typeof fetch, url: string, init: RequestInit, o: { signal?: AbortSignal; timeoutMs: number; label: string; token?: string }): Promise<Reply> {
  const timeout = AbortSignal.timeout(o.timeoutMs);
  const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
  const scrub = (text: string) => (o.token ? text.split(o.token).join("***") : text);
  let res: Response;
  let text: string;
  try {
    res = await fetchFn(url, { ...init, signal, redirect: "manual" });
    text = await res.text();
  } catch (err) {
    if (o.signal?.aborted) throw err;
    const why = timeout.aborted ? `didn't answer within ${o.timeoutMs}ms` : err instanceof Error ? err.message : String(err);
    throw new HaloError(scrub(`${o.label}: can't reach ${new URL(url).origin}: ${why}`), { code: "HTTP_ERROR", retryable: true, cause: err });
  }
  if (res.status >= 300 && res.status < 400) {
    const to = res.headers.get("location");
    throw new HaloError(scrub(`${o.label}: ${new URL(url).origin} answered a redirect (${res.status}${to ? ` to ${to}` : ""}); Halo calls don't follow redirects, so the token isn't sent anywhere else. Fix the address in halo.json remotes or url:`), { code: "REMOTE_REDIRECT" });
  }
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {}
  return { status: res.status, json: json && typeof json === "object" ? json : undefined, text };
}

const said = (r: Reply, scrub: (s: string) => string) => (r.json?.error ? `: ${scrub(String(r.json.error))}` : r.text ? `: ${scrub(r.text.slice(0, 300))}` : "");

/**
 * Fetch an instance's manifest (what its token may call). `token` may be missing: the instance
 * then shows only its public view, which has no pipelines, and this says so.
 */
export async function fetchManifest(url: string, token: string | undefined, o: { fetch?: typeof fetch; signal?: AbortSignal; timeoutMs?: number; insecure?: boolean } = {}): Promise<Manifest> {
  const base = url.trim().replace(/\/+$/, "");
  const problem = urlProblem(base, o.insecure);
  if (problem) throw new HaloError(problem, { code: "REMOTE_CONFIG" });
  const scrub = (s: string) => (token ? s.split(token).join("***") : s);
  const r = await send(o.fetch ?? fetch, `${base}${MANIFEST_PATH}`, { headers: { Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, { signal: o.signal, timeoutMs: o.timeoutMs ?? DEFAULT_TIMEOUT_MS, label: base, token });
  if (r.status === 401 || r.status === 403) throw new HaloError(`${base} refused the request (${r.status}): send a peer token for this instance${said(r, scrub)}`, { code: "REMOTE_AUTH" });
  if (r.status === 404) throw new HaloError(`${base} has no ${MANIFEST_PATH} (404): is it a Halo instance, with discovery turned on?`, { code: "REMOTE_NOT_FOUND" });
  if (r.status >= 500 || r.status === 429) throw new HttpError(`${base} answered ${r.status}${said(r, scrub)}`, r.status, r.text);
  if (r.status < 200 || r.status >= 300) throw new HaloError(`${base} answered ${r.status}${said(r, scrub)}`, { code: "REMOTE_MANIFEST" });
  if (!r.json) throw new HaloError(`${base}${MANIFEST_PATH} didn't answer JSON (is that address a Halo instance?)`, { code: "REMOTE_MANIFEST" });
  const bad = manifestProblem(r.json);
  if (bad) throw new HaloError(`${base}${MANIFEST_PATH} isn't a manifest this Halo can use: ${bad}`, { code: "REMOTE_MANIFEST" });
  return r.json as Manifest;
}

export function createRemoteProvider(options: RemoteProviderOptions = {}): { provider: ToolProvider; info: ProviderInfo } {
  const environ = () => options.env ?? Bun.env;
  const pins = () => options.lock?.() ?? {};

  const provider: ToolProvider = async (call: ToolCall, services: ToolServices) => {
    const tool = call.tool.name;
    const label = `${tool}.${call.method}`;
    const s = settingsOf(tool, call.config);
    const key = keyOf(s, environ());

    // What the caller pinned: the pipeline must be in it, and in the declaration's `pipelines:`.
    let pinned: PinnedPipeline | undefined;
    let instance = key;
    if (s.pin) {
      const pin = pins()[key];
      if (!pin) throw unpinned(tool);
      instance = pin.instance ?? key;
      const may = offered(pin, s.pipelines);
      pinned = may[call.method];
      if (!pinned) {
        const names = Object.keys(may);
        throw new HaloError(`${label}: ${instance} has no pipeline "${call.method}" pinned${s.pipelines ? ` that ${tool} may call (pipelines: ${s.pipelines.join(", ")})` : ""}; available: ${names.join(", ") || "none"}`, { code: "TOOL_METHOD" });
      }
    } else if (s.pipelines && !s.pipelines.includes(call.method)) {
      throw new HaloError(`${label}: ${tool} may only call ${s.pipelines.join(", ")} (pipelines:)`, { code: "TOOL_METHOD" });
    }

    // The most this call may cost, checked against the pin before anything is sent.
    if (pinned && s.maxCost !== undefined && (pinned.plan.maxCost === null || pinned.plan.maxCost > s.maxCost + 1e-9)) {
      throw new HaloError(`${label} ${pinned.plan.maxCost === null ? "has no known worst-case cost" : `could cost up to ${money(pinned.plan.maxCost)}`} on ${instance}, and ${tool} accepts at most ${money(s.maxCost)} (maxCost:). Raise maxCost:, or ask ${instance}'s owner for a cheaper pipeline`, { code: "REMOTE_COST" });
    }
    // A ceiling is the caller's own word (maxCost:). The pinned cost informs `halo plan`; it isn't a limit, or a longer prompt over there would refuse every call.
    const maxCost = s.maxCost;

    const target = targetOf(call.tool, s, options, environ());
    if (!target.token) throw new HaloError(`${label} needs a peer token for ${instance}: set ${target.tokenName ?? "apiKey:"} (or "token" in halo.json remotes)`, { code: "REMOTE_AUTH" });
    const token = target.token;
    services.oauth?.secret(target.tokenName ?? `${tool}.apiKey`, token);
    const scrub = (text: string) => text.split(token).join("***");
    const auth = { Authorization: `Bearer ${token}` };
    const deadline = Date.now() + s.maxMs;
    const budget = () => Math.max(1, Math.min(s.timeoutMs, deadline - Date.now()));
    const request = (path: string, init: RequestInit = {}, signal: AbortSignal | undefined = call.signal) => send(services.fetch, `${target.url}${path}`, init, { signal, timeoutMs: budget(), label, token });

    // The first parameter takes the value flowing in (or a lone positional value). An unpinned remote is asked for it.
    const firstParam = async (): Promise<string | undefined> => {
      if (pinned) return pinned.params[0]?.name;
      const r = await request(`/api/pipelines/${encodeURIComponent(call.method)}/plan`, { headers: auth });
      return r.status === 200 ? (r.json as ManifestPipeline | undefined)?.params?.[0]?.name : undefined;
    };
    const args = await argumentsOf(call, label, firstParam);
    const sent = await mapMedia(args, async (ref) => {
      if (!services.media) throw new HaloError(`${label}: this runtime can't read the files its runs hold, so ${mediaLabel(ref)} can't be sent`, { code: "TOOL_CONFIG" });
      return `data:${ref.type};base64,${Buffer.from(await services.media(ref)).toString("base64")}`;
    });

    const run = services.runInfo?.();
    const headers: Record<string, string> = {
      ...auth,
      "Content-Type": "application/json",
      "Idempotency-Key": call.idempotencyKey ?? crypto.randomUUID(),
      [H.callChain]: formatChain([...(run?.callChain ?? []), hop(run?.instance ?? "halo", run?.pipeline ?? "run")]),
    };
    if (run?.dryRun) headers["Halo-Dry-Run"] = "1";
    if (pinned) {
      headers[H.expectContract] = pinned.contract;
      headers[H.expectEffects] = pinned.effectsDigest;
    }
    if (maxCost !== undefined) headers[H.maxCost] = String(maxCost);
    if (run?.budgetLeft !== undefined) headers[H.budget] = String(run.budgetLeft);

    const started = await request(`/api/pipelines/${encodeURIComponent(call.method)}/runs`, { method: "POST", headers, body: JSON.stringify({ args: sent, wait: false }) });
    if (started.status < 200 || started.status >= 300) throw failed(started, { label, instance, scrub, pinned, key });
    const runId = started.json?.runId;
    if (typeof runId !== "string" || !runId) throw new HaloError(`${label}: ${instance} accepted the call but gave no run id`, { code: "HTTP_ERROR" });

    const stop = async () => {
      try {
        await send(services.fetch, `${target.url}/api/runs/${encodeURIComponent(runId)}/stop`, { method: "POST", headers: auth }, { signal: AbortSignal.timeout(STOP_TIMEOUT_MS), timeoutMs: STOP_TIMEOUT_MS, label, token });
      } catch {}
    };

    let steps = 0;
    let shown = "";
    let wait = s.pollMs;
    let holdFrom = Date.now();
    let canAsk = typeof services.approve === "function";
    try {
      for (;;) {
        if (Date.now() >= deadline) {
          throw new HaloError(`${label}: gave up waiting for ${instance} after ${s.maxMs}ms. Its run ${runId} may still be going: look it up there, or call again to attach to it (max_ms: raises the limit)`, { code: "REMOTE_TIMEOUT" });
        }
        let r: Reply;
        try {
          r = await request(`/api/runs/${encodeURIComponent(runId)}/result`, { headers: auth });
        } catch (err) {
          if (!call.signal.aborted && Date.now() >= deadline) continue;
          throw err;
        }
        if (r.status !== 200) throw failed(r, { label, instance, scrub, key, runId });
        const result = r.json as RunResult | undefined;
        if (!result) throw new HaloError(`${label}: ${instance} didn't answer JSON for run ${runId}`, { code: "HTTP_ERROR" });
        const status = result.status ?? "running";

        const progress = status === "paused" ? `waiting for ${result.paused?.waitingFor ?? "a person"} at ${instance}${result.paused?.approveUrl ? ` (${result.paused.approveUrl})` : ""}` : `${status}`;
        if (progress !== shown) {
          shown = progress;
          wait = s.pollMs;
          services.progress?.({ progress: ++steps, message: `${label}: ${progress}` });
        }

        if (status === "completed") {
          if (typeof result.cost === "number") services.spend?.(result.cost);
          return inlineToBytes(result.output);
        }
        if (status === "halted") {
          throw new HaloError(`${label}: the run on ${instance} halted${result.halted?.condition ? `: ${scrub(result.halted.condition)}` : ""} (run ${runId})`, { code: "REMOTE_HALTED" });
        }
        if (status === "error" || result.done) {
          throw new HaloError(`${label}: the run on ${instance} failed: ${scrub(result.error ?? "no reason given")} (run ${runId})`, { code: "REMOTE_FAILED" });
        }

        if (status === "paused" && canAsk && Date.now() - holdFrom >= s.holdMs) {
          const waitingFor = result.paused?.waitingFor ?? "a person";
          const approveUrl = result.paused?.approveUrl;
          try {
            const answer = await services.approve!({
              key: `halo-remote:${key}:${runId}`,
              message: `${call.method} on ${instance} is waiting for ${waitingFor}. The people at ${instance} answer that, not this run's approvers. ${approveUrl ? `A person there can answer at ${approveUrl}.` : "A person there can answer it."} Answer approve to check again, or reject to cancel the remote run.`,
              named: { remote: key, runId, waitingFor, ...(approveUrl ? { approveUrl } : {}) },
            });
            if (!isApproval(answer)) {
              await stop();
              throw new HaloError(`${label}: stopped waiting for ${instance}: the answer was not to wait, so its run ${runId} was cancelled`, { code: "REMOTE_DECLINED" });
            }
            holdFrom = Date.now();
          } catch (err) {
            // A stage that can't pause (inside a fan-out, each, or a called pipeline) keeps polling until max_ms.
            if (err instanceof HaloError && err.code === "APPROVAL_NEEDED") canAsk = false;
            else throw err;
          }
        }

        await sleep(Math.min(wait, Math.max(1, deadline - Date.now())), call.signal);
        wait = Math.min(wait * 1.5, Math.max(MAX_POLL_MS, s.pollMs));
      }
    } catch (err) {
      // The run was cancelled here: cancel it there too, if it still can be.
      if (call.signal.aborted) await stop();
      throw err;
    }
  };

  const info: ProviderInfo = {
    description: "A pipeline on another Halo instance, typed and checked from the pin in halo.lock (halo remote lock).",
    methodsFor: (config) => {
      try {
        const s = settingsOf("Halo", config);
        const pin = s.pin ? pins()[keyOf(s, environ())] : undefined;
        return pin ? Object.entries(offered(pin, s.pipelines)).map(([name, p]) => methodOf(name, p, pin.instance ?? name)) : [];
      } catch {
        return [];
      }
    },
    methods: async (ctx, services) => {
      const s = settingsOf(ctx.tool.name, ctx.config);
      if (s.pin) {
        const pin = pins()[keyOf(s, environ())];
        if (!pin) throw unpinned(ctx.tool.name);
        return Object.entries(offered(pin, s.pipelines)).map(([name, p]) => methodOf(name, p, pin.instance ?? name));
      }
      const target = targetOf(ctx.tool, s, options, environ());
      const manifest = await fetchManifest(target.url, target.token, { fetch: services.fetch, signal: ctx.signal, timeoutMs: s.timeoutMs, insecure: true });
      return manifest.pipelines.filter((p) => !s.pipelines || s.pipelines.includes(p.name)).map((p) => methodOf(p.name, p, manifest.instance.name));
    },
  };
  return { provider, info };
}

interface RunResult {
  runId?: string;
  status?: "running" | "completed" | "halted" | "paused" | "error";
  done?: boolean;
  output?: unknown;
  error?: string;
  cost?: number;
  halted?: { condition?: string };
  paused?: { waitingFor?: string; message?: string; approveUrl?: string };
}

/** The arguments of a call: named ones, an explicit object merged in, or a lone value for the first parameter (the flowing value, when none is given). */
async function argumentsOf(call: ToolCall, label: string, firstParam: () => Promise<string | undefined>): Promise<Record<string, unknown>> {
  const args: Record<string, unknown> = {};
  const [first, ...more] = call.positional;
  if (more.length) throw new HaloError(`${label}: pass arguments by name, e.g. ${label}(month: "2026-11")`, { code: "TOOL_ARGUMENT" });
  const plain = first !== null && typeof first === "object" && !Array.isArray(first) && Object.getPrototypeOf(first) === Object.prototype;
  if (call.implicitInput) {
    if (first !== undefined && first !== null) {
      const name = await firstParam();
      if (name && !(name in call.named)) args[name] = first;
    }
  } else if (plain) {
    Object.assign(args, first);
  } else if (first !== undefined) {
    const name = await firstParam();
    if (!name) throw new HaloError(`${label}: it takes no parameters to pass a value to; pass arguments by name`, { code: "TOOL_ARGUMENT" });
    args[name] = first;
  }
  return Object.assign(args, call.named);
}

/** The error for a response that isn't success. */
function failed(r: Reply, o: { label: string; instance: string; scrub: (s: string) => string; key: string; pinned?: PinnedPipeline; runId?: string }): HaloError {
  const { label, instance, scrub } = o;
  const text = said(r, scrub);
  if (r.status === 401 || r.status === 403) return new HaloError(`${label}: ${instance} refused this instance's token (${r.status})${text}. Check the peer token for ${instance}`, { code: "REMOTE_AUTH" });
  if (r.status === 404) return new HaloError(`${label}: ${instance} doesn't have ${o.runId ? `run ${o.runId}` : "this pipeline"}, or doesn't expose it to this caller (404)${text}`, { code: "REMOTE_NOT_FOUND" });
  if (r.status === 508) return new HaloError(`${label}: ${instance} refused the call${text}`, { code: "REMOTE_LOOP" });
  if (r.status === 409 && (r.json?.code === "contract_changed" || r.json?.code === "effects_changed" || r.json?.code === "cost_changed")) {
    const body = r.json;
    const pin = o.pinned;
    const what =
      body.code === "contract_changed"
        ? `its contract (parameters or return type) changed (${short(pin?.contract)} → ${short(body.contract)})`
        : body.code === "effects_changed"
          ? `what it can do (its effects) changed (${short(pin?.effectsDigest)} → ${short(body.effectsDigest)})`
          : `its worst-case cost changed (${money(pin?.plan.maxCost)} → ${money(body.maxCost)})`;
    return new HaloError(`${label} has changed on ${instance} since it was pinned: ${what}. Nothing ran. Run \`halo remote diff\` to see what changed, then \`halo remote lock\` to accept it`, { code: "REMOTE_DRIFT" });
  }
  return new HttpError(`${label}: ${instance} answered ${r.status}${text}`, r.status, scrub(r.text));
}
