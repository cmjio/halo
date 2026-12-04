/**
 * `halo remote`: pin, compare and browse the Halo instances a project calls (proposals/halo-discovery.md).
 *
 *   halo remote lock [files|dirs...] [--env <name>] [--only <remote>] [--check]
 *   halo remote diff [files|dirs...] [--env <name>] [--only <remote>] [--ci] [--json]
 *   halo remote show <name|url> [--env <name>] [--token-env <VAR>] [--json]
 *   halo remote list [--catalog <file|url>] [--env <name>] [--json]
 *   halo remote add <name> [--catalog <file|url>]
 *
 * Exit codes: 0 ok, 1 problems found, 2 usage errors. src/cli.ts dispatches here with the raw arguments.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parse } from "../parser/index.js";
import type { ParseResult, Value } from "../parser/types.js";

import { readProjectConfig, writeProjectConfig } from "../registry/config.js";
import { readRemotes, writeRemotes } from "../registry/lockfile.js";
import { HaloError } from "../runtime/errors.js";
import { loadCatalog, CatalogError, type Catalog } from "./catalog.js";
import { canonical, diffPipelines, type PipelineDiff } from "./digest.js";
import { fetchManifest } from "./provider.js";
import { envValue, environmentOf, readRemoteSettings } from "./project.js";
import { EFFECT_RANK, remoteKey, type Deprecation, type Manifest, type ManifestPipeline, type ManifestPlan, type PinnedPipeline, type RemotePin, type RemotesConfig, type RemotesLock } from "./types.js";

export const REMOTE_HELP = `REMOTE INSTANCES (Halo to Halo):
  halo remote lock [files|dirs] [--env <name>] [--only <remote>] [--check]
                                        Pin what each Halo(...) tool's instance offers into halo.lock
                                        (--check: change nothing, exit 1 if a pin is missing or stale)
  halo remote diff [files|dirs] [--env <name>] [--only <remote>] [--ci] [--json]
                                        Compare the pins with the live instances (--ci: exit 1 on a
                                        breaking, widened, costlier or removed pipeline, or a past sunset)
  halo remote show <name|url> [--env <name>] [--token-env <VAR>] [--json]
                                        A live manifest: pipelines, effects, worst-case cost
  halo remote list [--catalog <file|url>] [--env <name>] [--json]
                                        The instances in the catalog (halo.json "catalog"), with their
                                        owners, tiers and addresses; with --env also what your token may call
  halo remote add <name> [--catalog <file|url>]
                                        Add a catalog instance to halo.json remotes`;

// ── Output ──

const useColor = process.stdout.isTTY && !Bun.env.NO_COLOR;
const paint = (code: number) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const red = paint(31);
const yellow = paint(33);
const green = paint(32);
const dim = paint(2);
const bold = paint(1);

/** A wrong command line (exit 2). */
class UsageError extends Error {}
/** Something this command found wrong with one remote, or the project (exit 1). */
class Problem extends Error {}

// ── Flags ──

interface Flags {
  positional: string[];
  values: Map<string, string[]>;
  bools: Set<string>;
}

const BOOLS = new Set(["json", "ci", "check", "help"]);

function parseFlags(argv: string[]): Flags {
  const flags: Flags = { positional: [], values: new Map(), bools: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--") || arg === "--") {
      flags.positional.push(arg);
      continue;
    }
    const [key, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    if (BOOLS.has(key)) {
      flags.bools.add(key);
      continue;
    }
    const value = inline ?? argv[++i];
    if (value === undefined) throw new UsageError(`--${key} needs a value`);
    flags.values.set(key, [...(flags.values.get(key) ?? []), value]);
  }
  return flags;
}

const last = (flags: Flags, key: string) => flags.values.get(key)?.at(-1);

export interface RemoteCommandOptions {
  /** The project folder (default: the current one). */
  cwd?: string;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  /** Where output goes (default: console). */
  log?: (line: string) => void;
}

