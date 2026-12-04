/**
 * `halo a2a`: show, pin and compare the agent cards of the A2A agents a project calls.
 *
 *   halo a2a show <url> [--token-env <VAR>] [--json]
 *   halo a2a lock [files|dirs...] [--only <url>] [--check]
 *   halo a2a diff [files|dirs...] [--only <url>] [--ci] [--json]
 *
 * Exit codes: 0 ok, 1 problems found, 2 usage errors. src/cli.ts dispatches here with the raw arguments.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parse } from "../parser/index.js";
import type { ParseResult, Value } from "../parser/types.js";
import { readA2aPins, writeA2aPins } from "../registry/lockfile.js";
import { HaloError } from "../runtime/errors.js";
import { envValue } from "../remote/project.js";
import { changesOf, chooseInterface, fetchCard, findInterface, pinOf, speaks, urlProblem, type CardChange, type Wire } from "./client.js";
import { a2aKey, cardDigest, type A2aPin, type A2aPins, type AgentCard } from "./types.js";

export const A2A_HELP = `A2A AGENTS (calling other agents over A2A 1.0):
  halo a2a show <url> [--token-env <VAR>] [--json]
                                        A live agent card: interfaces, capabilities, security, skills,
                                        and which of them Halo can speak
  halo a2a lock [files|dirs] [--only <url>] [--check]
                                        Pin each A2A(...) tool's agent card into halo.lock
                                        (--check: change nothing, exit 1 if a pin is missing or stale)
  halo a2a diff [files|dirs] [--only <url>] [--ci] [--json]
                                        Compare the pins with the live cards (--ci: exit 1 when an
                                        interface, a removed skill or a security scheme changed)`;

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
/** Something this command found wrong with one agent, or the project (exit 1). */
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

export interface A2aCommandOptions {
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

/** Run a `halo a2a` command. Returns the exit code; errors are printed, not thrown. */
export async function runA2aCommand(argv: string[], options: A2aCommandOptions = {}): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  try {
    const flags = parseFlags(argv);
    const [sub, ...rest] = flags.positional;
    if (flags.bools.has("help") || sub === "help") {
      log(A2A_HELP);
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
      case undefined:
        throw new UsageError("Usage: halo a2a lock | diff | show (halo a2a --help)");
      default:
        throw new UsageError(`Unknown a2a command: ${sub} (lock, diff, show)`);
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

/** One `tool X : A2A(...)` declaration, as written. */
interface Declaration {
  file: string;
  tool: string;
  /** The address as written (a literal, or `Env.NAME`). */
  url?: string;
  /** The token as written (`Env.NAME`, or a literal). */
  apiKey?: string;
  skill?: string;
  insecure: boolean;
}

/** Every declaration of one agent, by `a2aKey`. */
interface Group {
  key: string;
  url: string;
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
    if (t.provider !== "A2A") continue;
    const arg = (name: string) => t.argList.find((a) => a.name === name)?.value;
    const pin = arg("pin");
    if (pin?.kind === "bool" && !pin.value) continue;
    const insecure = arg("insecure");
    out.push({
      file,
      tool: t.name,
      url: literalOf(t.argList.find((a) => !a.name)?.value ?? arg("url")),
      apiKey: literalOf(arg("apiKey")),
      skill: arg("skill")?.kind === "string" ? (arg("skill") as { value: string }).value : undefined,
      insecure: insecure?.kind === "bool" && insecure.value,
    });
  }
  return out;
}

/** The `A2A(...)` tools in the given files (or the project), grouped by the agent they reach. Unreadable files and unset addresses are returned as problems. */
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
      if (!d.url) {
        problems.push(`${rel}: tool ${d.tool} needs url: (run halo validate)`);
        continue;
      }
      const url = envValue(d.url, ctx.env)?.trim().replace(/\/+$/, "");
      if (!url) {
        problems.push(`${rel}: tool ${d.tool}: url: ${d.url} has no value; set ${envNameOf(d.url) ?? "it"}`);
        continue;
      }
      const key = a2aKey(url);
      const group = groups.get(key) ?? { key, url, decls: [] };
      group.decls.push(d);
      groups.set(key, group);
    }
  }
  return { groups, problems };
}

