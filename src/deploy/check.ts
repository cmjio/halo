/**
 * `halo deploy check`: will this project run where you are about to put it?
 *
 * Reads the project the way `halo serve` does (halo.json, every pipeline file), walks each entry
 * pipeline with `halo plan` to learn which models and tools it can reach, and compares that with
 * what a container on a hosting platform has: the variables you set, a volume or bucket for state,
 * and no Docker inside. Nothing is run and nothing leaves the machine.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { AdapterRegistry } from "../runtime/adapter.js";
import { HaloRuntime } from "../runtime/runtime.js";
import { checkLinked, entryPipelines, isPrivate } from "../linker/index.js";
import { linkFile } from "../linker/node.js";
import { literalArg, plan, type Plan } from "../plan.js";
import { pausePath } from "../registry/hosted.js";
import { installedProviderNames, loadPackageInfo } from "../registry/resolver.js";
import { sandboxChoice, sandboxLimits } from "../runtime/sandbox-agents.js";
import { backendOf } from "../runtime/providers/remote-target.js";
import { checkTimeZone, CronError, parseCron } from "../serve/cron.js";
import { checkWatchConfig } from "../serve/watch.js";
import type { ParseResult, PipelineStage, Value } from "../parser/types.js";
import type { ProviderInfo } from "../runtime/tools.js";
import type { Prices } from "../runtime/prices.js";
import { STATE_PATH, TARGETS, TARGET_INFO, type Target } from "./artifacts.js";

export type Level = "error" | "warn" | "info" | "ok";

export interface Finding {
  level: Level;
  /** A stable name, for scripts reading --json. */
  id: string;
  message: string;
  /** What to do about it. */
  fix?: string;
}

/** A variable the project reads. Any one of `names` satisfies it (a provider's key can also come from HALO_API_KEY). */
export interface EnvNeed {
  names: string[];
  /** What reads it: a model, a tool declaration, a halo.json key. */
  why: string[];
  /** Whether it is set in the environment given to the check. */
  set: boolean;
  /** An error when the project can't run without it; a warning for a tool that nothing is known to call. */
  level: "error" | "warn";
}

export interface CheckOptions {
  root: string;
  env: Record<string, string | undefined>;
  /** The platform to check against. Without it, the target is found from the config files in the folder. */
  target?: Target;
  /** Don't ask whether the variables are set here (the host has them, this machine doesn't). They are still listed. */
  skipEnv?: boolean;
}

export interface CheckReport {
  root: string;
  target?: Target;
  targetFrom?: "flag" | "files";
  findings: Finding[];
  env: EnvNeed[];
  errors: number;
  warnings: number;
}

/** halo.json, as far as deploying reads it. */
interface Config {
  files?: string[];
  host?: string;
  token?: string;
  users?: Record<string, { token?: string }>;
  publicUrl?: string;
  timezone?: string;
  schedules?: Array<{ pipeline: string; cron: string; tz?: string }>;
  webhooks?: Array<{ pipeline: string }>;
  watches?: Array<{ pipeline: string; url?: string; file?: string; command?: string }>;
  state?: { store?: string };
  stateDir?: string;
  prices?: Prices;
  [key: string]: unknown;
}

/** What `halo deploy init` needs from a project. */
export interface ProjectFacts {
  /** What `halo validate` is given: halo.json's `files`, or ".". */
  validate: string[];
  /** The variables to set on the host, besides HALO_SERVE_TOKEN: the first name of each need. */
  env: string[];
  stateStore?: string;
}

const registry = new AdapterRegistry();
const providerInfoOf = (installed: Map<string, ProviderInfo>) => {
  const rt = new HaloRuntime({ logger: { log() {}, warn() {} } });
  return (provider: string) => rt.toolProviderInfo(provider) ?? installed.get(provider);
};

/** `Env.NAME` in a value, anywhere in it. */
function envNames(v: Value, out: string[] = []): string[] {
  if (v.kind === "ref" && v.path[0] === "Env" && v.path[1]) out.push(v.path[1]);
  else if (v.kind === "list") for (const item of v.items) envNames(item, out);
  return out;
}