interface Ctx {
  root: string;
  flags: Flags;
  fetch?: typeof fetch;
  env: Record<string, string | undefined>;
  log: (line: string) => void;
}

/** Run a `halo remote` command. Returns the exit code; errors are printed, not thrown. */
export async function runRemoteCommand(argv: string[], options: RemoteCommandOptions = {}): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  try {
    const flags = parseFlags(argv);
    const [sub, ...rest] = flags.positional;
    if (flags.bools.has("help") || sub === "help") {
      log(REMOTE_HELP);
      return 0;
    }
    flags.positional = rest;
    const ctx: Ctx = { root: resolve(options.cwd ?? process.cwd()), flags, fetch: options.fetch, env: options.env ?? Bun.env, log };
    switch (sub) {
      case "lock":
        return await cmdLock(ctx);
      case "diff":
        return await cmdDiff(ctx);
      case "show":
        return await cmdShow(ctx);
      case "list":
        return await cmdList(ctx);
      case "add":
        return await cmdAdd(ctx);
      case undefined:
        throw new UsageError("Usage: halo remote lock | diff | show | list | add (halo remote --help)");
      default:
        throw new UsageError(`Unknown remote command: ${sub} (lock, diff, show, list, add)`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(red(`Error: ${err.message}`));
      return 2;
    }
    console.error(red(`Error: ${err instanceof Error ? err.message : String(err)}`));
    return 1;
  }
}

// ── What the project declares ──

/** One `tool X : Halo(...)` declaration, as written. */
interface Declaration {
  file: string;
  tool: string;
  remote?: string;
  /** The address as written (a literal, or `Env.NAME`). */
  url?: string;
  /** The token as written (`Env.NAME`, or a literal). */
  apiKey?: string;
  pipelines?: string[];
  insecure: boolean;
}

/** Every declaration of one remote, by `remoteKey`. */
interface Group {
  key: string;
  remote?: string;
  url?: string;
  decls: Declaration[];
}

const literalOf = (v: Value | undefined): string | undefined => (v?.kind === "string" ? v.value : v?.kind === "ref" && v.path[0] === "Env" ? v.path.join(".") : undefined);
const envNameOf = (written: string | undefined) => (written ? /^Env\.([A-Za-z_]\w*)$/.exec(written.trim())?.[1] : undefined);

function haloFiles(root: string, targets: string[]): string[] {
  const files: string[] = [];
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) {
      for (const entry of readdirSync(p).sort()) if (!entry.startsWith(".") && entry !== "node_modules") walk(join(p, entry));
    } else if (p.endsWith(".halo")) files.push(p);
  };
  for (const t of targets) {
    const path = resolve(root, t);
    if (!existsSync(path)) throw new UsageError(`File not found: ${t}`);
    walk(path);
  }
  return files;
}

function declarationsOf(ast: ParseResult, file: string): Declaration[] {
  const out: Declaration[] = [];
  for (const t of ast.tools) {
    if (t.provider !== "Halo") continue;
    const arg = (name: string) => t.argList.find((a) => a.name === name)?.value;
    const pin = arg("pin");
    if (pin?.kind === "bool" && !pin.value) continue;
    const list = arg("pipelines");
    const pipelines = list?.kind === "list" ? list.items.flatMap((i) => (i.kind === "string" ? [i.value] : [])) : list?.kind === "string" ? [list.value] : undefined;
    const insecure = arg("insecure");
    out.push({
      file,
      tool: t.name,
      remote: arg("remote")?.kind === "string" ? (arg("remote") as { value: string }).value : undefined,
      url: literalOf(t.argList.find((a) => !a.name)?.value ?? arg("url")),
      apiKey: literalOf(arg("apiKey")),
      ...(pipelines ? { pipelines } : {}),
      insecure: insecure?.kind === "bool" && insecure.value,
    });
  }
  return out;
}