const wanted = (ctx: Ctx, g: Pick<Group, "key" | "url">) => {
  const only = last(ctx.flags, "only");
  return !only || a2aKey(only) === g.key;
};

// ── Reaching an agent ──

interface Endpoint {
  url: string;
  token?: string;
  insecure: boolean;
}

/** The address and token of an agent: from the tools that declare it. A token that is declared and not set says which variable to set. */
function endpointOf(g: Group, ctx: Ctx): Endpoint {
  const written = g.decls.find((d) => d.apiKey)?.apiKey;
  const token = envValue(written, ctx.env) || undefined;
  if (written && !token) throw new Problem(`${g.url} needs a token: set ${envNameOf(written) ?? "apiKey:"}`);
  return { url: g.url, ...(token ? { token } : {}), insecure: g.decls.some((d) => d.insecure) };
}

const wireOf = (e: Endpoint, ctx: Ctx): Wire => ({ fetch: ctx.fetch ?? fetch, ...(e.token ? { token: e.token } : {}), timeoutMs: 30_000, label: e.url, retryable: false });

/** Run something that throws what the client throws; what it says is this command's problem to report. */
async function reaching<T>(e: Endpoint, work: () => Promise<T>): Promise<T> {
  const problem = urlProblem(e.url, e.insecure);
  if (problem) throw new Problem(problem);
  try {
    return await work();
  } catch (err) {
    if (err instanceof HaloError) throw new Problem(err.message);
    throw err;
  }
}

const cardAt = async (e: Endpoint, ctx: Ctx): Promise<AgentCard> => (await reaching(e, () => fetchCard(e.url, wireOf(e, ctx))))!.card;

const short = (digest: string | undefined) => (!digest ? "none" : digest.length > 19 ? `${digest.slice(0, 19)}…` : digest);
const skillsText = (n: number) => `${n} skill${n === 1 ? "" : "s"}`;

// ── lock ──

async function cmdLock(ctx: Ctx): Promise<number> {
  const { groups, problems } = scan(ctx, ctx.flags.positional);
  const check = ctx.flags.bools.has("check");
  const pins = readA2aPins(ctx.root);
  const chosen = [...groups.values()].filter((g) => wanted(ctx, g));
  if (last(ctx.flags, "only") && !chosen.length) throw new UsageError(`--only ${last(ctx.flags, "only")}: no A2A(...) tool declares it (${[...groups.values()].map((g) => g.url).join(", ") || "none declared"})`);
  for (const p of problems) ctx.log(yellow(`! ${p}`));
  if (!chosen.length) {
    ctx.log("No A2A(...) tools found, so there is nothing to pin.");
    return problems.length ? 1 : 0;
  }
  let failures = problems.length;
  const fresh: A2aPins = {};
  for (const g of chosen) {
    try {
      const endpoint = endpointOf(g, ctx);
      const card = await cardAt(endpoint, ctx);
      const pin = await reaching(endpoint, () => pinOf(g.url, card, chooseInterface(card, g.url, endpoint.insecure)));
      for (const d of g.decls) if (d.skill && card.skills.length && !card.skills.some((s) => s.id === d.skill)) ctx.log(yellow(`! tool ${d.tool}: skill: ${d.skill} isn't one of ${card.name}'s skills (${card.skills.map((s) => s.id).join(", ")})`));
      if (check) {
        const have = pins[g.key];
        if (!have) {
          failures++;
          ctx.log(`${red("✗")} ${bold(g.url)} isn't pinned: run halo a2a lock`);
        } else if (have.digest !== pin.digest || have.skills.map((s) => s.id).sort().join("\0") !== pin.skills.map((s) => s.id).sort().join("\0")) {
          failures++;
          ctx.log(`${red("✗")} ${bold(g.url)}: the pin differs from ${card.name} as it is now: run halo a2a diff, then halo a2a lock`);
        } else ctx.log(`${green("✓")} ${bold(g.url)} is pinned and current`);
        continue;
      }
      fresh[g.key] = pin;
      ctx.log(`${green("✓")} ${bold(card.name)} ${dim(`${card.version ? `v${card.version} ` : ""}at ${g.url} (A2A ${pin.protocolVersion})`)}: ${skillsText(pin.skills.length)} pinned`);
      for (const s of pin.skills) ctx.log(`    ${s.id}  ${dim(s.name)}`);
    } catch (err) {
      if (!(err instanceof Problem)) throw err;
      failures++;
      ctx.log(`${red("✗")} ${err.message}`);
    }
  }
  if (!check && Object.keys(fresh).length) writeA2aPins(ctx.root, { ...pins, ...fresh });
  return failures ? 1 : 0;
}