/** Every `Env.NAME` string in halo.json, with the key it is under. */
function configEnv(value: unknown, path: string[] = [], out: Array<{ name: string; at: string }> = []): Array<{ name: string; at: string }> {
  if (typeof value === "string") {
    const m = /^Env\.(\w+)$/.exec(value);
    if (m) out.push({ name: m[1]!, at: path.join(".") });
  } else if (Array.isArray(value)) value.forEach((v, i) => configEnv(v, [...path, String(i)], out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) configEnv(v, [...path, k], out);
  return out;
}

/** Keys in halo.json that hold a secret, written out instead of named from the environment. */
function writtenSecrets(config: Config): string[] {
  const out: string[] = [];
  const secretKey = /token|secret|signingsecret|twilio|password|apikey/i;
  const walk = (v: unknown, path: string[]) => {
    if (typeof v === "string") {
      const at = path.join(".");
      // A schedule's args are inputs to a pipeline, not settings of the server.
      if (path[0] !== "schedules" && v && !/^Env\.\w+$/.test(v) && (secretKey.test(path.at(-1) ?? "") || at === "notify.slack")) out.push(at);
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, [...path, String(i)]));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, [...path, k]);
  };
  walk(config, []);
  return out;
}

/** .halo files under a path, the way `halo validate` finds them. */
function haloFilesUnder(path: string): string[] | undefined {
  try {
    if (statSync(path).isFile()) return path.endsWith(".halo") ? [path] : [];
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir).sort()) {
        if (entry.startsWith(".") || entry === "node_modules") continue;
        const p = join(dir, entry);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".halo")) out.push(p);
      }
    };
    walk(path);
    return out;
  } catch {
    return undefined;
  }
}

/** A file's text, or undefined when it isn't there. */
const read = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** Whether an ignore file keeps `.env` files out. */
const ignoresEnv = (text: string | undefined) => !!text && text.split(/\r?\n/).some((l) => /^\/?(\*\*\/)?\.env(\*|\.\*)?$/.test(l.trim()));