/** The `Halo(...)` tools in the given files (or the project), grouped by the remote they reach. Unreadable files and unset addresses are returned as problems. */
function scan(ctx: Ctx, targets: string[]): { groups: Map<string, Group>; problems: string[] } {
  const groups = new Map<string, Group>();
  const problems: string[] = [];
  for (const file of haloFiles(ctx.root, targets.length ? targets : ["."])) {
    const rel = relative(ctx.root, file) || file;
    const ast = parse(readFileSync(file, "utf8"));
    if (ast.errors.length) {
      problems.push(`${rel} doesn't parse (${ast.errors[0]}); run halo validate`);
      continue;
    }
    for (const d of declarationsOf(ast, rel)) {
      if (!d.remote === !d.url) {
        problems.push(`${rel}: tool ${d.tool} needs exactly one of remote: and url: (run halo validate)`);
        continue;
      }
      const url = d.url === undefined ? undefined : envValue(d.url, ctx.env);
      if (d.url !== undefined && !url) {
        problems.push(`${rel}: tool ${d.tool}: url: ${d.url} has no value; set ${envNameOf(d.url) ?? "it"}`);
        continue;
      }
      const key = remoteKey({ remote: d.remote, url });
      const group = groups.get(key) ?? { key, ...(d.remote ? { remote: d.remote } : { url: url!.trim().replace(/\/+$/, "") }), decls: [] };
      group.decls.push(d);
      groups.set(key, group);
    }
  }
  return { groups, problems };
}

/** The pipelines a remote's pin should hold: the union of the `pipelines:` lists, when every declaration has one; else all of them. */
const filterOf = (g: Group): string[] | undefined => (g.decls.length && g.decls.every((d) => d.pipelines) ? [...new Set(g.decls.flatMap((d) => d.pipelines!))] : undefined);

// ── Reaching a remote ──

interface Endpoint {
  url: string;
  token?: string;
  /** The variable the token comes from, for the message when it is missing. */
  tokenName?: string;
  insecure: boolean;
  environment?: string;
}

const labelOf = (g: Group) => g.remote ?? g.url ?? g.key;