// ── diff ──

interface AgentDiff {
  agent: string;
  url: string;
  name: string;
  pinnedDigest: string;
  liveDigest?: string;
  changes: CardChange[];
  error?: string;
}

async function diffOne(key: string, pin: A2aPin, group: Group | undefined, ctx: Ctx): Promise<AgentDiff> {
  const g: Group = group ?? { key, url: pin.url, decls: [] };
  const base: AgentDiff = { agent: key, url: pin.url, name: pin.name, pinnedDigest: pin.digest, changes: [] };
  try {
    const endpoint = endpointOf(g, ctx);
    const card = await cardAt(endpoint, ctx);
    const digest = await cardDigest(card);
    return { ...base, name: card.name, liveDigest: digest, changes: changesOf(pin, card, findInterface(card), digest) };
  } catch (err) {
    if (!(err instanceof Problem)) throw err;
    return { ...base, error: err.message };
  }
}

async function cmdDiff(ctx: Ctx): Promise<number> {
  const { groups } = scan(ctx, ctx.flags.positional);
  const pins = Object.entries(readA2aPins(ctx.root)).filter(([key, pin]) => wanted(ctx, { key, url: pin.url }));
  const diffs: AgentDiff[] = [];
  for (const [key, pin] of pins) diffs.push(await diffOne(key, pin, groups.get(key), ctx));
  const ci = ctx.flags.bools.has("ci");
  // Calls are refused whenever the digest differs, so under --ci that is a failure whatever else changed.
  const bad = diffs.some((d) => !!d.error || (ci && (d.changes.some((c) => c.breaking) || d.pinnedDigest !== d.liveDigest)));
  if (ctx.flags.bools.has("json")) {
    ctx.log(JSON.stringify({ ok: !bad, agents: diffs }, null, 2));
    return bad ? 1 : 0;
  }
  if (!pins.length) ctx.log("Nothing is pinned: run halo a2a lock first.");
  for (const d of diffs) {
    const where = `${bold(d.name)} ${dim(`at ${d.url}`)}`;
    if (d.error) {
      ctx.log(`${red("✗")} ${where}\n    ${d.error}`);
      continue;
    }
    if (!d.changes.length && d.pinnedDigest === d.liveDigest) {
      ctx.log(`${green("✓")} ${where} matches its pin ${dim("(card digest unchanged)")}`);
      continue;
    }
    const refused = d.pinnedDigest !== d.liveDigest;
    ctx.log(`${d.changes.some((c) => c.breaking) || refused ? red("✗") : yellow("!")} ${where} ${dim(`(card digest ${short(d.pinnedDigest)} pinned, ${short(d.liveDigest)} live)`)}`);
    for (const c of d.changes) ctx.log(`    ${c.breaking ? red(c.text) : yellow(c.text)}`);
    if (refused) ctx.log(dim(`    Calls are refused until the new card is accepted: halo a2a lock`));
    else ctx.log(dim(`    Calls still go through: only the interfaces and security schemes are pinned.`));
  }
  return bad ? 1 : 0;
}

// ── show ──

const bearer = (scheme: Record<string, any>) => {
  const http = scheme.httpAuthSecurityScheme ?? (scheme.type === "http" ? scheme : undefined);
  return typeof http?.scheme === "string" && http.scheme.toLowerCase() === "bearer";
};

function schemeText(name: string, scheme: Record<string, any>): string {
  const kind = Object.keys(scheme).find((k) => k.endsWith("SecurityScheme")) ?? (typeof scheme.type === "string" ? scheme.type : "unknown");
  return `${name}: ${bearer(scheme) ? "Bearer token" : kind.replace(/SecurityScheme$/, "")}`;
}

