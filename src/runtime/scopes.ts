/**
 * Scopes: limits a pipeline puts on one call at run time, which can only narrow what the code
 * already allows (proposals/halo-scopes.md).
 *
 *   |> Dev.work(task) within BillingOnly                                 a declared policy
 *   |* each(t in context.data.plan) => Task(task: t.task) within t.scope  a value from the run
 *
 * A scope is data: { label, tools, files, hosts, secrets, budget, isolation }. Layers stack: the
 * run's scope (set by the host, e.g. for a tenant), then each `within` the call is inside. Every
 * layer must fit inside the ones around it, and inside each sandbox tool the stage can reach; a
 * scope that asks for more is refused, never clamped. No node:* imports: `halo plan` reads this.
 */

import type { Agent, CallStage, PipelineDeclaration, PipelineStage, PolicyDeclaration, PolicyRule, ToolDeclaration } from "../parser/types.js";
import { credentialFile, HOST_PATTERN, inFiles, RESERVED_SECRET, scopePath, SECRET_NAME } from "../parser/builtins.js";
import { HaloError } from "./errors.js";
import { toolMatches } from "./policies.js";
import { hostWithin, intersectFiles, intersectHosts } from "./sandbox-agents.js";
import { backendOf, pickVmRuntime } from "./providers/remote-target.js";
import { splitToolPath } from "../linker/names.js";

/** The fields a scope may have. Anything else is refused, `time` included (not built yet). */
export const SCOPE_FIELDS = ["label", "tools", "files", "hosts", "secrets", "budget", "isolation"] as const;

/** The rules a policy named by `within` may have. */
export const SCOPE_POLICY_RULES = ["AllowTools", "DenyTools", "AllowEffects", "AllowFiles", "AllowHosts", "AllowSecrets", "MaxSpend", "LogViolation"] as const;


/**
 * Providers that touch neither the project's files nor the network. In a scope that sets files,
 * hosts or isolation, they are the only tools besides sandboxes the stage may call: the runtime
 * can't hold anything else to those limits.
 */
export const CONTAINED_PROVIDERS = new Set(["Calc", "Clock", "Data"]);