/** The platform a folder is set up for, from the config files `halo deploy init` writes. */
export function detectTarget(root: string): { target: Target; files: string[] } | undefined {
  const found = TARGETS.filter((t) => candidates(t).some((f) => existsSync(join(root, f))));
  return found.length ? { target: found[0]!, files: found } : undefined;
}
const candidates = (t: Target) => (t === "docker" ? ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"] : [TARGET_INFO[t].file]);

interface Loaded {
  rel: string;
  program: ParseResult;
  plans: Plan[];
  planFailed?: string;
}

/**
 * What the project needs, found once for both commands. Findings are about the project itself
 * (do the pipelines validate, does halo.json hold together); `needs` is every variable it reads.
 */
function inspect(root: string, env: Record<string, string | undefined>) {
  const findings: Finding[] = [];
  const add = (level: Level, id: string, message: string, fix?: string) => findings.push({ level, id, message, ...(fix ? { fix } : {}) });
  const needs = new Map<string, { names: string[]; why: string[]; level: "error" | "warn" }>();
  const need = (names: string[], why: string, level: "error" | "warn" = "error") => {
    const key = names.join("|");
    const have = needs.get(key);
    if (have) {
      if (!have.why.includes(why)) have.why.push(why);
      if (level === "error") have.level = "error";
    } else needs.set(key, { names, why: [why], level });
  };

  // ── halo.json ──
  let config: Config = {};
  const configPath = join(root, "halo.json");
  const rawConfig = read(configPath);
  if (rawConfig !== undefined) {
    try {
      config = JSON.parse(rawConfig) as Config;
    } catch (err) {
      add("error", "config", `halo.json is not valid JSON: ${err instanceof Error ? err.message : err}`);
    }
  }
  const listed = Array.isArray(config.files) && config.files.length ? config.files.filter((f): f is string => typeof f === "string") : [];
  const validate = listed.length ? listed : ["."];

  // ── pipeline files ──
  const paths: string[] = [];
  for (const f of validate) {
    const abs = resolve(root, f);
    const rel = relative(root, abs);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      add("error", "files", `halo.json "files" names ${f}, which is outside the project folder, so it won't be in the image`, "Move it into the project, or list only folders inside it");
      continue;
    }
    const found = haloFilesUnder(abs);
    if (found === undefined) add("error", "files", `halo.json "files" names ${f}, which doesn't exist`);
    else paths.push(...found);
  }
  if (!paths.length && !findings.some((f) => f.id === "files")) add("error", "files", "No .halo files found: there is nothing to serve", "Run it in the project folder, or name the pipeline folders in halo.json \"files\"");

  let installedNames: string[] = [];
  let packages = new Map<string, ProviderInfo>();
  let oauthProviders: string[] = [];
  try {
    installedNames = installedProviderNames(root);
    const info = loadPackageInfo(root);
    packages = new Map(info.map((p) => [p.name, p.info]));
    oauthProviders = info.filter((p) => p.info.oauth).map((p) => p.name);
  } catch (err) {
    add("error", "packages", `Installed packages don't match halo.lock: ${err instanceof Error ? err.message : err}`, "Run halo install");
  }
  const started = [...new Set([...(config.schedules ?? []), ...(config.webhooks ?? []), ...(config.watches ?? [])].map((x) => x?.pipeline).filter((p): p is string => typeof p === "string"))];
  const providerInfo = providerInfoOf(packages);

  const loaded: Loaded[] = [];
  let problems = 0;
  const shown: string[] = [];
  for (const file of paths) {
    const rel = relative(root, file) || file;
    let linked;
    try {
      linked = linkFile(file, { root });
    } catch (err) {
      problems++;
      shown.push(`${rel}: ${err instanceof Error ? err.message : err}`);
      continue;
    }
    if (linked.program.errors.length) {
      problems += linked.program.errors.length;
      for (const e of linked.program.errors) shown.push(`${rel}: ${e}`);
      continue;
    }
    // `halo validate --strict` is what the generated Dockerfile runs, so a warning fails the build like an error.
    const diags = checkLinked(linked, { canHandleModel: (id) => !!registry.findAdapter(id), toolProviders: installedNames, oauthProviders, serviceStarted: started });
    for (const d of diags) {
      problems++;
      const where = d.file && resolve(d.file) !== resolve(file) ? `${relative(root, d.file)}:` : "";
      shown.push(`${rel}:${where}${d.line ?? "?"}: ${d.severity === "warning" ? "warning: " : ""}${d.message}`);
    }
    const entry: Loaded = { rel, program: linked.program, plans: [] };
    // What each entry pipeline could do: which models it calls, which tools, where it asks a person.
    try {
      for (const p of entryPipelines(linked.program)) entry.plans.push(plan(linked.program, p.name, { providerInfo, prices: config.prices }));
    } catch (err) {
      entry.planFailed = err instanceof Error ? err.message : String(err);
    }
    loaded.push(entry);
  }
  if (paths.length) {
    if (problems) {
      add("error", "validate", `${problems} problem(s) in the pipelines (the image build runs halo validate --strict, so each one fails the deploy):\n${shown.slice(0, 8).map((s) => `    ${s}`).join("\n")}${shown.length > 8 ? `\n    ... and ${shown.length - 8} more` : ""}`, "Fix them: halo validate --strict");
    } else add("ok", "validate", `${paths.length} pipeline file(s) pass halo validate --strict`);
  }
  const planFailed = loaded.filter((l) => l.planFailed);
  for (const l of planFailed) add("warn", "plan", `halo plan couldn't read ${l.rel} (${l.planFailed}), so the models and tools it reaches are guessed from its declarations`);

  // ── halo.json's triggers ──
  const entries = new Map<string, string>();
  const privates = new Set<string>();
  for (const l of loaded) {
    for (const p of entryPipelines(l.program, { includePrivate: true })) {
      if (isPrivate(p)) privates.add(p.name);
      else if (entries.has(p.name)) add("error", "duplicate", `Pipeline "${p.name}" is declared in both ${entries.get(p.name)} and ${l.rel}; halo serve refuses to start`);
      else entries.set(p.name, l.rel);
    }
  }
  const refers = (kind: string, pipeline: unknown) => {
    if (typeof pipeline !== "string") return add("error", "config", `A ${kind} in halo.json has no "pipeline"`);
    if (privates.has(pipeline)) add("error", "config", `A ${kind} in halo.json names ${pipeline}, which is @private; halo serve refuses to start`);
    else if (loaded.length && !entries.has(pipeline)) add("error", "config", `A ${kind} in halo.json names ${pipeline}, which no pipeline file declares (have: ${[...entries.keys()].join(", ") || "none"})`);
  };
  for (const s of config.schedules ?? []) {
    refers("schedule", s.pipeline);
    try {
      parseCron(s.cron);
      if (s.tz ?? config.timezone) checkTimeZone((s.tz ?? config.timezone)!);
    } catch (err) {
      add("error", "config", `Schedule "${s.cron}" for ${s.pipeline}: ${err instanceof CronError || err instanceof Error ? err.message : err}`);
    }
  }
  for (const w of config.webhooks ?? []) refers("webhook", w.pipeline);
  for (const w of config.watches ?? []) {
    refers("watch", w.pipeline);
    try {
      checkWatchConfig(w as never);
    } catch (err) {
      add("error", "config", err instanceof Error ? err.message : String(err));
    }
  }

  // ── models: the keys the pipelines reach ──
  const models = new Map<string, Set<string>>();
  for (const l of loaded) {
    if (l.planFailed) for (const a of l.program.agents) (models.get(a.modelId) ?? models.set(a.modelId, new Set()).get(a.modelId)!).add(`agent ${a.name} in ${l.rel}`);
    for (const p of l.plans) for (const s of p.steps) if (s.model) (models.get(s.model) ?? models.set(s.model, new Set()).get(s.model)!).add(`${s.agent ?? "agent"} in ${p.pipeline}`);
  }
  for (const [model, users] of models) {
    const adapter = registry.findAdapter(model);
    if (!adapter) continue; // validate says so
    const why = `${model}, called by ${[...users].slice(0, 3).join(", ")}${users.size > 3 ? ", ..." : ""}`;
    if (adapter.requiresApiKey === false) need(["OLLAMA_HOST"], `${why}: a container's localhost is not your machine, so name the server that runs the model`);
    else need([...(adapter.envKeys ?? [`${adapter.id.toUpperCase()}_API_KEY`]), "HALO_API_KEY"], why);
  }

  // ── tools and sandboxes ──
  const sandboxKeys = { e2b: "E2B_API_KEY", daytona: "DAYTONA_API_KEY" } as const;
  const noDocker: string[] = [];
  const forks: string[] = [];
  const keeps: string[] = [];
  const binaries: Array<{ tool: string; what: "chrome" | "ssh" }> = [];
  for (const l of loaded) {
    const p = l.program;
    const tools = new Map(p.tools.map((t) => [t.name, t]));
    const policies = new Map(p.policies.map((x) => [x.name, x]));
    for (const t of [...p.tools, ...p.stores]) {
      const names = t.argList.flatMap((a) => envNames(a.value));
      for (const n of names) need([n], `tool ${t.name} (${t.provider}) in ${l.rel}`);
      if (t.provider === "Chrome") binaries.push({ tool: t.name, what: "chrome" });
      if (t.provider === "Remote") {
        const spec = literalArg(t, 0);
        const backend = backendOf(spec);
        const dockerOnly = ["hosts", "isolation", "secrets"].filter((k) => t.argList.some((a) => a.name === k));
        const has = (k: string) => t.argList.some((a) => a.name === k);
        const at = `tool ${t.name} in ${l.rel}`;
        if (backend === "ssh") binaries.push({ tool: t.name, what: "ssh" });
        else if (backend === "docker") noDocker.push(`${at} is Remote("docker")`);
        else if (backend === "auto") {
          if (dockerOnly.length) noDocker.push(`${at} is Remote("auto") with ${dockerOnly.map((k) => `${k}:`).join(" and ")}, which only a Docker sandbox enforces`);
          else if (!has("apiKey")) need([sandboxKeys.e2b, sandboxKeys.daytona], `${at} is Remote("auto"), which needs a cloud sandbox where there is no Docker`);
        } else if ((backend === "e2b" || backend === "daytona") && !has("apiKey")) need([sandboxKeys[backend]], `${at}`);
      }
      // KV, SQLite and File keep their data where they are declared, so only a path under .halo is on the state volume.
      if (t.provider === "KV" || t.provider === "SQLite" || t.provider === "File") {
        const path = literalArg(t, 0) ?? literalArg(t, "path");
        if (typeof path === "string" && path && !/^https?:|^[a-z0-9+.-]+:\/\//i.test(path)) {
          const norm = path.replace(/^\.\//, "");
          if (!/^\.halo(\/|$)/.test(norm)) add("warn", "store-path", `tool ${t.name} (${t.provider}) in ${l.rel} writes to ${path}, which is not under .halo, so the state volume (or state store) doesn't keep it`, `Put it under .halo/ (for example ".halo/${basename(path)}"), or mount a volume at its folder`);
        }
      }
    }
    for (const a of p.agents) {
      const choice = sandboxChoice(a);
      if (choice.kind === "none") continue;
      const at = `agent ${a.name} in ${l.rel}`;
      const limits = sandboxLimits(a, policies);
      const dockerOnly = Object.keys(limits).filter((k) => k !== "files" && limits[k as keyof typeof limits] !== undefined);
      if (choice.kind === "service") {
        if (choice.service === "docker") noDocker.push(`${at} has sandbox: "docker"`);
        else if (choice.service === "auto") {
          if (dockerOnly.length) noDocker.push(`${at} has sandbox: "auto" with ${dockerOnly.map((k) => `Allow${k[0]!.toUpperCase()}${k.slice(1)}`).join(" and ")}, which only a Docker sandbox enforces`);
          else need([sandboxKeys.e2b, sandboxKeys.daytona], `${at} has sandbox: "auto", which needs a cloud sandbox where there is no Docker`);
        } else need([sandboxKeys[choice.service as "e2b" | "daytona"]], at);
      }
    }
    // Forks and keep(): a fan-out whose branches use a Docker or "auto" sandbox, and `Tool.keep(...)`.
    const remoteKind = (name: string): "docker" | "auto" | undefined => {
      const agent = p.agents.find((a) => a.name === name);
      const choice = agent ? sandboxChoice(agent) : undefined;
      const tool = choice?.kind === "tool" ? tools.get(choice.tool) : tools.get(name);
      const backend = choice?.kind === "service" ? choice.service : tool?.provider === "Remote" ? backendOf(literalArg(tool, 0)) : undefined;
      return backend === "docker" || backend === "auto" ? backend : undefined;
    };
    const walk = (stages: PipelineStage[], pipeline: string) => {
      for (const s of stages) {
        const calls = s.kind === "call" ? [s] : s.kind === "fanout" ? s.stages : s.kind === "branch" ? s.arms.map((a) => a.call) : s.kind === "each" ? [s.call] : [];
        const fan = s.kind === "fanout" || s.kind === "each";
        for (const c of calls) {
          if (c.method === "keep" && tools.get(c.callee)?.provider === "Remote") keeps.push(`${c.callee}.keep in pipeline ${pipeline} (${l.rel})`);
          if (fan && remoteKind(c.callee) === "auto") forks.push(`${c.callee} in pipeline ${pipeline} (${l.rel})`);
        }
      }
    };
    for (const pl of p.pipelines) walk(pl.pipeline, pl.name);
  }

  // ── halo.json's own variables ──
  for (const { name, at } of configEnv(config)) {
    if (at === "token") continue; // the token has its own check
    need([name], `halo.json ${at}`);
  }
  const written = writtenSecrets(config);
  if (written.length) add("warn", "secrets-in-config", `halo.json holds secrets as plain text (${written.join(", ")}), and the image copies halo.json`, `Write "Env.NAME" instead and set NAME on the host`);

  // ── state: what must outlive a restart ──
  const reasons: string[] = [];
  for (const l of loaded) {
    for (const p of entryPipelines(l.program)) {
      const path = pausePath(l.program, p.name);
      const plan = l.plans.find((x) => x.pipeline === p.name);
      const asks = plan?.steps.some((s) => s.kind === "human" || s.effects.some((e) => e.approval));
      if (path || asks) reasons.push(`${p.name} can pause for a person (${path ?? "an approval rule"})`);
      if (p.directives.some((d) => d.name === "thread")) reasons.push(`${p.name} keeps @thread state`);
    }
  }
  const pausable = reasons.some((r) => r.includes("pause"));
  if (config.schedules?.length) reasons.push(`${config.schedules.length} schedule(s) in halo.json remember which slots ran`);
  if (config.watches?.length) reasons.push(`${config.watches.length} watch(es) in halo.json remember what they last saw`);

  return { config, root, findings, needs, validate, loaded, reasons, pausable, noDocker, forks, keeps, binaries, packagesDir: existsSync(join(root, ".halo", "packages")) };
}


/** What `halo deploy init` writes into the files it generates: how to validate, what to set, where state goes. */
export function projectFacts(root: string, env: Record<string, string | undefined> = {}): ProjectFacts {
  const i = inspect(root, env);
  const names = [...i.needs.values()].map((n) => n.names.find((x) => x !== "HALO_API_KEY") ?? n.names[0]!);
  const store = i.config.state?.store;
  return { validate: i.validate, env: [...new Set(names)].sort(), ...(typeof store === "string" && !/^Env\./.test(store) ? { stateStore: store } : {}) };
}

const imageHas = (dockerfile: string | undefined, pattern: RegExp) => !!dockerfile && pattern.test(dockerfile);

export function checkDeploy(options: CheckOptions): CheckReport {
  const root = resolve(options.root);
  const { env } = options;
  const i = inspect(root, env);
  const findings = i.findings;
  const add = (level: Level, id: string, message: string, fix?: string) => findings.push({ level, id, message, ...(fix ? { fix } : {}) });

  // ── the target ──
  let target = options.target;
  let targetFrom: CheckReport["targetFrom"] = target ? "flag" : undefined;
  if (!target) {
    const found = detectTarget(root);
    if (found) {
      target = found.target;
      targetFrom = "files";
      if (found.files.length > 1) add("info", "target", `Found config for ${found.files.join(", ")}; checking ${target}. Pass --target to choose`);
    } else add("info", "target", "No platform config found (compose.yaml, fly.toml, render.yaml, deploy-cloudrun.sh), so the platform checks are skipped", "Run halo deploy init --target docker|fly|render|cloudrun");
  }
  const info = target ? TARGET_INFO[target] : undefined;
  const dockerfile = read(join(root, "Dockerfile"));
  const platformText = target ? candidates(target).map((f) => read(join(root, f))).find((t) => t !== undefined) : undefined;

  // ── the image ──
  if (dockerfile === undefined) add("warn", "dockerfile", "There is no Dockerfile", `Run halo deploy init${target ? ` --target ${target}` : ""}`);
  else if (!/^\s*FROM\s+ghcr\.io\/cmjio\/halo\b/im.test(dockerfile)) add("info", "dockerfile", "The Dockerfile isn't built on ghcr.io/cmjio/halo, so these checks assume it has what that image has (the halo binary, git, pdftotext)");
  else add("ok", "dockerfile", "The Dockerfile builds on the official Halo image");
  if (target && info && platformText === undefined && dockerfile !== undefined) add("warn", "platform-file", `There is no ${info.file} for ${info.label}`, `Run halo deploy init --target ${target}`);

  // ── secrets that would end up in the image ──
  const envFiles = existsSync(root) ? readdirSync(root).filter((f) => /^\.env(\..+)?$/.test(f) && !/\.(example|sample|template)$/.test(f)) : [];
  if (envFiles.length) {
    const ignored = ignoresEnv(read(join(root, ".dockerignore")));
    const upload = target === "cloudrun" ? ignoresEnv(read(join(root, ".gcloudignore")) ?? read(join(root, ".gitignore"))) : true;
    if (!ignored || !upload) {
      add("error", "env-in-image", `${envFiles.join(", ")} would be copied into the image (COPY . .), and with it your keys${!upload ? " (and uploaded by gcloud)" : ""}`, `Add ".env" and ".env.*" to .dockerignore${target === "cloudrun" ? " and .gcloudignore" : ""} (halo deploy init writes them)`);
    } else add("ok", "env-in-image", `${envFiles.join(", ")} stay out of the image`);
  }

  // ── listening: halo.json can pin the address to localhost ──
  if (typeof i.config.host === "string" && /^(127\.|localhost$|::1$)/.test(i.config.host)) {
    add("error", "host", `halo.json "host" is ${i.config.host}, which beats the address a platform's PORT would pick, so nothing outside the container can reach the server`, `Remove "host" from halo.json (a container listens on 0.0.0.0 when PORT is set)`);
  }

  // ── the environment ──
  const isSet = (names: string[]) => names.some((n) => !!env[n]?.trim());
  const needs: EnvNeed[] = [...i.needs.values()].map((n) => ({ ...n, set: isSet(n.names) }));
  // The API token: the operator's, or the people in halo.json "users" (each with their own).
  const cfgToken = typeof i.config.token === "string" ? i.config.token : undefined;
  const cfgTokenEnv = cfgToken && /^Env\.(\w+)$/.exec(cfgToken)?.[1];
  const users = Object.keys(i.config.users ?? {}).length > 0;
  if (!users) {
    const names = ["HALO_SERVE_TOKEN", ...(cfgTokenEnv ? [cfgTokenEnv] : [])];
    needs.unshift({ names, why: ["halo serve listens on every interface in a container, so it refuses to start without a token"], set: (!!cfgToken && !cfgTokenEnv) || isSet(names), level: "error" });
  }
  // A state store needs its bucket's credentials.
  const named = i.config.state?.store;
  const store = named ? (/^Env\.(\w+)$/.exec(named) ? env[/^Env\.(\w+)$/.exec(named)![1]!] : named) : env.HALO_STATE_STORE;
  if (typeof store === "string" && /^s3:\/\//i.test(store)) {
    for (const [names, why] of [[["S3_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID"], "the state store's access key"], [["S3_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY"], "the state store's secret key"]] as Array<[string[], string]>) {
      if (!needs.some((n) => n.names.join() === names.join())) needs.push({ names, why: [why], set: isSet(names), level: "error" });
    }
  }
  const missing = needs.filter((n) => !n.set);
  if (options.skipEnv) {
    add("info", "env", `${needs.length} variable(s) to set on the host (not checked here: --skip-env):\n${needs.map((n) => `    ${n.names.filter((x) => x !== "HALO_API_KEY").join(" or ")}  ${n.why[0]}`).join("\n")}`);
  } else {
    let hinted = false;
    for (const n of missing) {
      const own = n.names.filter((x) => x !== "HALO_API_KEY");
      const label = own.join(" or ") + (n.names.includes("HALO_API_KEY") ? " (or HALO_API_KEY)" : "");
      add(n.level, "env", `${label} is not set: ${n.why.join("; ")}`, n.names[0] === "HALO_SERVE_TOKEN" ? "Set it to a long random string: openssl rand -hex 24" : hinted ? undefined : ((hinted = true), "These are read from this environment (and --env-file). Run the check where the host's values are set, pass --env-file, or pass --skip-env to only list them"));
    }
    if (needs.length && !missing.length) add("ok", "env", `${needs.length} required variable(s) are set`);
  }

  // ── Docker-dependent features ──
  const where = info ? info.label : "a container on a hosting platform";
  if (i.noDocker.length) {
    add("error", "docker", `Needs Docker, which ${where} doesn't have inside the container:\n${i.noDocker.map((s) => `    ${s}`).join("\n")}`, `Use "e2b" or "daytona" sandboxes (and set their key), or run halo serve directly on a machine with Docker. Don't mount the host's Docker socket into Halo's container: every agent with a sandbox would control the host`);
  }
  if (i.keeps.length) add("error", "docker-keep", `keep(fork: n) carries a Docker sandbox's work from a fan-out branch, and ${where} has no Docker: ${i.keeps.join(", ")}`);
  if (i.forks.length) add("warn", "docker-forks", `A fan-out uses an "auto" sandbox: with Docker each branch gets its own forked sandbox, but on E2B or Daytona (all there is on ${where}) the branches share one: ${[...new Set(i.forks)].join(", ")}`);
  for (const b of i.binaries) {
    if (b.what === "chrome" && !imageHas(dockerfile, /chrom(e|ium)/i)) add("error", "binary", `tool ${b.tool} is a Chrome tool, and the Halo image has no browser`, "Install one in the Dockerfile (for example chromium from apt, as root) and set CHROME_PATH; halo deploy init doesn't generate this");
    if (b.what === "ssh" && !imageHas(dockerfile, /openssh-client/i)) add("error", "binary", `tool ${b.tool} is a Remote over SSH, and the Halo image has no ssh program`, "Install it in the Dockerfile (apt-get install openssh-client, as root); halo deploy init doesn't generate this");
  }

  // ── state ──
  if (i.reasons.length && info) {
    const why = i.reasons.slice(0, 3).join("; ");
    if (info.state === "volume") {
      const mounted = platformText !== undefined && platformText.includes(STATE_PATH);
      if (platformText === undefined) add("warn", "state", `State must outlive a restart (${why}); ${info.file} isn't here to show a volume at ${STATE_PATH}`, `Run halo deploy init --target ${target}`);
      else if (!mounted) add("error", "state", `State must outlive a restart (${why}), and ${info.file} mounts nothing at ${STATE_PATH}, so a restart forgets it`, `Mount a volume at ${STATE_PATH} (halo deploy init --target ${target} --force writes one), or set HALO_STATE_STORE to a bucket`);
      else add("ok", "state", `${info.file} mounts a volume at ${STATE_PATH}`);
    } else {
      const named = !!(i.config.state?.store || env.HALO_STATE_STORE || platformText?.includes("HALO_STATE_STORE"));
      if (!named) add("error", "state", `${info.label} has no disk that outlives an instance, and nothing keeps the state (${why})`, "Set HALO_STATE_STORE to s3://<bucket>/<prefix> (or state.store in halo.json): see \"State without a disk\" in the serving guide");
      else add("ok", "state", "State is copied to a bucket (HALO_STATE_STORE)");
    }
  } else if (!info && i.reasons.length) {
    add("info", "state", `State must outlive a restart (${i.reasons.slice(0, 3).join("; ")}): mount a volume at ${STATE_PATH}, or set HALO_STATE_STORE`);
  }
  if (info?.state === "volume" && i.packagesDir) {
    add("warn", "packages", `Installed packages are in .halo/packages, and the volume mounted at ${STATE_PATH} hides what the image has there`, "Deploy with halo push and HALO_PROJECT (the pull puts the packages on the volume), or put the volume's mount somewhere else and set stateDir");
  }

  // ── always-on: schedules and watches need a process that stays up ──
  const timed = (i.config.schedules?.length ?? 0) + (i.config.watches?.length ?? 0) > 0;
  if (timed && target === "fly" && platformText !== undefined && !/auto_stop_machines\s*=\s*("off"|false)/.test(platformText)) {
    add("error", "always-on", "Schedules and watches run inside the server, and fly.toml lets Fly stop an idle machine", 'Set auto_stop_machines = "off" and min_machines_running = 1 under [http_service]');
  }
  if (timed && target === "cloudrun" && platformText !== undefined) {
    const min = /--min-instances\s+(\d+)/.exec(platformText)?.[1];
    if (!min || Number(min) < 1 || /--cpu-throttling\b/.test(platformText)) add("error", "always-on", "Schedules and watches run inside the server, and Cloud Run only keeps an instance with --min-instances 1 and --no-cpu-throttling");
  }
  if (timed && target === "render" && platformText !== undefined && /plan:\s*free\b/.test(platformText)) add("error", "always-on", "Render's free plan spins the service down when idle, so schedules and watches don't run");
  if (target === "render" && i.reasons.length && platformText !== undefined && /plan:\s*free\b/.test(platformText)) add("error", "state", "Render's free plan has no disk, so paused runs are lost on every deploy", "Use a paid plan, or set HALO_STATE_STORE");

  // ── approval links ──
  if (i.pausable) {
    const known = info?.knowsPublicUrl ?? false;
    if (!known && !i.config.publicUrl && !env.HALO_PUBLIC_URL) {
      add("warn", "public-url", `A pipeline can pause for approval, and ${info ? info.label : "this platform"} doesn't tell Halo its address, so approval links would point at an address people can't open`, "Set HALO_PUBLIC_URL (or publicUrl in halo.json) to the address people reach the server at");
    }
  }
  if (i.config.schedules?.some((s) => !s.tz) && !i.config.timezone) {
    add("info", "timezone", "Schedules without a time zone run in UTC (a container's clock)", 'Set "timezone" in halo.json, or "tz" on a schedule');
  }
  if (i.config.stateDir && i.config.stateDir !== ".halo" && info?.state === "volume") {
    add("warn", "state-dir", `halo.json stateDir is ${i.config.stateDir}, but the volume is mounted at ${STATE_PATH}`, `Mount the volume at ${i.config.stateDir}, or leave stateDir at .halo`);
  }

  const errors = findings.filter((f) => f.level === "error").length;
  const warnings = findings.filter((f) => f.level === "warn").length;
  return { root, ...(target ? { target } : {}), ...(targetFrom ? { targetFrom } : {}), findings, env: needs, errors, warnings };
}