async function cmdShow(ctx: Ctx): Promise<number> {
  const target = ctx.flags.positional[0];
  if (!target) throw new UsageError("Usage: halo a2a show <url> [--token-env <VAR>] [--json]");
  if (!/^https?:\/\//i.test(target)) throw new UsageError(`halo a2a show takes the agent's address, like https://hr-agents.corp.example (got ${target})`);
  const { groups } = scan(ctx, []);
  const url = target.trim().replace(/\/+$/, "");
  const known = groups.get(a2aKey(url));
  const endpoint = endpointOf(known ?? { key: a2aKey(url), url, decls: [] }, ctx);
  const tokenEnv = last(ctx.flags, "token-env");
  if (tokenEnv) {
    const token = ctx.env[tokenEnv];
    if (!token) throw new Problem(`${url} needs a token: set ${tokenEnv}`);
    endpoint.token = token;
  }
  const card = await cardAt(endpoint, ctx);
  let chosen: ReturnType<typeof chooseInterface> | undefined;
  let refused: string | undefined;
  try {
    chosen = chooseInterface(card, url, endpoint.insecure);
  } catch (err) {
    if (!(err instanceof HaloError)) throw err;
    refused = err.message;
  }
  if (ctx.flags.bools.has("json")) {
    ctx.log(JSON.stringify({ card, halo: { interface: chosen ?? null, ...(refused ? { problem: refused } : {}) } }, null, 2));
    return 0;
  }

  ctx.log(`${bold(card.name)}${card.version ? ` v${card.version}` : ""}${card.provider ? dim(` · ${card.provider.organization}`) : ""}`);
  if (card.description) ctx.log(card.description);
  ctx.log(dim(`${url} · ${short(await cardDigest(card))}`));
  ctx.log(`\n  Interfaces`);
  for (const i of card.supportedInterfaces) {
    const mine = i === chosen || (chosen && i.url === chosen.url && i.protocolBinding === chosen.protocolBinding && i.protocolVersion === chosen.protocolVersion);
    const note = mine ? green("Halo speaks this") : i.protocolBinding !== "JSONRPC" ? dim("Halo speaks JSON-RPC only") : !i.protocolVersion.startsWith("1.") ? dim(`Halo speaks 1.x, not ${i.protocolVersion}`) : dim("not used: an earlier interface is chosen");
    ctx.log(`    ${i.protocolBinding} ${i.protocolVersion}  ${i.url}${i.tenant ? ` (tenant ${i.tenant})` : ""}  ${note}`);
  }
  if (!card.supportedInterfaces.length) ctx.log(`    none`);
  if (refused) ctx.log(yellow(`    ${refused}`));
  else if (!chosen) ctx.log(yellow(`    Halo can't call this agent: it speaks A2A ${speaks(card)}`));

  const caps = card.capabilities;
  ctx.log(`\n  Capabilities`);
  ctx.log(`    streaming: ${!!caps.streaming}${caps.streaming ? dim(" (Halo polls instead)") : ""}, push notifications: ${!!caps.pushNotifications}${caps.pushNotifications ? dim(" (Halo doesn't use them)") : ""}, extended card: ${!!caps.extendedAgentCard}${caps.extendedAgentCard ? dim(" (Halo doesn't fetch it)") : ""}`);
  for (const x of caps.extensions ?? []) ctx.log(`    extension ${x.uri ?? "(no uri)"}${x.required ? yellow(" (required: Halo doesn't send extension headers)") : ""}`);

  ctx.log(`\n  Security`);
  const schemes = Object.entries(card.securitySchemes ?? {});
  if (!schemes.length) ctx.log(`    none declared`);
  for (const [name, scheme] of schemes) ctx.log(`    ${schemeText(name, scheme)}`);
  if (schemes.length) ctx.log(dim(schemes.some(([, s]) => bearer(s)) ? `    Halo sends apiKey: as a Bearer token` : `    Halo sends a Bearer token (apiKey:) and nothing else: none of these is one, so calls may be refused`));
  for (const r of card.securityRequirements ?? []) ctx.log(dim(`    requires ${Object.entries(r.schemes ?? {}).map(([n, s]) => `${n}${s.list?.length ? ` (${s.list.join(", ")})` : ""}`).join(" and ")}`));

  ctx.log(`\n  Skills (${card.skills.length})`);
  for (const s of card.skills) {
    ctx.log(`    ${bold(s.id)}  ${s.name}`);
    if (s.description) ctx.log(dim(`      ${s.description}`));
  }
  return 0;
}