/** The address and token of a remote in this environment. A missing entry or token says what to set. */
function endpointOf(g: Group, ctx: Ctx): Endpoint {
  const settings = readRemoteSettings(ctx.root);
  const environment = last(ctx.flags, "env") ?? environmentOf(settings, ctx.env);
  const written = g.decls.find((d) => d.apiKey)?.apiKey;
  let token = envValue(written, ctx.env) || undefined;
  let tokenName = envNameOf(written);
  let insecure = g.decls.some((d) => d.insecure);
  let url: string;
  if (g.remote !== undefined) {
    const entries = (settings.remotes as RemotesConfig | undefined)?.[g.remote];
    if (!entries) {
      const known = Object.keys(settings.remotes ?? {});
      throw new Problem(`${g.remote} isn't in halo.json remotes (${known.length ? `it has ${known.join(", ")}` : "it has none"}); halo remote add ${g.remote} adds it from a catalog`);
    }
    const endpoint = entries[environment ?? ""];
    if (!endpoint) throw new Problem(`${g.remote} has ${Object.keys(entries).join(", ") || "no environments"}; ${environment ? `${environment} isn't one of them` : "no environment is set"}: pass --env, or set HALO_ENV or halo.json "environment"`);
    url = endpoint.url;
    insecure ||= endpoint.insecure === true;
    if (!token && endpoint.token) {
      token = envValue(endpoint.token, ctx.env) || undefined;
      tokenName = envNameOf(endpoint.token) ?? tokenName;
    }
    if (!token && !endpoint.token && !tokenName) throw new Problem(`halo.json remotes.${g.remote}.${environment} has no "token" (e.g. "Env.${g.remote.toUpperCase().replace(/\W/g, "_")}_PEER_TOKEN")`);
  } else {
    url = g.url!;
  }
  return { url, ...(token ? { token } : {}), ...(tokenName ? { tokenName } : {}), insecure, ...(environment ? { environment } : {}) };
}

async function manifestOf(g: Group, endpoint: Endpoint, ctx: Ctx): Promise<Manifest> {
  if (!endpoint.token) throw new Problem(`${labelOf(g)} needs a peer token: set ${endpoint.tokenName ?? "the variable its token names"}`);
  try {
    return await fetchManifest(endpoint.url, endpoint.token, { fetch: ctx.fetch, insecure: endpoint.insecure });
  } catch (err) {
    if (err instanceof HaloError) throw new Problem(`${labelOf(g)}: ${err.message}${err.code === "REMOTE_AUTH" && endpoint.tokenName ? ` (the token is ${endpoint.tokenName})` : ""}`);
    throw err;
  }
}

function pinOf(manifest: Manifest, endpoint: Endpoint, filter: string[] | undefined): RemotePin {
  const pipelines: Record<string, PinnedPipeline> = {};
  for (const p of manifest.pipelines) {
    if (filter && !filter.includes(p.name)) continue;
    pipelines[p.name] = {
      ...(p.description ? { description: p.description } : {}),
      params: p.params,
      ...(p.returns ? { returns: p.returns } : {}),
      ...(p.schemas ? { schemas: p.schemas } : {}),
      plan: p.plan,
      contract: p.contract,
      effectsDigest: p.effectsDigest,
    };
  }
  const environment = manifest.instance.environment ?? endpoint.environment;
  return { url: endpoint.url, instance: manifest.instance.name, ...(environment ? { environment } : {}), halo: manifest.halo, digest: manifest.digest, pipelines, lockedAt: new Date().toISOString() };
}

// ── Describing ──

const money = (usd: number | null | undefined) => (usd === null || usd === undefined ? "unknown" : usd === 0 ? "$0" : `$${usd >= 0.01 ? usd.toFixed(2) : usd.toFixed(4)}`);

function effectsText(plan: ManifestPlan): string {
  if (!plan.effects.length) return "no tool calls";
  const reach = new Map<string, boolean>();
  for (const e of plan.effects) reach.set(e.effect, (reach.get(e.effect) ?? true) && !!e.approval);
  return [...reach]
    .sort(([a], [b]) => EFFECT_RANK[a as keyof typeof EFFECT_RANK] - EFFECT_RANK[b as keyof typeof EFFECT_RANK])
    .map(([effect, asked]) => (asked ? `${effect} (asks a person)` : effect))
    .join(", ");
}

const planText = (plan: ManifestPlan) => `effects: ${effectsText(plan)} · worst case ${money(plan.maxCost)}${plan.pauses ? " · can pause for a person" : ""}`;
const signature = (p: Pick<ManifestPipeline, "name" | "params" | "returns">) => `${p.name}(${p.params.map((x) => `${x.name}: ${x.type}`).join(", ")})${p.returns ? ` -> ${p.returns}` : ""}`;

const today = () => new Date().toISOString().slice(0, 10);
const pastSunset = (d: Deprecation) => !!d.sunset && d.sunset.slice(0, 10) < today();
const deprecationText = (d: Deprecation) => `deprecated${d.since ? ` since ${d.since}` : ""}${d.sunset ? `, sunset ${d.sunset}` : ""}${d.use ? `, use ${d.use}` : ""}${pastSunset(d) ? " (past its sunset)" : ""}`;

const wanted = (ctx: Ctx, key: string, g?: Group) => {
  const only = last(ctx.flags, "only");
  return !only || only === key || only === g?.remote || only === g?.url;
};

// ── lock ──

async function cmdLock(ctx: Ctx): Promise<number> {
  const { groups, problems } = scan(ctx, ctx.flags.positional);
  const check = ctx.flags.bools.has("check");
  const pins = readRemotes(ctx.root);
  const chosen = [...groups.values()].filter((g) => wanted(ctx, g.key, g));
  if (last(ctx.flags, "only") && !chosen.length) throw new UsageError(`--only ${last(ctx.flags, "only")}: no Halo(...) tool declares it (${[...groups.keys()].join(", ") || "none declared"})`);
  for (const p of problems) ctx.log(yellow(`! ${p}`));
  if (!chosen.length) {
    ctx.log("No Halo(...) tools found, so there is nothing to pin.");
    return problems.length ? 1 : 0;
  }
  let failures = problems.length;
  const fresh: RemotesLock = {};
  for (const g of chosen) {
    try {
      const endpoint = endpointOf(g, ctx);
      const manifest = await manifestOf(g, endpoint, ctx);
      const filter = filterOf(g);
      const pin = pinOf(manifest, endpoint, filter);
      for (const name of filter ?? []) if (!(name in pin.pipelines)) ctx.log(yellow(`! ${labelOf(g)}: pipelines: names ${name}, which ${manifest.instance.name} doesn't offer this caller`));
      if (check) {
        const have = pins[g.key];
        if (!have) {
          failures++;
          ctx.log(`${red("✗")} ${bold(labelOf(g))} isn't pinned: run halo remote lock`);
        } else if (have.url !== pin.url || canonical(have.pipelines) !== canonical(pin.pipelines)) {
          failures++;
          ctx.log(`${red("✗")} ${bold(labelOf(g))}: the pin differs from ${manifest.instance.name} as it is now: run halo remote diff, then halo remote lock`);
        } else ctx.log(`${green("✓")} ${bold(labelOf(g))} is pinned and current`);
        continue;
      }
      fresh[g.key] = pin;
      const names = Object.keys(pin.pipelines);
      const shown = g.remote ?? manifest.instance.name;
      ctx.log(`${green("✓")} ${bold(shown)} ${dim(`(${[manifest.instance.name !== shown ? `instance ${manifest.instance.name}` : "", pin.environment ?? ""].filter(Boolean).join(", ") || "no environment"}) at ${endpoint.url}`)}: ${names.length} pipeline${names.length === 1 ? "" : "s"} pinned`);
      for (const [name, p] of Object.entries(pin.pipelines)) {
        const live = manifest.pipelines.find((x) => x.name === name);
        ctx.log(`    ${name}  ${dim(planText(p.plan))}${live?.deprecated ? yellow(`  ${deprecationText(live.deprecated)}`) : ""}`);
      }
    } catch (err) {
      if (!(err instanceof Problem)) throw err;
      failures++;
      ctx.log(`${red("✗")} ${err.message}`);
    }
  }
  if (!check && Object.keys(fresh).length) writeRemotes(ctx.root, { ...pins, ...fresh });
  return failures ? 1 : 0;
}

// ── diff ──

interface PipelineChange {
  name: string;
  change: "added" | "removed" | "changed";
  contract?: string;
  effects?: string;
  cost?: string;
  from?: number | null;
  to?: number | null;
  breaking: boolean;
}

interface RemoteDiff {
  remote: string;
  url?: string;
  instance?: string;
  pinnedDigest: string;
  liveDigest?: string;
  /** The pin covers only some of the instance's pipelines (the tools name them with pipelines:). */
  scoped: boolean;
  changes: PipelineChange[];
  deprecated: Array<{ name: string; text: string; pastSunset: boolean }>;
  error?: string;
}

function changeOf(d: PipelineDiff, pin: Record<string, PinnedPipeline>, live: ManifestPipeline[]): PipelineChange | undefined {
  if (d.kind === "same") return undefined;
  if (d.kind === "added") return { name: d.name, change: "added", breaking: false };
  if (d.kind === "removed") return { name: d.name, change: "removed", breaking: true };
  const from = pin[d.name]!.plan.maxCost;
  const to = live.find((p) => p.name === d.name)!.plan.maxCost;
  // A cost that became unknown is worse; one that became known is better.
  const costly = d.cost === "up" || (d.cost === "unknown" && to === null);
  return { name: d.name, change: "changed", contract: d.contract, effects: d.effects, cost: d.cost === "unknown" ? (to === null ? "up" : "down") : d.cost, from, to, breaking: d.contract === "breaking" || d.effects === "widened" || costly };
}

async function diffOne(key: string, pin: RemotePin, group: Group | undefined, ctx: Ctx): Promise<RemoteDiff> {
  const g: Group = group ?? (/^https?:\/\//i.test(key) ? { key, url: pin.url, decls: [] } : { key, remote: key, decls: [] });
  const filter = filterOf(g);
  const scoped = !!filter;
  const mine = filter ? Object.fromEntries(Object.entries(pin.pipelines).filter(([name]) => filter.includes(name))) : pin.pipelines;
  const base: RemoteDiff = { remote: key, url: pin.url, instance: pin.instance, pinnedDigest: pin.digest, scoped, changes: [], deprecated: [] };
  try {
    const endpoint = endpointOf(g, ctx);
    const manifest = await manifestOf(g, endpoint, ctx);
    const live = manifest.pipelines.filter((p) => !filter || filter.includes(p.name));
    const changes = diffPipelines(mine, live).flatMap((d) => changeOf(d, mine, live) ?? []);
    const deprecated = live.filter((p) => p.deprecated && p.name in mine).map((p) => ({ name: p.name, text: deprecationText(p.deprecated!), pastSunset: pastSunset(p.deprecated!) }));
    return { ...base, url: endpoint.url, liveDigest: manifest.digest, changes, deprecated };
  } catch (err) {
    if (!(err instanceof Problem)) throw err;
    return { ...base, error: err.message };
  }
}

async function cmdDiff(ctx: Ctx): Promise<number> {
  const { groups } = scan(ctx, ctx.flags.positional);
  const pins = Object.entries(readRemotes(ctx.root)).filter(([key]) => wanted(ctx, key, groups.get(key)));
  const diffs: RemoteDiff[] = [];
  for (const [key, pin] of pins) diffs.push(await diffOne(key, pin, groups.get(key), ctx));
  const ci = ctx.flags.bools.has("ci");
  const failing = (d: RemoteDiff) => !!d.error || d.changes.some((c) => c.breaking) || d.deprecated.some((x) => x.pastSunset);
  const bad = diffs.some((d) => (d.error ? true : ci && failing(d)));
  if (ctx.flags.bools.has("json")) {
    ctx.log(JSON.stringify({ ok: !bad, remotes: diffs }, null, 2));
    return bad ? 1 : 0;
  }
  if (!pins.length) ctx.log("Nothing is pinned: run halo remote lock first.");
  for (const d of diffs) {
    // A remote declared by address is known by its instance's name; one declared by name, by that.
    const byAddress = /^https?:\/\//i.test(d.remote);
    const label = byAddress ? (d.instance ?? d.remote) : d.remote;
    const named = !byAddress && d.instance && d.instance !== d.remote ? d.instance : "";
    const where = `${bold(label)} ${dim(`${named}${d.url ? `${named ? " " : ""}at ${d.url}` : ""}`)}`;
    if (d.error) {
      ctx.log(`${red("✗")} ${where}\n    ${d.error}`);
      continue;
    }
    const digest = d.scoped ? dim(`(pins only the pipelines its tools name)`) : d.pinnedDigest === d.liveDigest ? dim("(manifest digest unchanged)") : dim(`(manifest digest ${short(d.pinnedDigest)} pinned, ${short(d.liveDigest)} live)`);
    if (!d.changes.length && !d.deprecated.length) {
      ctx.log(`${green("✓")} ${where} matches its pin ${digest}`);
      continue;
    }
    ctx.log(`${d.changes.some((c) => c.breaking) || d.deprecated.some((x) => x.pastSunset) ? red("✗") : yellow("!")} ${where} ${digest}`);
    for (const c of d.changes) {
      const parts =
        c.change === "changed"
          ? [
              c.contract !== "same" ? `contract ${c.contract}` : "",
              c.effects !== "same" ? `effects ${c.effects}` : "",
              c.cost !== "same" ? `cost ${c.cost} (${money(c.from)} → ${money(c.to)})` : "",
            ].filter(Boolean)
          : [c.change === "added" ? "added (new pipeline)" : "removed"];
      ctx.log(`    ${c.breaking ? red(c.name) : yellow(c.name)}: ${parts.join(", ")}`);
    }
    for (const x of d.deprecated) ctx.log(`    ${x.pastSunset ? red(x.name) : yellow(x.name)}: ${x.text}`);
    // Only a changed contract or changed effects is refused at call time (the digests the caller sends no longer match).
    if (d.changes.some((c) => (c.contract && c.contract !== "same") || (c.effects && c.effects !== "same"))) ctx.log(dim(`    The instance refuses calls to a pipeline whose contract or effects changed until it is re-pinned: halo remote lock`));
  }
  return bad ? 1 : 0;
}

const short = (digest: string | undefined) => (!digest ? "none" : digest.length > 19 ? `${digest.slice(0, 19)}…` : digest);

// ── show ──

async function cmdShow(ctx: Ctx): Promise<number> {
  const target = ctx.flags.positional[0];
  if (!target) throw new UsageError("Usage: halo remote show <name|url> [--env <name>] [--token-env <VAR>] [--json]");
  const { groups } = scan(ctx, []);
  const isUrl = /^https?:\/\//i.test(target);
  const key = isUrl ? remoteKey({ url: target }) : remoteKey({ remote: target });
  const known = groups.get(key);
  const g: Group = known ?? (isUrl ? { key, url: target.trim().replace(/\/+$/, ""), decls: [] } : { key, remote: target, decls: [] });
  const endpoint = endpointOf(g, ctx);
  const tokenEnv = last(ctx.flags, "token-env");
  if (tokenEnv) {
    endpoint.token = ctx.env[tokenEnv];
    endpoint.tokenName = tokenEnv;
  }
  const manifest = await manifestOf(g, endpoint, ctx);
  if (ctx.flags.bools.has("json")) {
    ctx.log(JSON.stringify(manifest, null, 2));
    return 0;
  }
  const i = manifest.instance;
  ctx.log(`${bold(i.name)}${i.environment ? ` · ${i.environment}` : ""}${i.owner ? ` · ${i.owner}` : ""} ${dim(`· Halo ${manifest.halo}`)}`);
  ctx.log(dim(`${endpoint.url} · ${manifest.pipelines.length} pipeline${manifest.pipelines.length === 1 ? "" : "s"} · ${short(manifest.digest)}`));
  for (const p of manifest.pipelines) {
    ctx.log(`\n  ${bold(signature(p))}`);
    if (p.description) ctx.log(`    ${p.description}`);
    ctx.log(dim(`    ${planText(p.plan)}`));
    for (const e of p.plan.effects) ctx.log(dim(`      ${e.target}: ${e.effect}${e.approval ? " (asks a person first)" : ""}`));
    if (p.plan.maxCost === null && p.plan.costNote) ctx.log(dim(`    cost: ${p.plan.costNote}`));
    if (p.deprecated) ctx.log(yellow(`    ${deprecationText(p.deprecated)}`));
  }
  return 0;
}

// ── catalog: list and add ──

async function catalogOf(ctx: Ctx): Promise<Catalog> {
  const configured = readProjectConfig(ctx.root).catalog;
  const source = last(ctx.flags, "catalog") ?? (typeof configured === "string" ? configured : undefined);
  if (!source) throw new UsageError(`No catalog: pass --catalog <file|url>, or set "catalog" in halo.json (a path, or an https address)`);
  try {
    return await loadCatalog(source, { root: ctx.root, fetch: ctx.fetch });
  } catch (err) {
    if (err instanceof CatalogError) throw new Problem(err.message);
    throw err;
  }
}

async function cmdList(ctx: Ctx): Promise<number> {
  const catalog = await catalogOf(ctx);
  const env = last(ctx.flags, "env");
  const settings = readRemoteSettings(ctx.root);
  const rows: Array<CatalogRow> = [];
  for (const inst of catalog.instances) {
    const row: CatalogRow = { ...inst };
    const url = env ? inst.environments[env] : undefined;
    const entry = env ? (settings.remotes as RemotesConfig | undefined)?.[inst.name]?.[env] : undefined;
    const token = entry?.token ? envValue(entry.token, ctx.env) : undefined;
    if (env && url && token) {
      try {
        const manifest = await fetchManifest(url, token, { fetch: ctx.fetch, insecure: entry?.insecure });
        row.pipelines = manifest.pipelines.map((p) => ({ name: p.name, signature: signature(p), effects: effectsText(p.plan), maxCost: p.plan.maxCost, pauses: p.plan.pauses }));
      } catch (err) {
        row.error = err instanceof Error ? err.message : String(err);
      }
    }
    rows.push(row);
  }
  if (ctx.flags.bools.has("json")) {
    ctx.log(JSON.stringify({ instances: rows }, null, 2));
    return 0;
  }
  if (!rows.length) ctx.log("The catalog lists no instances.");
  for (const r of rows) {
    ctx.log(`${bold(r.name)} ${dim(`· ${r.owner} · ${r.tier}`)}`);
    if (r.description) ctx.log(`  ${r.description}`);
    for (const [e, url] of Object.entries(r.environments)) ctx.log(dim(`  ${e.padEnd(8)} ${url}`));
    if (r.pipelines) for (const p of r.pipelines) ctx.log(`  ${p.signature}  ${dim(`${p.effects} · worst case ${money(p.maxCost)}${p.pauses ? " · can pause" : ""}`)}`);
    if (r.error) ctx.log(yellow(`  can't list what your token may call: ${r.error}`));
  }
  if (env && !rows.some((r) => r.pipelines)) ctx.log(dim(`\nNo pipelines listed: ${env} needs a remotes entry with a token you have set (halo remote add <name>).`));
  return 0;
}

interface CatalogRow {
  name: string;
  owner: string;
  tier: string;
  description?: string;
  environments: Record<string, string>;
  pipelines?: Array<{ name: string; signature: string; effects: string; maxCost: number | null; pauses: boolean }>;
  error?: string;
}

async function cmdAdd(ctx: Ctx): Promise<number> {
  const name = ctx.flags.positional[0];
  if (!name) throw new UsageError("Usage: halo remote add <name> [--catalog <file|url>]");
  const catalog = await catalogOf(ctx);
  const inst = catalog.instances.find((i) => i.name === name);
  if (!inst) throw new Problem(`The catalog has no instance "${name}" (it has ${catalog.instances.map((i) => i.name).join(", ") || "none"})`);
  const variable = `${inst.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_PEER_TOKEN`;
  const config = readProjectConfig(ctx.root);
  const remotes: RemotesConfig = config.remotes && typeof config.remotes === "object" && !Array.isArray(config.remotes) ? { ...(config.remotes as RemotesConfig) } : {};
  const entries = { ...(remotes[inst.name] ?? {}) };
  // A token already set for this environment stays: only the address follows the catalog.
  for (const [env, url] of Object.entries(inst.environments)) entries[env] = { ...entries[env], url, token: entries[env]?.token ?? `Env.${variable}` };
  remotes[inst.name] = entries;
  writeProjectConfig(ctx.root, { ...config, remotes });
  const tool = inst.name.split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join("");
  ctx.log(`${green("✓")} Added ${bold(inst.name)} (${Object.keys(inst.environments).join(", ")}) to halo.json remotes. Owner: ${inst.owner}, tier ${inst.tier}.`);
  ctx.log(`\nDeclare it in a .halo file:\n  tool ${/^\d/.test(tool) ? `Halo${tool}` : tool || "Remote"} : Halo(remote: "${inst.name}")`);
  ctx.log(`\nGet a peer token from ${inst.owner} and set ${bold(variable)} (halo.json remotes.${inst.name} says which variable each environment reads).`);
  ctx.log(`\nThen pin what it offers: halo remote lock`);
  return 0;
}

export { remoteValidateOptions } from "./project.js";
