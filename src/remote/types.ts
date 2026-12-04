/**
 * Halo to Halo: the contract between an instance that serves pipelines and one that calls them.
 * See proposals/halo-discovery.md.
 *
 * An instance describes what it offers in a manifest (`GET /.well-known/halo.json`). A caller
 * pins what it found in `halo.lock` (`remotes`), so `halo plan` and `halo validate` can see a
 * remote pipeline's types, effects and cost without asking the network, and so a change on the
 * other side is refused before a run does anything.
 *
 * Pure: no Node or Bun APIs, so the registry Worker and the browser can import it.
 */

export const MANIFEST_VERSION = 1;

/** Where an instance publishes its manifest. */
export const MANIFEST_PATH = "/.well-known/halo.json";

/**
 * The headers of a call between instances (compared in lower case).
 *
 * Request, caller to provider:
 *   halo-expect-contract / halo-expect-effects  the digests the caller pinned: the provider answers
 *                                               409 before it runs anything when either changed
 *   halo-max-cost       the most (USD, worst case) the caller accepts one run to cost
 *   halo-call-chain     `instance/Pipeline` hops so far, comma separated: refuses loops and deep chains
 *   halo-budget         what the caller's run may still spend (USD): a cap on the provider's run
 * Response, provider to caller:
 *   halo-contract / halo-effects / halo-instance
 */
export const H = {
  expectContract: "halo-expect-contract",
  expectEffects: "halo-expect-effects",
  maxCost: "halo-max-cost",
  callChain: "halo-call-chain",
  budget: "halo-budget",
  contract: "halo-contract",
  effects: "halo-effects",
  instance: "halo-instance",
} as const;

/** How many instances deep one chain of calls may go (the first caller counts). */
export const MAX_CALL_DEPTH = 4;

/** What a call can do, as `halo plan` reports it. `unknown` is never treated as nothing. */
export type RemoteEffect = "read" | "write" | "external" | "wallet" | "unknown";

/** How far a call reaches, low to high; `unknown` is the highest, because it may be anything. */
export const EFFECT_RANK: Record<RemoteEffect, number> = { read: 0, write: 1, external: 2, wallet: 3, unknown: 4 };

export interface ManifestEffect {
  /** `Tool.method`, as people know it. */
  target: string;
  effect: RemoteEffect;
  /** A person approves the call first (a policy's ApproveTools/ApproveEffects, or the pipeline's own gate). */
  approval?: boolean;
}

/** What a pipeline could do, from `halo plan` on the provider's side. */
export interface ManifestPlan {
  effects: ManifestEffect[];
  /** The worst case of one run's model spend (USD), or null when it is unknown or unbounded. */
  maxCost: number | null;
  /** Always the provider's own plan: an estimate from its price table, not a bill. */
  costBasis: "plan-worst-case";
  /** Why `maxCost` is null. */
  costNote?: string;
  /** The run can stop for a person (`|! yield`, `~> listen`, or an approval). */
  pauses: boolean;
}

export interface ManifestParam {
  name: string;
  type: string;
}

export interface Deprecation {
  since?: string;
  sunset?: string;
  /** The pipeline that replaces it. */
  use?: string;
}

export interface ManifestPipeline {
  name: string;
  description?: string;
  params: ManifestParam[];
  returns?: string;
  /** The named schemas the parameters and the return type use, flattened to field → type. `"="` holds the type an alias stands for. */
  schemas?: Record<string, Record<string, string>>;
  plan: ManifestPlan;
  /** A hash of the name, parameters, return type and schemas: what a caller's code is written against. */
  contract: string;
  /** A hash of the effects and whether the run can pause: what the pipeline can do. */
  effectsDigest: string;
  deprecated?: Deprecation | null;
}

export interface ManifestEndpoints {
  /** `POST`, `{name}` filled in. */
  run: string;
  /** `GET`. */
  plan: string;
  /** `GET` a run's state without its events. */
  result: string;
  manifest: string;
  mcp?: string;
}

export interface ManifestInstance {
  name: string;
  environment?: string;
  /** Who to ask about this instance (a team or a mailbox). */
  owner?: string;
}