const LABEL = /^[A-Za-z0-9_][\w .:/@-]{0,63}$/;
const TOOL_PATTERN = /^[\w@/.#*-]{1,200}$/;
const MAX_ITEMS = 200;

export interface Scope {
  /** Names the silo in the trace and in errors: the policy's name, or `label` from the run. */
  label: string;
  /** Where it came from: `policy BillingOnly`, or the value it was read from (`t.scope`). */
  source: string;
  /** AllowTools, DenyTools and AllowEffects rules, as a policy writes them. */
  rules: PolicyRule[];
  /** Paths (inside a sandbox's from:) it may start with and write back. */
  files?: string[];
  /** Hosts a sandbox may reach; [] for none. */
  hosts?: string[];
  /** Secrets a sandbox gets. Left out: none. */
  secrets?: string[];
  /** USD of model and tool spend, counted inside the scope only. */
  budget?: number;
  /** "vm": every sandbox runs with its own kernel, or doesn't start. */
  isolation?: "vm";
}

/** A scope refused: it's malformed, or asks for more than a layer around it allows. */
export class ScopeError extends HaloError {
  constructor(message: string, readonly rule: string, readonly scope?: Scope) {
    super(message, { code: "SCOPE" });
    this.name = "ScopeError";
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const shown = (v: unknown) => (typeof v === "string" ? JSON.stringify(v.slice(0, 80)) : Array.isArray(v) ? "a list" : v === null ? "null" : typeof v);

function stringList(field: string, raw: unknown, source: string, check: (s: string) => string | undefined, what: string): string[] {
  if (!Array.isArray(raw)) throw new ScopeError(`within ${source}: ${field} must be a list of ${what}, not ${shown(raw)}`, "scope");
  if (raw.length > MAX_ITEMS) throw new ScopeError(`within ${source}: ${field} has more than ${MAX_ITEMS} entries`, "scope");
  const out: string[] = [];
  for (const item of raw) {
    const ok = typeof item === "string" ? check(item) : undefined;
    if (ok === undefined) throw new ScopeError(`within ${source}: ${field} entry ${shown(item)} is not ${what}`, "scope");
    out.push(ok);
  }
  return [...new Set(out)];
}

const checkPath = (s: string) => scopePath(s);
const checkHost = (s: string) => (HOST_PATTERN.test(s) ? s.toLowerCase() : undefined);
const checkSecret = (s: string) => (SECRET_NAME.test(s) && !RESERVED_SECRET.test(s) ? s : undefined);
const checkTool = (s: string) => (TOOL_PATTERN.test(s) ? s : undefined);

/**
 * A scope read from the run (`within t.scope`): a record with only the known fields, each of the
 * right type. A model may have written it, so it is checked like any untrusted input.
 */
export function scopeFromValue(value: unknown, source: string): Scope {
  if (!isRecord(value)) throw new ScopeError(`within ${source}: a scope is a record like {"files": ["src/billing"], "hosts": [], "budget": 0.5}, not ${value === undefined ? "nothing" : shown(value)}`, "scope");
  for (const key of Object.keys(value)) {
    if (key === "time") throw new ScopeError(`within ${source}: time isn't supported in scopes yet; leave it out (use @timeout on the pipeline)`, "scope");
    if (!(SCOPE_FIELDS as readonly string[]).includes(key)) throw new ScopeError(`within ${source}: "${key.slice(0, 40)}" is not a scope field (${SCOPE_FIELDS.join(", ")})`, "scope");
  }
  let label = "scope";
  if (value.label !== undefined) {
    if (typeof value.label !== "string" || !LABEL.test(value.label)) throw new ScopeError(`within ${source}: label must be a short name (letters, digits, _ . : / @ - and spaces), not ${shown(value.label)}`, "scope");
    label = value.label;
  }
  const scope: Scope = { label, source, rules: [] };
  if (value.tools !== undefined) scope.rules.push({ name: "AllowTools", args: stringList("tools", value.tools, source, checkTool, `a tool pattern like "Box.read" or "Box.*"`) });
  if (value.files !== undefined) scope.files = intersectFiles(...dup(stringList("files", value.files, source, checkPath, `a path inside the project like "src/billing" (no leading /, no ..)`)));
  if (value.hosts !== undefined) scope.hosts = intersectHosts(...dup(stringList("hosts", value.hosts, source, checkHost, `a host like "api.stripe.com" or "*.stripe.com"`)));
  if (value.secrets !== undefined) scope.secrets = stringList("secrets", value.secrets, source, checkSecret, `an environment variable name like "STRIPE_TEST_KEY"`);
  if (value.budget !== undefined) {
    if (typeof value.budget !== "number" || !Number.isFinite(value.budget) || value.budget < 0) throw new ScopeError(`within ${source}: budget must be a number of USD, 0 or more, not ${shown(value.budget)}`, "scope");
    scope.budget = value.budget;
  }
  if (value.isolation !== undefined) {
    if (value.isolation !== "vm" && value.isolation !== "container") throw new ScopeError(`within ${source}: isolation is "vm" or "container", not ${shown(value.isolation)}`, "scope");
    if (value.isolation === "vm") scope.isolation = "vm";
  }
  return scope;
}

/** A list with itself, for the intersect helpers (which also drop entries another one covers). */
const dup = (list: string[]): [string[], string[]] => [list, list];

/** A declared policy as a scope (`within BillingOnly`). Several rules of a kind narrow each other. */
export function scopeFromPolicy(policy: PolicyDeclaration): Scope {
  const source = policy.name;
  const scope: Scope = { label: policy.name, source, rules: [] };
  for (const rule of policy.rules) {
    switch (rule.name) {
      case "AllowTools":
      case "DenyTools":
        scope.rules.push({ name: rule.name, args: stringList(rule.name, rule.args, source, checkTool, "a tool pattern") });
        break;
      case "AllowEffects":
        scope.rules.push({ name: rule.name, args: [...rule.args] });
        break;
      case "AllowFiles": {
        const files = stringList("AllowFiles", rule.args, source, checkPath, "a path inside the project");
        scope.files = scope.files ? intersectFiles(scope.files, files) : intersectFiles(files, files);
        break;
      }
      case "AllowHosts": {
        const hosts = stringList("AllowHosts", rule.args, source, checkHost, "a host");
        scope.hosts = scope.hosts ? intersectHosts(scope.hosts, hosts) : intersectHosts(hosts, hosts);
        break;
      }
      case "AllowSecrets": {
        const names = stringList("AllowSecrets", rule.args, source, checkSecret, "an environment variable name");
        scope.secrets = scope.secrets ? scope.secrets.filter((n) => names.includes(n)) : names;
        break;
      }
      case "MaxSpend": {
        const usd = Number(rule.args[0]);
        if (!Number.isFinite(usd) || usd < 0) throw new ScopeError(`within ${source}: MaxSpend(${rule.args[0]}) is not an amount of USD`, "scope");
        scope.budget = scope.budget === undefined ? usd : Math.min(scope.budget, usd);
        break;
      }
      case "LogViolation":
        break;
      default:
        throw new ScopeError(`within ${source}: ${rule.name} can't be part of a scope; a policy named by within may have only ${SCOPE_POLICY_RULES.join(", ")}`, "scope");
    }
  }
  return scope;
}

/** Whether a scope promises the stage's work stays in its sandboxes (files, hosts or isolation). */
export function confines(scope: Scope): boolean {
  return scope.files !== undefined || scope.hosts !== undefined || scope.isolation === "vm";
}

/** Why `inner` asks for more than `outer` allows, if it does. Tool rules intersect, so they never conflict. */
export function exceeds(inner: Scope, outer: Scope): { rule: string; message: string } | undefined {
  const by = `the scope it is inside (${outer.label}) allows`;
  if (inner.files && outer.files) {
    const out = inner.files.filter((f) => !inFiles(f, outer.files!));
    if (out.length) return { rule: "AllowFiles", message: `files asks for ${out.join(", ")}, which is more than ${by}: ${outer.files.join(", ") || "no files"}` };
  }
  if (inner.hosts && outer.hosts) {
    const out = inner.hosts.filter((h) => !outer.hosts!.some((o) => hostWithin(h, o)));
    if (out.length) return { rule: "AllowHosts", message: `hosts asks for ${out.join(", ")}, which is more than ${by}: ${outer.hosts.join(", ") || "no network"}` };
  }
  const extra = (inner.secrets ?? []).filter((n) => !(outer.secrets ?? []).includes(n));
  if (extra.length) return { rule: "AllowSecrets", message: `secrets asks for ${extra.join(", ")}, which ${by.replace(" allows", "")} doesn't give (it allows ${outer.secrets?.length ? outer.secrets.join(", ") : "none"})` };
  if (inner.budget !== undefined && outer.budget !== undefined && inner.budget > outer.budget) {
    return { rule: "MaxSpend", message: `budget asks for $${inner.budget.toFixed(2)}, which is more than ${by}: $${outer.budget.toFixed(2)}` };
  }
  return undefined;
}

/** Why a scope's tool rules refuse a call, if they do (each AllowTools must allow it, any DenyTools refuses it). */
export function refusesTool(scope: Scope, target: string, effect: string): string | undefined {
  for (const r of scope.rules) {
    if (r.name === "AllowTools" && !r.args.some((p) => toolMatches(p, target))) return `${target} is not in the tools the scope allows (${r.args.join(", ") || "none"})`;
    if (r.name === "DenyTools" && r.args.some((p) => toolMatches(p, target))) return `${target} is denied by the scope`;
    if (r.name === "AllowEffects" && !r.args.includes(effect)) return `${target} has effect "${effect}", which the scope doesn't allow (${r.args.join(", ")})`;
  }
  return undefined;
}

/** A tool pattern's tool part as a glob: `Box`, `*`, `Bo*`. */
function toolPart(pattern: string, tool: string): boolean {
  if (pattern === "*") return true;
  const p = splitToolPath(pattern).tool;
  return new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^]*")}$`).test(tool);
}

/** Whether these rules let any method of `tool` through (used to tell which tools a stage can reach). */
export function mayUseTool(rules: PolicyRule[], tool: string): boolean {
  for (const r of rules) {
    if (r.name === "AllowTools" && !r.args.some((p) => toolPart(p, tool))) return false;
    // Only a pattern that covers every method rules the whole tool out.
    if (r.name === "DenyTools" && r.args.some((p) => toolPart(p, tool) && (p === "*" || ["", "*"].includes(splitToolPath(p).method ?? "")))) return false;
  }
  return true;
}

// ── Sandboxes ──

/** What a Remote declaration allows, read from its config. */
export interface SandboxView {
  backend: "ssh" | "e2b" | "daytona" | "docker" | "auto" | undefined;
  /** Its egress allowlist; undefined: no allowlist. */
  hosts?: string[];
  /** false for network: false. */
  network: boolean;
  from?: string;
  files?: string[];
  secrets: string[];
  isolation: "container" | "vm";
  runtime?: string;
}

const listOf = (v: unknown): string[] | undefined => (v === undefined || v === null ? undefined : (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === "string"));

/** A Remote declaration's limits, from its config (`read(name)` resolves one of its args). */
export function sandboxView(read: (key: string | number) => unknown): SandboxView {
  const files = listOf(read("files"))?.map((f) => scopePath(f) ?? f);
  const runtime = read("runtime");
  const from = read("from");
  return {
    backend: backendOf(read(0)),
    hosts: listOf(read("hosts"))?.map((h) => h.toLowerCase()),
    network: !(read("network") === false || read("network") === "none"),
    ...(typeof from === "string" ? { from } : {}),
    ...(files ? { files } : {}),
    secrets: listOf(read("secrets")) ?? [],
    isolation: read("isolation") === "vm" ? "vm" : "container",
    ...(typeof runtime === "string" ? { runtime } : {}),
  };
}

/**
 * A sandbox's limits inside these scopes (outermost first). Throws ScopeError, naming the scope,
 * when one asks for anything the tool (or a scope around it) doesn't allow, or when the sandbox
 * can't enforce what it asks.
 */
export function narrowSandbox(tool: string, base: SandboxView, chain: Scope[]): SandboxView {
  const v: SandboxView = { ...base, ...(base.hosts ? { hosts: [...base.hosts] } : {}), ...(base.files ? { files: [...base.files] } : {}), secrets: [...base.secrets] };
  for (const s of chain) {
    const refuse = (rule: string, message: string): never => {
      throw new ScopeError(`${s.label}: ${message}`, rule, s);
    };
    if (v.backend === "ssh") {
      if (confines(s)) refuse("within", `${tool} is a machine over SSH, which a scope can't hold to files, hosts or isolation; use a sandbox (Remote("docker"))`);
      continue;
    }
    if (s.hosts) {
      if (v.backend === "e2b" || v.backend === "daytona") refuse("AllowHosts", `${tool} is a ${v.backend} sandbox, which can't enforce hosts; use Remote("docker"), or leave hosts out of the scope`);
      if (!v.network) {
        if (s.hosts.length) refuse("AllowHosts", `hosts asks for ${s.hosts.join(", ")}, and ${tool} has no network (network: false)`);
      } else if (v.hosts === undefined) {
        v.hosts = [...s.hosts];
      } else {
        const out = s.hosts.filter((h) => !v.hosts!.some((o) => hostWithin(h, o)));
        if (out.length) refuse("AllowHosts", `hosts asks for ${out.join(", ")}, which the code doesn't allow (${tool} allows: ${v.hosts.join(", ") || "no hosts"})`);
        v.hosts = intersectHosts(v.hosts, s.hosts);
      }
    }
    if (s.files) {
      if (v.from === undefined) refuse("AllowFiles", `files can't choose what ${tool} starts with: it copies no project in (add from: "." to its declaration)`);
      // Only the declaration's own files: can let a credential file in (by naming it exactly); a scope only narrows.
      const creds = s.files.filter((f) => credentialFile(f) && !base.files?.includes(f));
      if (creds.length) refuse("AllowFiles", `files asks for ${creds.join(", ")}, ${creds.length > 1 ? "credential files" : "a credential file"}, which ${tool}'s declaration doesn't copy in (to let a scope keep one, name it exactly in ${tool}'s files:)`);
      if (v.files) {
        const out = s.files.filter((f) => !inFiles(f, v.files!));
        if (out.length) refuse("AllowFiles", `files asks for ${out.join(", ")}, which the code doesn't allow (${tool} allows: ${v.files.join(", ") || "no files"})`);
        v.files = intersectFiles(v.files, s.files);
      } else v.files = [...s.files];
    }
    // A sandbox gets a secret only if the scope names it, and the tool (and each scope around) does too.
    const want = s.secrets ?? [];
    const extra = want.filter((n) => !v.secrets.includes(n));
    if (extra.length) refuse("AllowSecrets", `secrets asks for ${extra.join(", ")}, which the code doesn't give ${tool} (it allows ${v.secrets.length ? v.secrets.join(", ") : "none"})`);
    v.secrets = [...want];
    if (s.isolation === "vm") {
      if (v.runtime !== undefined && !pickVmRuntime([v.runtime])) refuse("isolation", `isolation: "vm" needs ${tool} to run with its own kernel, and its runtime: "${v.runtime}" isn't one Halo knows does (gVisor's runsc, Kata)`);
      v.isolation = "vm";
    }
  }
  return v;
}

/** The config values a narrowed sandbox runs with, in place of its declaration's (undefined: unset). */
export function sandboxOverrides(v: SandboxView): Record<string, unknown> {
  return {
    hosts: v.hosts,
    files: v.files,
    secrets: v.secrets.length ? v.secrets : undefined,
    ...(v.isolation === "vm" ? { isolation: "vm" } : {}),
  };
}

// ── What a stage can reach ──

export interface Program {
  agents: Map<string, Agent>;
  tools: Map<string, ToolDeclaration>;
  pipelines: Map<string, PipelineDeclaration>;
  policies: Map<string, PolicyDeclaration>;
}

/** The tools a call can reach: itself, an agent's equipped tools, or everything a called pipeline can. */
export function reachableTools(call: CallStage, p: Program): Set<string> {
  const out = new Set<string>();
  const seen = new Set<string>();
  const visitCall = (c: CallStage) => {
    if (c.callee === "System") return;
    const agent = p.agents.get(c.callee);
    const tool = p.tools.get(c.callee);
    if (!c.method || (c.implicit && !agent && p.pipelines.has(c.callee))) {
      const pipeline = p.pipelines.get(c.callee);
      if (pipeline && !seen.has(pipeline.name)) {
        seen.add(pipeline.name);
        pipeline.pipeline.forEach(visitStage);
      }
      return;
    }
    if (tool) return void out.add(tool.name);
    if (!agent) return;
    // Tools its own policies rule out altogether aren't within its reach.
    const rules = (agent.requires ?? []).flatMap((n) => p.policies.get(n)?.rules ?? []);
    for (const name of agent.equips ?? []) {
      const t = p.tools.get(name);
      if (t && t.provider !== "VectorStore" && t.provider !== "File" && mayUseTool(rules, name)) out.add(name);
    }
    const explicit = c.argList.find((a) => a.name === "tool")?.value;
    if (explicit?.kind === "ref" && p.tools.has(explicit.path.join("."))) out.add(explicit.path.join("."));
  };
  const visitStage = (st: PipelineStage) => {
    if (st.kind === "call") visitCall(st);
    else if (st.kind === "fanout") st.stages.forEach(visitCall);
    else if (st.kind === "branch") st.arms.forEach((a) => visitCall(a.call));
    else if (st.kind === "each") visitCall(st.call);
  };
  visitCall(call);
  return out;
}

// ── Showing a scope ──

/** A scope as it held for one stage: every layer combined, and what each sandbox it could reach got. */
export interface EffectiveScope {
  label: string;
  source: string;
  /** The layers around it, outermost first (`label (source)`). */
  within?: string[];
  /** Each layer's AllowTools: a call must match a pattern in every one. */
  tools?: string[][];
  denyTools?: string[];
  effects?: string[][];
  files?: string[];
  hosts?: string[];
  secrets: string[];
  /** The lowest budget of any layer, in USD (each layer's is counted on its own). */
  budget?: number;
  isolation: "container" | "vm";
  /** Each sandbox tool the stage could reach, as narrowed. */
  sandboxes?: Record<string, { hosts?: string[]; files?: string[]; secrets: string[]; isolation: "container" | "vm" }>;
}

export function effectiveScope(chain: Scope[], sandboxes: Record<string, SandboxView> = {}): EffectiveScope {
  const own = chain.at(-1)!;
  const out: EffectiveScope = { label: own.label, source: own.source, secrets: own.secrets ?? [], isolation: chain.some((s) => s.isolation === "vm") ? "vm" : "container" };
  if (chain.length > 1) out.within = chain.slice(0, -1).map((s) => `${s.label} (${s.source})`);
  const rules = chain.flatMap((s) => s.rules);
  const allow = rules.filter((r) => r.name === "AllowTools").map((r) => r.args);
  const deny = rules.filter((r) => r.name === "DenyTools").flatMap((r) => r.args);
  const effects = rules.filter((r) => r.name === "AllowEffects").map((r) => r.args);
  if (allow.length) out.tools = allow;
  if (deny.length) out.denyTools = [...new Set(deny)];
  if (effects.length) out.effects = effects;
  for (const s of chain) {
    if (s.files) out.files = out.files ? intersectFiles(out.files, s.files) : s.files;
    if (s.hosts) out.hosts = out.hosts ? intersectHosts(out.hosts, s.hosts) : s.hosts;
    if (s.budget !== undefined) out.budget = out.budget === undefined ? s.budget : Math.min(out.budget, s.budget);
  }
  const names = Object.keys(sandboxes).sort();
  if (names.length) {
    out.sandboxes = Object.fromEntries(
      names.map((n) => {
        const v = sandboxes[n]!;
        return [n, { ...(v.hosts ? { hosts: v.hosts } : v.network ? {} : { hosts: [] }), ...(v.files ? { files: v.files } : {}), secrets: v.secrets, isolation: v.isolation }];
      }),
    );
  }
  return out;
}

/** A scope's fields in a line: `files src/billing; hosts api.stripe.com; secrets none; budget $0.50`. */
export function describeScope(scope: Scope): string {
  const parts: string[] = [];
  for (const r of scope.rules) parts.push(`${r.name === "AllowTools" ? "tools" : r.name === "DenyTools" ? "not tools" : "effects"} ${r.args.join(", ") || "none"}`);
  if (scope.files) parts.push(`files ${scope.files.join(", ") || "none"}`);
  if (scope.hosts) parts.push(`hosts ${scope.hosts.join(", ") || "none (no network)"}`);
  parts.push(`secrets ${scope.secrets?.length ? scope.secrets.join(", ") : "none"}`);
  if (scope.budget !== undefined) parts.push(`budget $${scope.budget.toFixed(2)} for the stage`);
  if (scope.isolation) parts.push(`isolation ${scope.isolation}`);
  return parts.join("; ");
}