/** What an authenticated caller sees: only the pipelines it may call. */
export interface Manifest {
  manifest: typeof MANIFEST_VERSION;
  halo: string;
  instance: ManifestInstance;
  /** A hash over every listed pipeline's two digests. */
  digest: string;
  endpoints: ManifestEndpoints;
  auth: { schemes: string[] };
  pipelines: ManifestPipeline[];
}

/** What anyone sees, when the instance chooses to say so: no pipelines, no tool names, no digests. */
export interface PublicManifest {
  manifest: typeof MANIFEST_VERSION;
  halo: string;
  instance: ManifestInstance;
  endpoints: Pick<ManifestEndpoints, "manifest">;
  auth: { schemes: string[] };
}

// ── The pin in halo.lock ──

/** What a caller keeps of a remote pipeline: enough to type calls and plan a run offline. */
export interface PinnedPipeline {
  description?: string;
  params: ManifestParam[];
  returns?: string;
  schemas?: Record<string, Record<string, string>>;
  plan: ManifestPlan;
  contract: string;
  effectsDigest: string;
}

export interface RemotePin {
  /** Where the pin was taken from. */
  url: string;
  /** The name the instance gave itself. */
  instance?: string;
  /** The environment the pin was taken in (staging and production should agree on their contract). */
  environment?: string;
  halo?: string;
  /** The manifest's digest when pinned. */
  digest: string;
  pipelines: Record<string, PinnedPipeline>;
  lockedAt: string;
}

/** `halo.lock` → `remotes`: a pin per remote, by `remoteKey`. */
export type RemotesLock = Record<string, RemotePin>;

/**
 * halo.json `remotes`: logical names for instances, by environment, so a staging instance
 * resolves staging peers and never production.
 *
 *   "remotes": { "finance": { "prod": { "url": "https://finance.halo.corp", "token": "Env.FINANCE_TOKEN" },
 *                             "staging": { "url": "https://finance.staging.halo.corp", "token": "Env.FINANCE_STAGING_TOKEN" } } }
 */
export interface RemoteEndpoint {
  url: string;
  /** The peer token this instance sends, usually "Env.NAME". */
  token?: string;
  /** Allow plain http to a non-loopback host. */
  insecure?: boolean;
}

export type RemotesConfig = Record<string, Record<string, RemoteEndpoint>>;

// ── Serving: halo.json `discovery` and `peers` ──

/**
 * halo.json `discovery`. Without it, a server behaves as before: peers aren't a thing, and the
 * manifest lists every pipeline to whoever holds the token.
 *
 *   "discovery": {
 *     "instance": { "name": "finance", "environment": "prod", "owner": "finance-platform@corp.example" },
 *     "public": false,
 *     "expose": [ { "pipeline": "ReconcileLedger", "to": ["hr", "treasury"] }, { "pipeline": "FxRate", "to": "*" } ]
 *   }
 *
 * `expose` limits what *peers* may see and call. The operator and users are not limited by it:
 * they hold tokens for the whole instance.
 */
export interface DiscoveryConfig {
  instance?: { name?: string; environment?: string; owner?: string };
  /** Answer `GET /.well-known/halo.json` without a token, with the public view only. Default false. */
  public?: boolean;
  /** "all" exposes every pipeline to every peer. A list names each pipeline, and which peers may call it. */
  expose?: "all" | Array<string | ExposeRule>;
  /** The most chained instances a call this instance starts may pass through. Default MAX_CALL_DEPTH. */
  maxDepth?: number;
}

export interface ExposeRule {
  pipeline: string;
  /** Peer names (`hr` or `peer:hr`), or "*" for every peer. Default: every peer. */
  to?: string | string[];
  description?: string;
  deprecated?: Deprecation;
}

/** One entry of halo.json `peers`: an instance that may call this one, with a token of its own. */
export interface PeerConfig {
  /** "Env.NAME", a plain token, or "sha256:<hex of the token>" so only a hash is kept. */
  token: string;
}

/** The key a remote is pinned under: its logical name, else its URL without a trailing slash. */
export function remoteKey(remote: { remote?: string; url?: string }): string {
  if (remote.remote) return remote.remote;
  const url = (remote.url ?? "").trim().replace(/\/+$/, "");
  return url.toLowerCase();
}
