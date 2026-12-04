/**
 * Semantic validation for a parsed Halo program.
 *
 * `parse()` only checks syntax. `validate()` checks that names resolve, that
 * agents are equipped with the tools they use, that `requires` policies exist,
 * and flags constructs the runtime cannot enforce.
 *
 * Types are checked where they are written down: every type name must be a
 * built-in or a declared schema, a field read from a schema-typed parameter
 * must be one of the schema's fields, and a value passed to a pipeline must
 * match the parameter's type when the validator can tell what it is (a literal,
 * or another parameter). Model answers can't be known ahead of time, so the
 * runtime checks a pipeline's output against its return type.
 */

import type { Agent, Arg, CallStage, CondExpr, Loc, ParseResult, PipelineStage, PipelineDeclaration, SchemaDeclaration, ToolDeclaration, Value } from "./types.js";
import {
  BLOCK_CATEGORIES,
  CONTEXT_NAMESPACES,
  DIRECTIVES,
  COMMAND_RULES,
  ENFORCED_RULES,
  MEDIA_FIELDS,
  MEDIA_NAMES,
  MEDIA_TYPE_NAMES,
  HOST_PATTERN,
  RESERVED_SECRET,
  SECRET_NAME,
  scopePath,
  REDACT_CATEGORIES,
  REQUIRE_CHECKS,
  SCHEMA_TYPES,
  SYSTEM_EVENTS,
  SYSTEM_METHODS,
  THREAD_METHODS,
  TOOL_PROVIDERS,
  UNENFORCED_RULES,
  TOOL_RULES,
  TOOL_EFFECTS,
  includes,
  parseDuration,
} from "./builtins.js";
import { PRESET_NAMES, findPreset } from "../runtime/presets.js";
import { DEFAULT_LOCKED, TOOL_ARG_RULES } from "../runtime/tool-rules.js";
import { canBacktrackBadly, FALLBACK_MS, regexProblem, type RegexOptions } from "../runtime/safe-regex.js";
import { sandboxChoice, sandboxProblem } from "../runtime/sandbox-agents.js";
import { patternProblem, patternWarning } from "../runtime/command-rules.js";
import { backendOf } from "../runtime/providers/remote-target.js";
import { scopeFromPolicy } from "../runtime/scopes.js";
import { PARAMETERISED_SQL_PROVIDERS, sqlArgProblem } from "./sql.js";
import { parseCondition, render } from "./index.js";
import { pausePath } from "./pauses.js";
import { formatTypeExpr, isOptionalType, parseTypeExpr, typeNames, type TypeExpr } from "./type-expr.js";
import { AGENT_TYPE, agentParams, isTemplate, specialize, type SpecializeProblem } from "./specialize.js";
import { unionTag } from "../runtime/schema.js";
import { splitToolPath } from "../linker/names.js";
import { WALLET_PATTERN, walletItemProblems, walletNames, walletUnsafeTool } from "../runtime/wallet-rules.js";
import { KEY_ENV_PREFIX, KEY_SETTINGS, keyDeclProblems, keyEnvName } from "../runtime/key-rules.js";
import { reparseChecks } from "../runtime/shell.js";
import { HOSTED_PROVIDER } from "../linker/hosted.js";
import { declaredEffects, effectOverlaps, MCP_DRIFT, MCP_EFFECT_SETTINGS, MCP_OTHER, MCP_PATTERN } from "../runtime/mcp-effects.js";
import { remoteKey, type RemotesLock } from "../remote/types.js";
import { a2aKey, type A2aPins } from "../a2a/types.js";
import { endpointProblem, MCP_DISCOVER, OAUTH_AS, OAUTH_EMAIL_SERVICES, OAUTH_GRANTS, OAUTH_PRESET_NAMES, OAUTH_PRESETS, OAUTH_SETTINGS, OAUTH_TOOL_PROVIDERS } from "../runtime/oauth-presets.js";

/** The calls a stage makes (a fan-out's, an each's, every branch arm's). */
function stageCalls(st: PipelineStage): CallStage[] {
  switch (st.kind) {
    case "call":
      return [st];
    case "fanout":
      return st.stages;
    case "each":
      return [st.call];
    case "branch":
      return st.arms.map((a) => a.call);
    default:
      return [];
  }
}

export interface Diagnostic {
  severity: "error" | "warning";
  message: string;
  line?: number;
  column?: number;
  /** The text the problem is about (a type or field name), on or after `line`, so editors can underline it. */
  token?: string;
  /** The file it's in, for a linked program (from the declaration's `loc.file`). */
  file?: string;
}

export interface ValidateOptions {
  /** Extra tool providers registered at runtime (suppresses "unknown provider" warnings). */
  toolProviders?: string[];
  /** Extra System methods registered at runtime. */
  systemMethods?: string[];
  /** Model prefixes that have an adapter; when given, agents with no matching adapter are flagged. */
  canHandleModel?: (modelId: string) => boolean;
  /** Extra providers (installed packages' http providers with "type": "oauth") whose tools take `auth:`. */
  oauthProviders?: string[];
  /** Pipelines halo.json's schedules, webhooks or watches start: they run as the service, so they can't use an `as: "invoker"` connection. */
  serviceStarted?: string[];
  /** What halo.json and halo.lock say about other Halo instances, for `Halo(...)` tools: when given, their names and calls are checked against it. */
  remotes?: { names: string[]; environments?: string[]; pins: RemotesLock; /** The pins of A2A agents (halo.lock `a2a`), for `A2A(...)` tools: when given, their addresses are checked against it. */ a2a?: A2aPins };
}

export function validate(ast: ParseResult, options: ValidateOptions = {}): Diagnostic[] {
  return new Validator(ast, options).run();
}

class Validator {
  private diags: Diagnostic[] = [];
  private agents: Map<string, ParseResult["agents"][number]>;
  private tools: Map<string, ParseResult["tools"][number]>;
  private policies: Map<string, ParseResult["policies"][number]>;
  private pipelines: Map<string, PipelineDeclaration>;
  private schemas: Map<string, SchemaDeclaration>;
  private ast: ParseResult;
  /** Why a call to a pipeline that takes an agent couldn't be given one. */
  private specializeProblems: SpecializeProblem[];
  /** Pipelines some other pipeline calls (not entry points only). */
  private called = new Set<string>();

  constructor(ast: ParseResult, private options: ValidateOptions) {
    // A pipeline that takes an agent is checked through its copies, one per agent it is called with.
    const specialized = specialize(ast);
    ast = specialized.program;
    this.ast = ast;
    this.specializeProblems = specialized.problems;
    this.called = new Set(ast.pipelines.flatMap((p) => p.pipeline.flatMap(stageCalls)).filter((c) => !c.method).map((c) => c.callee));
    this.agents = new Map(ast.agents.map((m) => [m.name, m]));
    this.tools = new Map([...ast.tools, ...ast.stores].map((t) => [t.name, t]));
    this.policies = new Map(ast.policies.map((g) => [g.name, g]));
    this.pipelines = new Map(ast.pipelines.map((s) => [s.name, s]));
    this.schemas = new Map(ast.schemas.map((sc) => [sc.name, sc]));
    // `sandbox: "docker"` (etc.) makes a tool named <Agent>Sandbox, which policies may name.
    for (const a of ast.agents) {
      const choice = sandboxChoice(a);
      if (choice.kind === "service") this.sandboxTools.add(choice.tool);
    }
  }

  private sandboxTools = new Set<string>();

  private isDeclaredName(name: string): boolean {
    return this.agents.has(name) || this.tools.has(name) || this.policies.has(name) || this.pipelines.has(name);
  }

  private add(severity: Diagnostic["severity"], message: string, loc?: Loc, token?: string) {
    this.diags.push({ severity, message, ...(loc ? { line: loc.line, column: loc.column } : {}), ...(token ? { token } : {}), ...(loc?.file ? { file: loc.file } : {}) });
  }

  /**
   * A regex as the runtime will run it (src/runtime/safe-regex.ts, with the same options).
   * Invalid is an error. One RE2 can't run goes to JavaScript's engine under a time limit, and a
   * check that runs out of time fails closed: a warning, or an error for a deny rule whose
   * pattern has the shape that backtracks for ever, since a model could then get every call refused.
   */
  private checkRegex(what: string, pattern: string, opts: RegexOptions, loc: Loc | undefined, deny: boolean) {
    const r = regexProblem(pattern, opts);
    if ("error" in r) return this.add("error", `${what} is not a valid regular expression`, loc);
    if (r.engine === "re2") return;
    const why = `uses something the linear-time engine can't run (a backreference like \\1, or a lookahead that isn't at the start), so it runs on JavaScript's engine with a ${FALLBACK_MS}ms limit, and a check that runs out of time ${deny ? "refuses the call" : "counts as a violation"}`;
    if (canBacktrackBadly(pattern)) this.add(deny ? "error" : "warning", `${what} ${why}; it also has a nested repeat like (a+)+, which can take exponential time: rewrite it without one or without the backreference/lookahead`, loc);
    else this.add("warning", `${what} ${why}`, loc);
  }

  run(): Diagnostic[] {
    this.checkDuplicates();
    for (const p of this.specializeProblems) this.add("error", p.message, p.loc);
    for (const g of this.ast.policies) this.checkPolicy(g);
    for (const t of this.tools.values()) {
      const known = includes(TOOL_PROVIDERS, t.provider) || this.options.toolProviders?.includes(t.provider);
      if (!known) this.add("warning", `Tool "${t.name}" uses unknown provider "${t.provider}" (register it with runtime.registerToolProvider)`, t.loc);
      if (t.provider === "SQLite") this.checkSqliteTool(t);
      if (t.provider === "Remote") {
        this.checkRemoteSecrets(t);
        this.checkRemoteHostKeys(t);
        this.checkRemoteCommands(t);
      }
      if (t.provider === "Bash") this.checkBashEnv(t);
      if (t.provider === "MCP") this.checkMcp(t);
      if (t.provider === "Halo") this.checkHalo(t);
      if (t.provider === "A2A") this.checkA2A(t);
      if (t.provider === "OAuth") this.checkOAuth(t);
      if (t.provider === "Key") this.checkKey(t);
      this.checkKeyEnv(t);
      this.checkAuthArg(t);
      this.checkArgRules(t);
    }
    for (const m of this.ast.agents) this.checkAgent(m);
    for (const sc of this.ast.schemas) this.checkSchema(sc);
    for (const s of this.ast.pipelines) this.checkPipeline(s);
    this.checkPrivate();
    this.checkWallet();
    this.checkPauses();
    this.checkInvokerStarts();
    const seen = new Set<string>();
    this.diags = this.diags.filter((d) => {
      const key = `${d.severity}|${d.file ?? ""}|${d.line}|${d.message}`;
      return !seen.has(key) && !!seen.add(key);
    });
    return this.diags.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0));
  }

  /** A @private pipeline can only be called from its own file, so one that nothing calls can never run. */
  private checkPrivate() {
    const called = new Set(this.ast.pipelines.flatMap((p) => p.pipeline.flatMap(stageCalls)).map((c) => c.callee));
    for (const p of this.ast.pipelines) {
      if (!p.directives?.some((d) => d.name === "private") || called.has(p.name)) continue;
      // An imported file's pipelines are named by the linker (pkg#File/Name): only a local one is checked.
      if (p.name.includes("#")) continue;
      this.add("warning", `Pipeline "${p.name}" is @private and nothing in this file calls it, so it can never run`, p.loc);
    }
  }

  /**
   * A pipeline called from another can't pause. An approval an agent's policy wants in there can only
   * be answered at once (runtime.onInterrupt, halo run in a terminal); elsewhere (halo serve, halo mcp,
   * halo run without a terminal) it fails the run with APPROVAL_NEEDED. An approval in a top-level
   * stage, or a fan-out, each or branch arm whose branch is the agent, can pause: no warning.
   * (A `|! yield` or `~> listen` in a called pipeline has the same limit; it isn't flagged here.)
   */
  private checkPauses() {
    for (const s of this.ast.pipelines) {
      const warned = new Set<string>();
      for (const st of s.pipeline) {
        for (const c of stageCalls(st)) {
          const isPipeline = !c.method || (c.implicit && !this.agents.has(c.callee) && this.pipelines.has(c.callee));
          if (!isPipeline || warned.has(c.callee) || !this.pipelines.has(c.callee)) continue;
          const path = pausePath(this.ast, c.callee, { approvalsOnly: true });
          if (!path) continue;
          warned.add(c.callee);
          this.add(
            "warning",
            `Pipeline "${s.name}" calls ${c.callee}, which can stop for a person's approval (${path}), but a called pipeline can't pause: it works only where Halo can ask at once (halo run in a terminal, or runtime.onInterrupt), and fails with APPROVAL_NEEDED under halo serve, halo mcp, or halo run without a terminal. Call the agent from this pipeline instead (a top-level stage, a fan-out or each branch, or a branch arm can pause)`,
            c.loc ?? st.loc,
            c.callee,
          );
        }
      }
    }
  }

  /** A SQLite database file is relative to the project folder and stays inside it. */
  private checkSqliteTool(t: { name: string; argList: Arg[]; loc?: Loc }) {
    const path = t.argList.find((a) => !a.name)?.value ?? t.argList.find((a) => a.name === "path")?.value;
    if (path?.kind !== "string" || path.value === ":memory:") return;
    const p = path.value;
    // Walk the segments (no node:path: the validator also runs in the browser playground).
    let depth = 0;
    const climbs = p.split(/[\\/]/).some((seg) => (depth += seg === ".." ? -1 : seg === "." || seg === "" ? 0 : 1) < 0);
    if (/^([\\/~]|[a-zA-Z]:)/.test(p) || climbs) {
      this.add("error", `Tool "${t.name}": SQLite database "${p}" must be a path inside the project folder (relative, not climbing out with ..)`, t.loc);
    }
  }

  private checkDuplicates() {
    const seen = new Map<string, string>();
    const decls: Array<[string, string, Loc | undefined]> = [
      ...this.ast.policies.map((d) => ["policy", d.name, d.loc] as [string, string, Loc | undefined]),
      ...this.ast.tools.map((d) => ["tool", d.name, d.loc] as [string, string, Loc | undefined]),
      ...this.ast.stores.map((d) => ["store", d.name, d.loc] as [string, string, Loc | undefined]),
      ...this.ast.schemas.map((d) => ["schema", d.name, d.loc] as [string, string, Loc | undefined]),
      ...this.ast.agents.map((d) => ["agent", d.name, d.loc] as [string, string, Loc | undefined]),
      ...this.ast.pipelines.map((d) => ["pipeline", d.name, d.loc] as [string, string, Loc | undefined]),
    ];
    for (const [kind, name, loc] of decls) {
      if (name === "System" || name === "Env") this.add("error", `"${name}" is reserved and cannot be declared`, loc);
      const prev = seen.get(name);
      if (prev) this.add("error", `Duplicate declaration "${name}" (already declared as ${prev})`, loc);
      else seen.set(name, kind);
    }
  }

  private checkPolicy(g: ParseResult["policies"][number]) {
    for (const rule of g.rules) {
      if (includes(UNENFORCED_RULES, rule.name)) {
        this.add("warning", `Policy "${g.name}": ${rule.name}(...) is not enforced by the runtime yet`, g.loc);
      } else if (!includes(ENFORCED_RULES, rule.name)) {
        // A misspelled rule would do nothing at all: a policy that silently doesn't apply is worse than one that doesn't load.
        const near = didYouMean(rule.name, [...ENFORCED_RULES, ...UNENFORCED_RULES]);
        this.add("error", `Policy "${g.name}": ${rule.name}(...) is not a policy rule${near ? `; did you mean ${near}?` : ` (rules: ${ENFORCED_RULES.join(", ")})`}`, g.loc, rule.name);
      } else if (rule.name === "Block" || rule.name === "Redact") {
        const known: readonly string[] = rule.name === "Block" ? BLOCK_CATEGORIES : REDACT_CATEGORIES;
        for (const cat of rule.args) {
          if (!known.includes(cat)) {
            const near = didYouMean(cat, known);
            this.add("error", `Policy "${g.name}": ${rule.name}(${cat}) is not a category it can detect${near ? `; did you mean ${near}?` : ` (it knows ${known.join(", ")})`}`, g.loc, cat);
          }
        }
      } else if (rule.name === "Require" && !rule.args.every((a) => includes(REQUIRE_CHECKS, a))) {
        const bad = rule.args.find((a) => !includes(REQUIRE_CHECKS, a))!;
        const near = didYouMean(bad, REQUIRE_CHECKS);
        this.add("error", `Policy "${g.name}": Require(${bad}) is not something it can check${near ? `; did you mean ${near}?` : `; it checks ${REQUIRE_CHECKS.join(", ")} (for a person's approval, use |! yield)`}`, g.loc, bad);
      } else if (rule.name === "Validate" && rule.args.length !== 3) {
        this.add("error", `Policy "${g.name}": Validate needs a field, an operator, and a value, e.g. Validate("amount", "<=", "context.data.limit")`, g.loc);
      } else if (rule.name === "Enforce" && !rule.args.every((a) => a.toUpperCase() === "JSON")) {
        this.add("error", `Policy "${g.name}": Enforce(${rule.args.join(", ")}) can't be checked; only Enforce(JSON) is`, g.loc);
      } else if (rule.name === "MatchRegex") {
        this.checkRegex(`Policy "${g.name}": MatchRegex(${rule.args[0] ?? ""})`, rule.args[0] ?? "", {}, g.loc, false);
      } else if (rule.name === "AllowHosts") {
        if (!rule.args.length) this.add("error", `Policy "${g.name}": AllowHosts(...) needs at least one host, e.g. AllowHosts("pypi.org", "*.pythonhosted.org")`, g.loc);
        for (const h of rule.args) if (!HOST_PATTERN.test(h)) this.add("error", `Policy "${g.name}": AllowHosts(${h}) is not a host name like "pypi.org" or "*.pythonhosted.org"`, g.loc);
      } else if (rule.name === "AllowMedia") {
        if (!rule.args.length) this.add("error", `Policy "${g.name}": AllowMedia(...) needs at least one kind, e.g. AllowMedia(image, pdf)`, g.loc);
        for (const m of rule.args) if (!includes(MEDIA_NAMES, m.toLowerCase())) this.add("error", `Policy "${g.name}": AllowMedia(${m}) is not a kind of media; use ${MEDIA_NAMES.join(", ")}`, g.loc);
      } else if (rule.name === "AllowFiles") {
        if (!rule.args.length) this.add("error", `Policy "${g.name}": AllowFiles(...) needs at least one folder or file, e.g. AllowFiles("src/billing", "test/billing")`, g.loc);
        for (const f of rule.args) if (scopePath(f) === undefined) this.add("error", `Policy "${g.name}": AllowFiles(${f}) should be a path inside the project, like "src/billing" (no leading /, no ..)`, g.loc);
      } else if (rule.name === "AllowSecrets") {
        if (!rule.args.length) this.add("error", `Policy "${g.name}": AllowSecrets(...) needs at least one name, e.g. AllowSecrets("STRIPE_TEST_KEY")`, g.loc);
        for (const n of rule.args) {
          if (!SECRET_NAME.test(n)) this.add("error", `Policy "${g.name}": AllowSecrets(${n}) should be an environment variable name, like STRIPE_TEST_KEY`, g.loc);
          else if (RESERVED_SECRET.test(n)) this.add("error", `Policy "${g.name}": AllowSecrets(${n}): ${n} can't be a secret; it changes how the sandbox or Docker itself runs`, g.loc);
        }
      } else if (rule.name === "AllowWallet" || rule.name === "ApproveWallet") {
        if (!rule.args.length) this.add("error", `Policy "${g.name}": ${rule.name}(...) names wallet items or fields, e.g. ${rule.name}("Card", "Me.email")`, g.loc);
        for (const p of rule.args) {
          if (!WALLET_PATTERN.test(p)) this.add("error", `Policy "${g.name}": ${rule.name}(${p}) should name a Vault, or a Vault's field: "Card", "Card.number" or "Card.*"`, g.loc);
          else if (p !== "*" && this.tools.get(p.split(".")[0]!)?.provider !== "Vault") {
            const vault = p.split(".")[0]!;
            const near = this.tools.has(vault) ? undefined : didYouMean(vault, [...this.tools.values()].filter((x) => x.provider === "Vault").map((x) => x.name));
            if (near) this.add("error", `Policy "${g.name}": ${rule.name}(${p}): ${vault} is not a Vault tool; did you mean ${near}?`, g.loc, vault);
            else this.add("warning", `Policy "${g.name}": ${rule.name}(${p}): ${vault} is not a Vault tool declared here`, g.loc, vault);
          }
        }
      } else if (includes(TOOL_RULES, rule.name)) {
        this.checkToolRule(g, rule);
      } else if (includes(COMMAND_RULES, rule.name)) {
        this.checkCommandRule(g, rule);
      } else if ((rule.name === "MaxWords" || rule.name === "MaxChars" || rule.name === "MaxTokens" || rule.name === "MaxSpend") && !(Number(rule.args[0]) >= 0)) {
        this.add("error", `Policy "${g.name}": ${rule.name} needs a numeric limit`, g.loc);
      }
    }
  }

  /** AllowCommands(Tool, "pattern", ...) and DenyCommands(Tool, "pattern", ...): the tool must be a Remote, each pattern readable. */
  private checkCommandRule(g: ParseResult["policies"][number], rule: { name: string; args: string[] }) {
    const where = `Policy "${g.name}": ${rule.name}`;
    const [named, ...patterns] = rule.args;
    if (!named) return this.add("error", `${where}(...) needs a Remote tool and at least one command pattern, e.g. ${rule.name}(Box, "systemctl status *")`, g.loc);
    if (!patterns.length) {
      this.add("error", `${where}(${named}) needs at least one command pattern, e.g. ${rule.name}(${named}, "systemctl status *")${rule.name === "AllowCommands" ? "; with none, no command is allowed (hide run with AllowTools or DenyTools instead)" : ""}`, g.loc);
    }
    const tool = splitToolPath(named).tool;
    const declared = this.tools.get(tool);
    if (tool !== "*" && !declared && !this.sandboxTools.has(tool)) {
      const near = didYouMean(tool, [...this.tools.values()].filter((x) => x.provider === "Remote").map((x) => x.name));
      this.add(near ? "error" : "warning", `${where}(${named}) names "${tool}", which is not a declared tool${near ? `; did you mean ${near}?` : ""}`, g.loc, tool);
    } else if (declared && declared.provider !== "Remote") {
      this.add("error", `${where}(${named}): ${tool} is a ${declared.provider} tool; command rules are for Remote tools (to limit a ${declared.provider} command, use DenyArgs or a Match on the tool)`, g.loc, tool);
    }
    for (const p of patterns) {
      const problem = patternProblem(p);
      if (problem) this.add("error", `${where}: ${problem}`, g.loc);
      else {
        const warn = rule.name === "AllowCommands" ? patternWarning(p) : undefined;
        if (warn) this.add("warning", `${where}: ${warn}`, g.loc);
      }
    }
  }

  /** A Remote's commands: and denyCommands: (lists of command patterns) and reuse: (true or false, SSH only). */
  private checkRemoteCommands(t: ToolDeclaration) {
    for (const key of ["commands", "denyCommands"]) {
      const arg = t.argList.find((a) => a.name === key)?.value;
      if (!arg) continue;
      const items = arg.kind === "list" ? arg.items : [arg];
      if (!items.length && key === "denyCommands") this.add("error", `Tool "${t.name}": denyCommands: needs at least one pattern`, t.loc);
      if (!items.length && key === "commands") this.add("warning", `Tool "${t.name}": commands: [] allows no command at all, so run can't be used`, t.loc);
      for (const v of items) {
        if (v.kind !== "string") this.add("error", `Tool "${t.name}": ${key}: lists patterns in quotes, like ${key}: ["systemctl status *"]`, t.loc);
        else {
          const problem = patternProblem(v.value);
          if (problem) this.add("error", `Tool "${t.name}": ${key}: ${problem}`, t.loc);
          else if (key === "commands" && patternWarning(v.value)) this.add("warning", `Tool "${t.name}": commands: ${patternWarning(v.value)}`, t.loc);
        }
      }
    }
    const reuse = t.argList.find((a) => a.name === "reuse")?.value;
    if (reuse) {
      if (reuse.kind !== "bool") this.add("error", `Tool "${t.name}": reuse: is true or false`, t.loc);
      else {
        const first = t.argList.find((a) => !a.name)?.value;
        const backend = first?.kind === "string" ? backendOf(first.value) : undefined;
        if (reuse.value && backend && backend !== "ssh") this.add("error", `Tool "${t.name}": reuse: shares a connection to a machine over SSH; ${backend === "auto" ? "a sandbox" : `${backend}`} has none`, t.loc);
      }
    }
  }

  /** A Remote over SSH: accept_new_hosts trusts a first connection to anyone; hostKey: pins instead. */
  private checkRemoteHostKeys(t: ParseResult["tools"][number]) {
    const arg = (name: string) => t.argList.find((a) => a.name === name)?.value;
    const accept = arg("accept_new_hosts");
    if (accept?.kind !== "bool" || accept.value !== true) return;
    if (arg("hostKey")) this.add("error", `Tool "${t.name}": hostKey: pins the host's key, so accept_new_hosts: has nothing to do; drop it`, t.loc);
    else if (!arg("knownHosts")) this.add("warning", `Tool "${t.name}": accept_new_hosts: true trusts whatever key a host shows the first time Halo connects to it, so that first connection could be to someone else; pin the key with hostKey: "SHA256:…" (ssh-keygen -lf on the host's key) or knownHosts: instead`, t.loc);
  }

  /** A Remote's secrets: names environment variables; Env.X there would hand over the value itself. */
  private checkRemoteSecrets(t: ParseResult["tools"][number]) {
    const arg = t.argList.find((a) => a.name === "secrets");
    if (!arg) return;
    const items = arg.value.kind === "list" ? arg.value.items : [arg.value];
    for (const v of items) {
      if (v.kind !== "string") this.add("error", `Tool "${t.name}": secrets: lists names in quotes, like secrets: ["STRIPE_TEST_KEY"]; ${v.kind === "ref" && v.path[0] === "Env" ? `Env.${v.path.slice(1).join(".")} is the value, not the name` : "each entry is a string"}`, t.loc);
      else if (!SECRET_NAME.test(v.value)) this.add("error", `Tool "${t.name}": secrets: "${v.value}" should be an environment variable name, like STRIPE_TEST_KEY`, t.loc);
      else if (RESERVED_SECRET.test(v.value)) this.add("error", `Tool "${t.name}": secrets: ${v.value} can't be a secret; it changes how the sandbox or Docker itself runs`, t.loc);
    }
  }

  /**
   * The wallet: each Vault's settings; each browser's wallet: (Vaults only, no page scripts); a program
   * with a wallet has no tool that runs commands or code as you; and no wallet use where it would run
   * more than once (a fan-out, each, a loop's re-run, @retry).
   */
  private checkWallet() {
    const tools = [...this.tools.values()];
    const vaults = new Set(tools.filter((t) => t.provider === "Vault").map((t) => t.name));
    for (const t of tools) {
      for (const a of t.argList) {
        for (const v of a.value.kind === "list" ? a.value.items : [a.value]) {
          const env = v.kind === "ref" && v.path[0] === "Env" ? v.path.slice(1).join(".") : v.kind === "string" && /^Env\.\w+$/.test(v.value) ? v.value.slice(4) : undefined;
          if (env?.startsWith("HALO_WALLET_")) this.add("error", `Tool "${t.name}": Env.${env} can't be read: HALO_WALLET_ variables move into the wallet when Halo starts, and only a browser with that wallet can type them`, t.loc);
          if (env !== undefined && t.provider === "Vault") this.add("error", `Tool "${t.name}": a Vault holds names, not values (Env.${env} would be a value); its values stay in its source`, t.loc);
        }
      }
      if (t.provider === "Vault") this.checkVault(t);
      const names = walletNames(t);
      if (names) {
        if (!names.length) this.add("error", `Tool "${t.name}": wallet: lists Vault tools, e.g. wallet: [Card]`, t.loc);
        for (const n of names) if (!vaults.has(n)) this.add("error", `Tool "${t.name}": wallet: ${n} is not a Vault tool${this.tools.has(n) ? "" : " declared here"}`, t.loc);
        const script = t.argList.find((a) => a.name === "allowScript")?.value;
        if (script?.kind === "bool" && script.value) this.add("error", `Tool "${t.name}": a browser with a wallet can't run page scripts (allowScript: true): a script could read what was typed`, t.loc);
      }
    }
    const walletTools = new Set(tools.filter((t) => walletNames(t)).map((t) => t.name));
    if (!walletTools.size) {
      if (vaults.size) this.add("warning", `Vault ${[...vaults].join(", ")} ${vaults.size === 1 ? "is" : "are"} in no browser's wallet: (declare one with Chrome(wallet: [${[...vaults][0]}]))`, tools.find((t) => vaults.has(t.name))?.loc);
      return;
    }
    const browser = [...walletTools][0]!;
    for (const t of tools) {
      const why = walletUnsafeTool(t);
      if (why) this.add("error", `Tool "${t.name}" ${why}, so it can't be in the same program as a wallet (${browser} has wallet:): it could read the wallet's source directly. Put the work that needs it in a separate .halo file, run in a separate process (its own halo run, or its own halo serve with its own stateDir)`, t.loc);
    }
    // Where a wallet is used: a call to the browser, an agent that equips it, or a pipeline that does either.
    const walletAgents = new Set(this.ast.agents.filter((a) => (a.equips ?? []).some((e) => walletTools.has(e))).map((a) => a.name));
    for (const a of this.ast.agents) {
      if (walletAgents.has(a.name) && a.directives?.some((d) => d.name === "retry")) {
        this.add("error", `Agent "${a.name}" equips a browser with a wallet, so it can't have @retry: a retry could type and pay again`, a.loc);
      }
    }
    const usesPipeline = new Map<string, boolean>();
    const callUses = (c: CallStage, seen: Set<string>): boolean => walletTools.has(c.callee) || walletAgents.has(c.callee) || pipelineUses(c.callee, seen);
    const pipelineUses = (name: string, seen = new Set<string>()): boolean => {
      if (usesPipeline.has(name)) return usesPipeline.get(name)!;
      const p = this.pipelines.get(name);
      if (!p || seen.has(name)) return false;
      seen.add(name);
      const r = p.pipeline.some((st) => stageCalls(st).some((c) => callUses(c, seen)));
      usesPipeline.set(name, r);
      return r;
    };
    for (const s of this.ast.pipelines) {
      const uses = (c: CallStage) => callUses(c, new Set([s.name]));
      if (s.directives?.some((d) => d.name === "retry") && s.pipeline.some((st) => stageCalls(st).some(uses))) {
        this.add("error", `Pipeline "${s.name}" uses a wallet, so it can't have @retry: a retry could type and pay again`, s.loc);
      }
      s.pipeline.forEach((st, i) => {
        if (st.kind === "fanout" || st.kind === "each") {
          const hit = stageCalls(st).find(uses);
          if (hit) this.add("error", `Pipeline "${s.name}": ${hit.callee} uses a wallet inside ${st.kind === "each" ? "|* each" : "a fan-out (|*)"}, where every branch would type it again (and a person couldn't be asked)`, st.loc ?? hit.loc);
        }
        if (st.kind === "branch") {
          const hit = stageCalls(st).find(uses);
          if (hit) this.add("warning", `Pipeline "${s.name}": ${hit.callee} uses a wallet inside a branch arm, which can't pause for a person's approval; it works only where Halo can ask at once (halo run in a terminal, or runtime.onInterrupt)`, hit.loc);
        }
        if (st.kind === "loop") {
          const to = s.pipeline.findLastIndex((x, j) => j < i && x.kind === "call" && x.callee === st.target);
          const hit = s.pipeline.slice(Math.max(0, to), i).flatMap(stageCalls).find(uses);
          if (hit) this.add("error", `Pipeline "${s.name}": loop(${st.target}, ...) runs ${hit.callee} again, which uses a wallet: it could type and pay again. Move the wallet step after the loop`, st.loc);
        }
      });
    }
  }

  /** A Vault's settings, read from the declaration as written. */
  private checkVault(t: ParseResult["tools"][number]) {
    const KNOWN = ["source", "kind", "fields", "secret", "hosts", "pay_via", "ask", "hint", "serve", "item", "vault"];
    const literal = (v: Value | undefined): unknown =>
      v === undefined ? undefined : v.kind === "string" || v.kind === "number" || v.kind === "bool" ? v.value : v.kind === "list" ? v.items.map((i) => literal(i)) : v.kind === "null" ? null : { kind: v.kind };
    for (const a of t.argList) {
      if (!a.name) this.add("error", `Tool "${t.name}": Vault takes named settings, like Vault(source: "keychain", fields: [...], hosts: [...])`, t.loc);
      else if (!KNOWN.includes(a.name)) {
        const near = didYouMean(a.name, KNOWN);
        this.add("error", `Tool "${t.name}": Vault has no setting "${a.name}"${near ? `; did you mean ${near}?` : ` (it has ${KNOWN.join(", ")})`}`, t.loc, a.name);
      }
    }
    for (const p of walletItemProblems(t.name, (k) => literal(t.argList.find((a) => a.name === k)?.value))) this.add("error", `Tool "${t.name}" (Vault): ${p}`, t.loc);
  }

  /** A Key's settings, read from the declaration as written: where its key is, never the key. */
  private checkKey(t: ParseResult["tools"][number]) {
    const known: readonly string[] = KEY_SETTINGS;
    const literal = (v: Value | undefined): unknown =>
      v === undefined ? undefined : v.kind === "string" || v.kind === "number" || v.kind === "bool" ? v.value : v.kind === "null" ? null : { kind: v.kind };
    for (const a of t.argList) {
      const env = a.value.kind === "ref" && a.value.path[0] === "Env" ? a.value.path.slice(1).join(".") : a.value.kind === "string" && /^Env\.\w+$/.test(a.value.value) ? a.value.value.slice(4) : undefined;
      if (env !== undefined) this.add("error", `Tool "${t.name}": a Key names where its key is, never the key (Env.${env} would be the value). For a key in the environment, write source: "env" and set ${keyEnvName(t.name.slice(t.name.lastIndexOf("#") + 1))}`, t.loc);
      else if (!a.name) this.add("error", `Tool "${t.name}": Key takes named settings, like Key(source: "keychain", alg: "Ed25519")`, t.loc);
      else if (!known.includes(a.name)) {
        const near = didYouMean(a.name, [...known]);
        this.add("error", `Tool "${t.name}": Key has no setting "${a.name}"${near ? `; did you mean ${near}?` : ` (it has ${known.join(", ")})`}`, t.loc, a.name);
      }
    }
    for (const p of keyDeclProblems((k) => literal(t.argList.find((a) => a.name === k)?.value))) this.add("error", `Tool "${t.name}" (Key): ${p}`, t.loc);
  }

  /** HALO_KEY_ variables move into the Key tool when Halo starts: no other tool can name one. */
  private checkKeyEnv(t: ParseResult["tools"][number]) {
    for (const a of t.argList) {
      for (const v of a.value.kind === "list" ? a.value.items : [a.value]) {
        const env = v.kind === "ref" && v.path[0] === "Env" ? v.path.slice(1).join(".") : v.kind === "string" && /^Env\.\w+$/.test(v.value) ? v.value.slice(4) : undefined;
        const listed = (a.name === "env" || a.name === "secrets") && v.kind === "string" ? v.value : undefined;
        const name = env ?? listed;
        if (name?.startsWith(KEY_ENV_PREFIX)) this.add("error", `Tool "${t.name}": ${env !== undefined ? `Env.${name}` : name} can't be read: ${KEY_ENV_PREFIX} variables move into the Key tool when Halo starts, and only a Key with source: "env" can use them`, t.loc);
      }
    }
  }

  /** An MCP declaration's settings: the ones the client reads, and one server (a command or a url). */
  /** An `OAuth(...)` declaration: known settings, a provider Halo knows or endpoints, a client id, a grant. */
  private checkOAuth(t: ParseResult["tools"][number]) {
    const where = `OAuth connection "${t.name}"`;
    const arg = (name: string) => t.argList.find((a) => a.name === name)?.value;
    const lit = (name: string) => ((v) => (v?.kind === "string" ? v.value : undefined))(arg(name));
    if (t.argList.some((a) => !a.name)) this.add("error", `${where} takes named settings, like OAuth(provider: "google", clientId: Env.GOOGLE_CLIENT_ID, scopes: [...])`, t.loc);
    for (const a of t.argList) {
      if (!a.name || includes(OAUTH_SETTINGS, a.name)) continue;
      const near = didYouMean(a.name, OAUTH_SETTINGS);
      this.add("error", `${where} has no setting "${a.name}"${near ? `; did you mean ${near}?` : ` (it has ${OAUTH_SETTINGS.join(", ")})`}`, t.loc, a.name);
    }
    const provider = lit("provider")?.toLowerCase();
    if (arg("provider") && provider === undefined) this.add("error", `${where}: provider: is a name in quotes, e.g. provider: "google"`, t.loc);
    if (provider !== undefined && !OAUTH_PRESET_NAMES.includes(provider)) {
      const near = didYouMean(provider, OAUTH_PRESET_NAMES);
      this.add("error", `${where}: provider "${provider}" is not one Halo knows${near ? `; did you mean "${near}"?` : ` (${OAUTH_PRESET_NAMES.join(", ")}); give authorizeUrl: and tokenUrl: instead`}`, t.loc, provider);
    }
    const preset = provider && OAUTH_PRESETS[provider] ? OAUTH_PRESETS[provider]!(lit("tenant")) : {};
    if (!arg("clientId")) this.add("error", `${where} needs clientId: (your app's client id, e.g. clientId: Env.${t.name.toUpperCase()}_CLIENT_ID). Halo ships none`, t.loc);
    const grantV = arg("grant");
    const grant = grantV === undefined ? "authorization_code" : lit("grant");
    if (grant === undefined || !includes(OAUTH_GRANTS, grant)) {
      const near = grant ? didYouMean(grant, OAUTH_GRANTS) : undefined;
      this.add("error", `${where}: grant "${grant ?? "?"}" is not a grant Halo has${near ? `; did you mean "${near}"?` : ` (${OAUTH_GRANTS.join(", ")})`}`, t.loc, grant);
    }
    const scopes = arg("scopes");
    if (scopes && !(scopes.kind === "list" && scopes.items.every((i) => i.kind === "string")) && scopes.kind !== "string") this.add("error", `${where}: scopes: is a list of strings, e.g. scopes: ["read"]`, t.loc);
    for (const k of ["authorizeUrl", "tokenUrl", "deviceUrl", "revokeUrl"] as const) {
      const v = arg(k);
      if (v?.kind === "string") {
        const problem = endpointProblem(v.value);
        if (problem) this.add("error", `${where}: ${k} ${problem}`, t.loc);
      } else if (v && !(v.kind === "ref" && v.path[0] === "Env")) this.add("error", `${where}: ${k} is a URL in quotes`, t.loc);
    }
    const has = (k: "authorizeUrl" | "tokenUrl" | "deviceUrl") => !!arg(k) || !!preset[k];
    if (!has("tokenUrl")) this.add("error", `${where} needs tokenUrl: (or a provider: Halo knows)`, t.loc);
    if (grant === "authorization_code" && !has("authorizeUrl")) this.add("error", `${where} needs authorizeUrl: for the authorization_code grant`, t.loc);
    if (grant === "device" && !has("deviceUrl")) this.add("error", `${where} needs deviceUrl: for the device grant${provider ? ` (${provider} has none Halo knows)` : ""}`, t.loc);
    if (grant === "client_credentials" && !arg("clientSecret")) this.add("error", `${where} needs clientSecret: for the client_credentials grant (e.g. clientSecret: Env.${t.name.toUpperCase()}_CLIENT_SECRET)`, t.loc);
    // A secret written in the file ends up in git.
    const secret = arg("clientSecret");
    if (secret?.kind === "string" && !/^Env\.\w+$/.test(secret.value)) this.add("warning", `${where}: clientSecret is written in the file; read it from the environment (clientSecret: Env.${t.name.toUpperCase()}_CLIENT_SECRET)`, t.loc);
    if (arg("tenant") && provider !== "microsoft") this.add("warning", `${where}: tenant: is only for provider: "microsoft"`, t.loc);
    this.checkAs(t, where);
  }

  /** `as:` is "service" (one shared token, the default) or "invoker" (the token of the person who started the run). */
  private checkAs(t: ParseResult["tools"][number], where: string) {
    const v = t.argList.find((a) => a.name === "as")?.value;
    if (!v) return;
    if (v.kind !== "string" || !includes(OAUTH_AS, v.value)) this.add("error", `${where}: as: is "service" (one token every run shares, the default) or "invoker" (the token of the person who started the run)`, t.loc, "as");
  }

  /** The invoker connection a tool acts through (`as: "invoker"`), if any. */
  private invokerConnection(toolName: string): string | undefined {
    const t = this.tools.get(toolName);
    if (!t) return undefined;
    const asOf = (d: ParseResult["tools"][number]) => ((v) => (v?.kind === "string" ? v.value : undefined))(d.argList.find((a) => a.name === "as")?.value);
    if (t.provider === "OAuth") return asOf(t) === "invoker" ? t.name : undefined;
    const v = t.argList.find((a) => a.name === "auth")?.value;
    if (!v) return undefined;
    if (t.provider === "MCP" && v.kind === "string" && v.value === MCP_DISCOVER) return asOf(t) === "invoker" ? t.name : undefined;
    const name = v.kind === "ref" ? v.path.join(".") : v.kind === "string" ? v.value : undefined;
    const target = name ? this.tools.get(name) : undefined;
    return target?.provider === "OAuth" && asOf(target) === "invoker" ? target.name : undefined;
  }

  /**
   * A pipeline that schedules, webhooks or watches start (halo.json) runs as the service, with no
   * person to act as: an invoker connection it reaches (directly, through an agent or a called
   * pipeline) can't be used.
   */
  private checkInvokerStarts() {
    for (const name of this.options.serviceStarted ?? []) {
      const p = this.pipelines.get(name);
      if (!p) continue;
      const tools = new Set<string>();
      const seen = new Set<string>();
      const stack = [p];
      while (stack.length) {
        const q = stack.pop()!;
        if (seen.has(q.name)) continue;
        seen.add(q.name);
        for (const st of q.pipeline) {
          for (const c of stageCalls(st)) {
            const callee = this.pipelines.get(c.callee);
            if (callee) stack.push(callee);
            for (const e of this.agents.get(c.callee)?.equips ?? []) tools.add(e);
            tools.add(c.callee);
          }
          if (st.kind === "interrupt") {
            const v = st.argList.find((a) => a.name === "connect")?.value;
            if (v?.kind === "ref") tools.add(v.path.join("."));
          }
        }
      }
      const warned = new Set<string>();
      for (const t of tools) {
        const conn = this.invokerConnection(t);
        if (!conn || warned.has(conn)) continue;
        warned.add(conn);
        this.add("warning", `Pipeline "${name}" is started by a schedule, webhook or watch (halo.json), which runs it as the service, with no person to act as; but ${t === conn ? conn : `${t} uses ${conn}, which`} is as: "invoker". Give it a service connection, or start it from the API or Studio as a user`, p.loc);
      }
    }
  }

  /** A tool's `auth:` names an OAuth declaration, isn't Env, isn't with apiKey:, and is on a provider that can use it. */
  private checkAuthArg(t: ParseResult["tools"][number]) {
    // A package's hosted pipeline (the linker's stub) has an auth: of its own, for the publisher's key.
    if (t.provider === HOSTED_PROVIDER) return;
    const a = t.argList.find((x) => x.name === "auth");
    if (!a) return;
    const where = `Tool "${t.name}"`;
    if (t.provider === "OAuth") return void this.add("error", `${where}: an OAuth connection has no auth: of its own`, t.loc);
    const v = a.value;
    if (v.kind === "ref" && v.path[0] === "Env") return void this.add("error", `${where}: auth: names an OAuth declaration, not Env.${v.path.slice(1).join(".")} (an environment value can't hold a connection)`, t.loc);
    const name = v.kind === "ref" ? v.path.join(".") : v.kind === "string" ? v.value : undefined;
    const target = name ? this.tools.get(name) : undefined;
    const discover = t.provider === "MCP" && v.kind === "string" && name === MCP_DISCOVER;
    if (t.provider === "MCP") {
      const first = t.argList.find((x) => !x.name)?.value;
      const url = t.argList.find((x) => x.name === "url") ?? (first?.kind === "string" && /^https?:\/\//i.test(first.value.trim()) ? first : undefined);
      if (!url) this.add("error", `${where}: auth: is for an MCP server reached by url:; a server run as a command signs in by itself`, t.loc);
    }
    if (discover) {
      // Found from the server's own 401 when someone signs in.
    } else if (!name || !target) {
      const near = name ? didYouMean(name, [...this.tools.values()].filter((x) => x.provider === "OAuth").map((x) => x.name)) : undefined;
      this.add("error", `${where}: auth: ${name ?? "?"} is not an OAuth declaration${near ? `; did you mean ${near}?` : ` (declare one: tool ${name ?? "Google"} : OAuth(provider: ..., clientId: ...))`}${t.provider === "MCP" && v.kind === "string" ? `; or auth: "discover" to find the server's own sign-in` : ""}`, t.loc, name);
    } else if (target.provider !== "OAuth") {
      this.add("error", `${where}: auth: ${name} is a ${target.provider} tool, not an OAuth declaration`, t.loc, name);
    }
    if (t.argList.some((x) => x.name === "apiKey")) this.add("error", `${where} takes auth: or apiKey:, not both`, t.loc);
    const builtin = includes(TOOL_PROVIDERS, t.provider);
    if (builtin && !includes(OAUTH_TOOL_PROVIDERS, t.provider)) {
      this.add("error", `${where}: ${t.provider} can't use auth: (tools that can: ${OAUTH_TOOL_PROVIDERS.join(", ")}, and packages whose manifest says "type": "oauth")`, t.loc);
    } else if (!builtin && this.options.oauthProviders && !this.options.oauthProviders.includes(t.provider)) {
      this.add("warning", `${where}: ${t.provider} doesn't say it signs in with OAuth, so auth: may do nothing`, t.loc);
    }
    if (t.provider === "Email") {
      const via = t.argList.find((x) => x.name === "via")?.value;
      const service = via?.kind === "string" ? via.value.toLowerCase() : "resend";
      if (!includes(OAUTH_EMAIL_SERVICES, service)) this.add("error", `${where}: Email(via: "${service}") signs in with a key or a password; auth: is for via: "gmail" or "outlook"`, t.loc);
    }
  }

  private checkMcp(t: ParseResult["tools"][number]) {
    const KNOWN = ["command", "url", "apiKey", "headers", "env", "cwd", "timeout_ms", "max_ms", "start_ms", "idle_ms", "kill_grace_ms", "max_pages", "max_items", "max_response_bytes", "wallet_safe", "auth", "clientId", "clientSecret", "scopes", "as", ...MCP_EFFECT_SETTINGS, "other", "drift"];
    const positional = t.argList.filter((a) => !a.name);
    // clientId:, clientSecret:, scopes: and as: describe a discovered sign-in; a declared connection has its own.
    const authV = t.argList.find((a) => a.name === "auth")?.value;
    const discover = authV?.kind === "string" && authV.value === MCP_DISCOVER;
    for (const k of ["clientId", "clientSecret", "scopes", "as"]) {
      if (!t.argList.some((a) => a.name === k) || discover) continue;
      this.add("error", `Tool "${t.name}": MCP's ${k}: is for auth: "discover"${authV ? ` (with auth: a declared connection, set ${k}: on that OAuth declaration)` : ""}`, t.loc, k);
    }
    if (discover) {
      const secret = t.argList.find((a) => a.name === "clientSecret")?.value;
      if (secret?.kind === "string" && !/^Env\.\w+$/.test(secret.value)) this.add("warning", `Tool "${t.name}": clientSecret is written in the file; read it from the environment (clientSecret: Env.${t.name.toUpperCase()}_CLIENT_SECRET)`, t.loc);
      if (t.argList.some((a) => a.name === "clientSecret") && !t.argList.some((a) => a.name === "clientId")) this.add("error", `Tool "${t.name}": clientSecret: needs clientId: (without one, Halo registers a public client of its own)`, t.loc);
      this.checkAs(t, `Tool "${t.name}"`);
    }
    if (positional.length > 1) this.add("error", `Tool "${t.name}": MCP takes one server, a command or a URL, as its first argument; the others would be ignored (write the command as one string, e.g. MCP("npx -y @modelcontextprotocol/server-github"))`, t.loc);
    for (const a of t.argList) {
      if (!a.name || KNOWN.includes(a.name)) continue;
      const near = didYouMean(a.name, KNOWN);
      this.add("error", `Tool "${t.name}": MCP has no setting "${a.name}"${near ? `; did you mean ${near}?` : ` (it has ${KNOWN.join(", ")})`}`, t.loc, a.name);
    }
    // Limits and times: a number (an Env reference may stand in for it).
    const NUMBERS: Record<string, string> = { timeout_ms: "of milliseconds, e.g. timeout_ms: 120000", max_ms: "of milliseconds, e.g. max_ms: 120000", start_ms: "of milliseconds, e.g. start_ms: 120000", idle_ms: "of milliseconds, e.g. idle_ms: 120000", kill_grace_ms: "of milliseconds, e.g. kill_grace_ms: 120000", max_pages: "of pages, e.g. max_pages: 200", max_items: "of items, e.g. max_items: 50000", max_response_bytes: "of bytes, e.g. max_response_bytes: 33554432" };
    for (const [name, what] of Object.entries(NUMBERS)) {
      const v = t.argList.find((a) => a.name === name)?.value;
      // idle_ms: 0 means never stop it.
      const zero = name === "idle_ms";
      if (v && v.kind !== "number" && v.kind !== "ref") this.add("error", `Tool "${t.name}": ${name}: is a number ${what}`, t.loc, name);
      else if (v?.kind === "number" && !(v.value > 0 || (zero && v.value === 0))) this.add("error", `Tool "${t.name}": ${name}: must be more than 0${zero ? " (or 0, never)" : ""}`, t.loc, name);
    }
    const env = t.argList.find((a) => a.name === "env");
    if (env?.value.kind === "list") this.checkBashEnv(t);
    this.checkMcpEffects(t);
  }

  /** read:, write:, external: (lists of tool-name patterns), other: and drift:. */
  private checkMcpEffects(t: ParseResult["tools"][number]) {
    const where = `Tool "${t.name}"`;
    const arg = (name: string) => t.argList.find((a) => a.name === name)?.value;
    const patterns: Record<string, string[]> = {};
    for (const effect of MCP_EFFECT_SETTINGS) {
      const v = arg(effect);
      if (!v) continue;
      const items = v.kind === "list" ? v.items : [v];
      for (const item of items) {
        if (item.kind !== "string") this.add("error", `${where}: ${effect}: lists tool names in quotes, e.g. ${effect}: ["list_*", "get_issue"]`, t.loc, effect);
        else if (!MCP_PATTERN.test(item.value)) this.add("error", `${where}: ${effect}: "${item.value}" isn't a tool name pattern (letters, digits, _, -, . and * for any run of characters)`, t.loc, effect);
        else (patterns[effect] ??= []).push(item.value);
      }
    }
    const choice = (name: string, options: readonly string[]) => {
      const v = arg(name);
      if (!v) return undefined;
      if (v.kind === "string" && options.includes(v.value)) return v.value;
      const written = v.kind === "string" ? v.value : v.kind === "ref" ? v.path.join(".") : undefined;
      const near = written ? didYouMean(written, [...options]) : undefined;
      this.add("error", `${where}: ${name}: is one of ${options.map((o) => `"${o}"`).join(", ")}${near ? `; did you mean "${near}"?` : ""}`, t.loc, name);
      return undefined;
    };
    const other = choice("other", MCP_OTHER);
    choice("drift", MCP_DRIFT);
    const declared = declaredEffects((k) => patterns[k] ?? (k === "other" ? other : undefined));
    if (!declared) return;
    for (const overlap of effectOverlaps(declared)) this.add("warning", `${where}: ${overlap}`, t.loc);
    if (other === "hide" && !declared.patterns.length) this.add("warning", `${where}: other: "hide" with no read:, write: or external: hides every tool the server has`, t.loc, "other");
  }

  /** The key a `Halo(...)` tool is pinned under, when its address is written in the file (not read from the environment). */
  private haloKey(t: ParseResult["tools"][number]): string | undefined {
    const url = t.argList.find((a) => !a.name || a.name === "url")?.value;
    const remote = t.argList.find((a) => a.name === "remote")?.value;
    if (remote?.kind === "string") return remoteKey({ remote: remote.value });
    if (url?.kind === "string" && !/^Env\.\w+$/.test(url.value)) return remoteKey({ url: url.value });
    return undefined;
  }

  /** The pipelines a `Halo(...)` tool's `pipelines:` lets it call, or undefined for all of them. */
  private haloFilter(t: ParseResult["tools"][number]): string[] | undefined {
    const v = t.argList.find((a) => a.name === "pipelines")?.value;
    if (!v) return undefined;
    return (v.kind === "list" ? v.items : [v]).flatMap((i) => (i.kind === "string" ? [i.value] : []));
  }

  /** `Halo(...)`: exactly one of url: and remote:, known settings of the right type, a name halo.json knows, and a pin to type its calls against. */
  private checkHalo(t: ParseResult["tools"][number]) {
    const KNOWN = ["url", "remote", "apiKey", "pipelines", "maxCost", "timeout_ms", "max_ms", "hold_ms", "poll_ms", "pin", "insecure"];
    const error = (message: string, token?: string) => this.add("error", `Tool "${t.name}": ${message}`, t.loc, token);
    const setting = (name: string) => t.argList.find((a) => a.name === name)?.value;
    const positional = t.argList.filter((a) => !a.name);
    if (positional.length > 1) error(`Halo takes one address as its first argument; the others would be ignored`);
    if (positional.length && setting("url")) error(`Halo takes its address once: either as the first argument or as url:`);
    const url = positional[0]?.value ?? setting("url");
    const remote = setting("remote");
    if (url && remote) error(`Halo takes url: or remote:, not both`);
    else if (!url && !remote) error(`Halo needs an instance: remote: "finance" (a name from halo.json remotes) or url: "https://finance.corp.example"`);
    for (const a of t.argList) {
      if (!a.name || KNOWN.includes(a.name)) continue;
      const near = didYouMean(a.name, KNOWN);
      error(`Halo has no setting "${a.name}"${near ? `; did you mean ${near}?` : ` (it has ${KNOWN.join(", ")})`}`, a.name);
    }
    if (url && url.kind !== "ref") {
      if (url.kind !== "string" || !/^https?:\/\//i.test(url.value)) {
        if (!(url.kind === "string" && /^Env\.\w+$/.test(url.value))) error(`url: must be an address starting with https://, or Env.NAME for one read from the environment`, "url");
      } else {
        let host: string | undefined;
        try {
          host = new URL(url.value).hostname;
        } catch {}
        const insecure = setting("insecure");
        if (host === undefined) error(`url: "${url.value}" isn't a web address`, "url");
        else if (/^http:/i.test(url.value) && !["127.0.0.1", "localhost", "::1", "[::1]"].includes(host) && !(insecure?.kind === "bool" && insecure.value)) {
          error(`url: ${url.value} is plain http, which would send the token in the clear: use https (insecure: true allows http on a network you trust)`, "url");
        }
      }
    }
    if (remote && remote.kind !== "string") error(`remote: is a name in quotes, like remote: "finance"`, "remote");
    else if (remote?.kind === "string" && this.options.remotes && !this.options.remotes.names.includes(remote.value)) {
      const near = didYouMean(remote.value, this.options.remotes.names);
      error(`remote "${remote.value}" isn't in halo.json remotes${near ? `; did you mean ${near}?` : this.options.remotes.names.length ? ` (it has ${this.options.remotes.names.join(", ")})` : ` (it has none: \`halo remote add ${remote.value}\`)`}`, remote.value);
    }
    const key = setting("apiKey");
    if (key && key.kind !== "ref" && key.kind !== "string") error(`apiKey: is a token, usually apiKey: Env.NAME`, "apiKey");
    const list = setting("pipelines");
    if (list && !(list.kind === "string" || (list.kind === "list" && list.items.every((i) => i.kind === "string")))) error(`pipelines: lists pipeline names in quotes, like pipelines: ["CheckClause"]`, "pipelines");
    for (const name of ["maxCost", "timeout_ms", "max_ms", "hold_ms", "poll_ms"]) {
      const v = setting(name);
      if (!v) continue;
      if (v.kind !== "number" && v.kind !== "ref") error(`${name}: must be a number${name === "maxCost" ? " of US dollars, e.g. maxCost: 0.50" : " of milliseconds"}`, name);
      else if (v.kind === "number" && !(name === "hold_ms" || name === "maxCost" ? v.value >= 0 : v.value > 0)) error(`${name}: must be ${name === "hold_ms" || name === "maxCost" ? "0 or more" : "more than 0"}`, name);
    }
    for (const name of ["pin", "insecure"]) {
      const v = setting(name);
      if (v && v.kind !== "bool") error(`${name}: must be true or false`, name);
    }
    // A call is typed and checked against what was pinned; without a pin, nothing can be.
    const pinSetting = setting("pin");
    const at = this.haloKey(t);
    if (this.options.remotes && at && !(pinSetting?.kind === "bool" && !pinSetting.value)) {
      const pin = this.options.remotes.pins[at];
      if (!pin) this.add("warning", `Tool "${t.name}": ${at} isn't pinned: run \`halo remote lock\` (its calls are typed, planned and checked against the pin in halo.lock)`, t.loc);
      else {
        for (const name of this.haloFilter(t) ?? []) {
          if (!(name in pin.pipelines)) this.add("warning", `Tool "${t.name}": pipelines: names ${name}, which ${pin.instance ?? at} doesn't offer (pinned: ${Object.keys(pin.pipelines).join(", ") || "none"})`, t.loc, name);
        }
      }
    }
  }

  /** A call to a pipeline on another instance: it must be one the pin lists (and `pipelines:` allows), with the arguments it takes. */
  private checkHaloCall(tool: ParseResult["tools"][number], call: CallStage, where: string) {
    const at = this.haloKey(tool);
    const pin = at ? this.options.remotes?.pins[at] : undefined;
    const pinSetting = tool.argList.find((a) => a.name === "pin")?.value;
    if (!pin || !call.method || (pinSetting?.kind === "bool" && !pinSetting.value)) return;
    const filter = this.haloFilter(tool);
    const may = Object.entries(pin.pipelines).filter(([name]) => !filter || filter.includes(name));
    const found = may.find(([name]) => name === call.method)?.[1];
    const target = `${call.callee}.${call.method}`;
    if (!found) {
      const near = didYouMean(call.method, may.map(([name]) => name));
      this.add("error", `${where}: ${target} isn't a pipeline ${tool.name} can call${near ? `; did you mean ${near}?` : ` (${may.map(([name]) => name).join(", ") || "none"}${filter ? `, from pipelines: ${filter.join(", ")}` : ""} of ${pin.instance ?? at}'s pinned pipelines)`}`, call.loc, call.method);
      return;
    }
    const params = found.params;
    const signature = `${target}(${params.map((p) => `${p.name}: ${p.type}`).join(", ")})`;
    const positional = call.argList.filter((a) => !a.name).length;
    if (positional > params.length) this.add("error", `${where}: ${target} takes ${params.length} argument${params.length === 1 ? "" : "s"}, but ${positional} are given: ${signature}`, call.loc);
    for (const a of call.argList) {
      if (a.name && !params.some((p) => p.name === a.name)) this.add("error", `${where}: ${target} has no parameter "${a.name}": ${signature}`, call.loc, a.name);
    }
    // With no positional argument, the flowing value fills the first parameter. A parameter written `T?` may be left out.
    const missing = params.filter((p, i) => i >= positional && !(positional === 0 && i === 0) && !call.argList.some((a) => a.name === p.name) && !isOptionalType(p.type));
    if (missing.length) this.add("error", `${where}: ${target}(...) needs ${missing.map((p) => `"${p.name}"`).join(", ")}: ${signature}`, call.loc);
  }

  /**
   * `A2A(...)`: the agent's address, the effect a call may have (required: a remote agent can't say what
   * it does, so the declaration does), known settings of the right type, a pin for its agent card, and
   * a cost the plan can count.
   */
  private checkA2A(t: ParseResult["tools"][number]) {
    const KNOWN = ["url", "skill", "effects", "maxCost", "apiKey", "pin", "timeout_ms", "max_ms", "hold_ms", "poll_ms", "idempotent", "insecure"];
    const error = (message: string, token?: string) => this.add("error", `Tool "${t.name}": ${message}`, t.loc, token);
    const warn = (message: string, token?: string) => this.add("warning", `Tool "${t.name}": ${message}`, t.loc, token);
    const setting = (name: string) => t.argList.find((a) => a.name === name)?.value;
    const positional = t.argList.filter((a) => !a.name);
    if (positional.length > 1) error(`A2A takes one address as its first argument; the others would be ignored`);
    if (positional.length && setting("url")) error(`A2A takes its address once: either as the first argument or as url:`);
    const url = positional[0]?.value ?? setting("url");
    if (!url) error(`A2A needs the agent's address: url: "https://hr-agents.corp.example"`);
    for (const a of t.argList) {
      if (!a.name || KNOWN.includes(a.name)) continue;
      const near = didYouMean(a.name, KNOWN);
      error(`A2A has no setting "${a.name}"${near ? `; did you mean ${near}?` : ` (it has ${KNOWN.join(", ")})`}`, a.name);
    }
    if (url && url.kind !== "ref") {
      if (url.kind !== "string" || !/^https?:\/\//i.test(url.value)) {
        if (!(url.kind === "string" && /^Env\.\w+$/.test(url.value))) error(`url: must be an address starting with https://, or Env.NAME for one read from the environment`, "url");
      } else {
        let host: string | undefined;
        try {
          host = new URL(url.value).hostname;
        } catch {}
        const insecure = setting("insecure");
        if (host === undefined) error(`url: "${url.value}" isn't a web address`, "url");
        else if (/^http:/i.test(url.value) && !["127.0.0.1", "localhost", "::1", "[::1]"].includes(host) && !(insecure?.kind === "bool" && insecure.value)) {
          error(`url: ${url.value} is plain http, which would send the token in the clear: use https (insecure: true allows http on a network you trust)`, "url");
        }
      }
    }
    const effects = setting("effects");
    if (!effects) error(`effects: is required, one of ${TOOL_EFFECTS.map((e) => `"${e}"`).join(", ")}: Halo can't see what a remote agent does, so the declaration says what a call may do`);
    else if (effects.kind !== "string" || !includes(TOOL_EFFECTS, effects.value)) {
      const near = effects.kind === "string" ? didYouMean(effects.value, TOOL_EFFECTS) : undefined;
      error(`effects: is one of ${TOOL_EFFECTS.map((e) => `"${e}"`).join(", ")}, written in quotes in the file (not read from the environment)${near ? `; did you mean "${near}"?` : ""}`, "effects");
    }
    const skill = setting("skill");
    if (skill && skill.kind !== "string") error(`skill: is the id of one of the agent's skills, in quotes`, "skill");
    const key = setting("apiKey");
    if (key && key.kind !== "ref" && key.kind !== "string") error(`apiKey: is a token, usually apiKey: Env.NAME`, "apiKey");
    else if (key?.kind === "string" && !/^Env\.\w+$/.test(key.value)) warn(`apiKey is written in the file; read it from the environment (apiKey: Env.${t.name.toUpperCase()}_TOKEN)`, "apiKey");
    for (const name of ["maxCost", "timeout_ms", "max_ms", "hold_ms", "poll_ms"]) {
      const v = setting(name);
      if (!v) continue;
      if (v.kind !== "number" && v.kind !== "ref") error(`${name}: must be a number${name === "maxCost" ? " of US dollars, e.g. maxCost: 0.25" : " of milliseconds"}`, name);
      else if (v.kind === "number" && !(name === "hold_ms" || name === "maxCost" ? v.value >= 0 : v.value > 0)) error(`${name}: must be ${name === "hold_ms" || name === "maxCost" ? "0 or more" : "more than 0"}`, name);
    }
    for (const name of ["pin", "insecure", "idempotent"]) {
      const v = setting(name);
      if (v && v.kind !== "bool") error(`${name}: must be true or false`, name);
    }
    // A remote agent reports no cost: only the declaration can give `halo plan` a worst case.
    if (!setting("maxCost")) warn(`the plan can't bound this call's cost: add maxCost: (what you accept one call to cost; the agent reports no cost, so Halo can't enforce it)`, "maxCost");

    const pinSetting = setting("pin");
    const at = this.a2aPinKey(t);
    if (this.options.remotes?.a2a && at && !(pinSetting?.kind === "bool" && !pinSetting.value)) {
      const pin = this.options.remotes.a2a[at];
      if (!pin) warn(`${at} isn't pinned: run \`halo a2a lock\` (calls are refused if the agent's card changes from the pin in halo.lock)`);
      else if (skill?.kind === "string" && pin.skills.length && !pin.skills.some((s) => s.id === skill.value)) {
        warn(`skill: names ${skill.value}, which ${pin.name} doesn't list (pinned: ${pin.skills.map((s) => s.id).join(", ")})`, skill.value);
      }
    }
  }

  /** The key an `A2A(...)` tool is pinned under, when its address is written in the file (not read from the environment). */
  private a2aPinKey(t: ParseResult["tools"][number]): string | undefined {
    const url = t.argList.find((a) => !a.name || a.name === "url")?.value;
    return url?.kind === "string" && !/^Env\.\w+$/.test(url.value) ? a2aKey(url.value) : undefined;
  }

  /** A call to an `A2A(...)` tool: `ask` or `send`, with the arguments they take. */
  private checkA2ACall(tool: ParseResult["tools"][number], call: CallStage, where: string) {
    const target = `${call.callee}.${call.method}`;
    if (call.method && !["ask", "send"].includes(call.method)) {
      const near = didYouMean(call.method, ["ask", "send"]);
      this.add("error", `${where}: ${tool.name} is an A2A agent, which has ask and send (the same method), not ${call.method}${near ? `; did you mean ${near}?` : ""}`, call.loc, call.method);
      return;
    }
    const takes = ["message", "data", "skill", "context"];
    for (const a of call.argList) {
      if (a.name && !takes.includes(a.name)) this.add("error", `${where}: ${target} has no argument "${a.name}" (it takes ${takes.join(", ")})`, call.loc, a.name);
    }
    if (call.argList.filter((a) => !a.name).length > 1) this.add("error", `${where}: ${target} takes the message as its one positional argument; pass the rest by name`, call.loc);
  }

  /** A Bash env: list names variables to pass on; Env.X there would be the value, not a name. */
  private checkBashEnv(t: ParseResult["tools"][number]) {
    const arg = t.argList.find((a) => a.name === "env");
    if (!arg || arg.value.kind !== "list") return;
    for (const v of arg.value.items) {
      if (v.kind !== "string") {
        const why = v.kind === "ref" && v.path[0] === "Env" ? `Env.${v.path.slice(1).join(".")} is the value, not the name` : "each entry is a string";
        this.add("error", `Tool "${t.name}": env: lists names in quotes, like env: ["DATABASE_URL"]; ${why}`, t.loc);
      } else if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.value)) {
        this.add("error", `Tool "${t.name}": env: "${v.value}" should be an environment variable name, like DATABASE_URL`, t.loc);
      }
    }
  }

  /** Tool rules name tools by pattern ("Repo", "Repo.create_pr", "Repo.*") or effects (read, write, external). */
  private checkToolRule(g: ParseResult["policies"][number], rule: { name: string; args: string[] }) {
    const args = rule.args;
    if (!args.length) return this.add("error", `Policy "${g.name}": ${rule.name}(...) needs at least one ${rule.name.endsWith("Effects") ? "effect" : "tool"}`, g.loc);
    if (rule.name === "AllowEffects" || rule.name === "ApproveEffects") {
      for (const e of args) if (!includes(TOOL_EFFECTS, e)) this.add("error", `Policy "${g.name}": ${rule.name}(${e}): effects are ${TOOL_EFFECTS.join(", ")}`, g.loc);
      return;
    }
    if (rule.name === "DenyArgs") {
      if (args.length !== 2 && args.length !== 3) this.add("error", `Policy "${g.name}": DenyArgs needs a tool pattern, optionally an argument name, and a regular expression, e.g. DenyArgs("Shell.run", "command", "rm\\s+-rf")`, g.loc);
      else this.checkRegex(`Policy "${g.name}": DenyArgs(${rule.args.at(-1)})`, args.at(-1)!, { ignoreCase: true }, g.loc, true);
    }
    const patterns = rule.name === "DenyArgs" ? args.slice(0, 1) : args;
    for (const pattern of patterns) {
      const tool = splitToolPath(pattern).tool;
      if (tool !== "*" && !this.tools.has(tool) && !this.sandboxTools.has(tool)) {
        const near = didYouMean(tool, [...this.tools.keys(), ...this.sandboxTools]);
        if (near) this.add("error", `Policy "${g.name}": ${rule.name}(${pattern}) names "${tool}", which is not a declared tool; did you mean ${near}?`, g.loc, tool);
        else this.add("warning", `Policy "${g.name}": ${rule.name}(${pattern}) names "${tool}", which is not a declared tool`, g.loc, tool);
      }
    }
  }

  /** `& Fixed(...) & Match(...) & Locked(...) & Unlocked(...)` on a tool declaration. */
  private checkArgRules(t: ToolDeclaration) {
    const name = (v: Value | undefined) => (v?.kind === "string" && v.value ? v.value : undefined);
    const fixed = new Set<string>();
    for (const rule of t.rules ?? []) {
      const where = `Tool "${t.name}": ${rule.name}`;
      if (!includes(TOOL_ARG_RULES, rule.name)) {
        this.add("error", `${where} is not a rule a tool can have (use ${TOOL_ARG_RULES.join(", ")}; policies go on agents with \`requires\`)`, t.loc);
      } else if (rule.name === "Fixed") {
        const arg = name(rule.args[0]);
        if (rule.args.length !== 2 || !arg) this.add("error", `${where} needs an argument name and its value, e.g. Fixed("currency", "USD")`, t.loc);
        else if (rule.args[1]!.kind === "context") this.add("error", `${where}("${arg}", …): a fixed value is the same for every run, so it can't read context`, t.loc);
        else if (fixed.has(arg)) this.add("error", `${where}("${arg}", …) is written twice`, t.loc);
        else {
          fixed.add(arg);
          const v = rule.args[1]!;
          const env = v.kind === "ref" && v.path[0] === "Env" ? v.path.slice(1).join(".") : v.kind === "string" && /^Env\.\w+$/.test(v.value) ? v.value.slice(4) : undefined;
          // A GET sends its arguments in the URL, which servers, proxies and browsers log. Only for a
          // value whose name (or argument's name) says it's a secret: Env.REGION in a URL is fine.
          const secret = /key|token|secret|pass|pwd|auth|cred|sig/i;
          if (env && (t.provider === "REST" || t.provider === "GET") && (secret.test(env) || secret.test(arg))) {
            this.add("warning", `${where}("${arg}", Env.${env}) puts the secret in the URL's query string, where server and proxy logs keep it. Send it in a header instead: apiKey: Env.${env} sends "Authorization: Bearer …" (ignore this if the service only takes the key in the URL)`, t.loc);
          }
        }
      } else if (rule.name === "Match") {
        const pattern = rule.args[1];
        if (rule.args.length !== 2 || !name(rule.args[0]) || pattern?.kind !== "string") this.add("error", `${where} needs an argument name and a regular expression for its whole value, e.g. Match("amount", "\\\\d+")`, t.loc);
        else this.checkRegex(`${where}("${name(rule.args[0])}", ${JSON.stringify(pattern.value)})`, pattern.value, { whole: true, dotAll: true }, t.loc, false);
      } else {
        if (!rule.args.length || rule.args.some((a) => !name(a))) this.add("error", `${where} needs argument names, e.g. ${rule.name}("path")`, t.loc);
        if (rule.name === "Unlocked") {
          const defaults = DEFAULT_LOCKED[t.provider] ?? [];
          const locked = new Set((t.rules ?? []).filter((r) => r.name === "Locked").flatMap((r) => r.args.map(name)));
          for (const a of rule.args) {
            const arg = name(a);
            if (arg && locked.has(arg)) this.add("error", `Tool "${t.name}": "${arg}" is both Locked and Unlocked`, t.loc);
            else if (arg && !defaults.includes(arg)) this.add("warning", `Tool "${t.name}": Unlocked("${arg}") changes nothing: a ${t.provider} tool doesn't lock "${arg}"`, t.loc);
          }
        }
      }
    }
  }

  private checkAgent(m: ParseResult["agents"][number]) {
    for (const r of m.requires ?? []) {
      if (!this.policies.has(r)) this.add("error", `Agent "${m.name}" requires undefined policy "${r}"`, m.loc);
    }
    for (const e of m.equips ?? []) {
      if (!this.tools.has(e)) this.add("error", `Agent "${m.name}" equips undefined tool "${e}"`, m.loc);
      else if (this.tools.get(e)!.provider === "OAuth") this.add("error", `Agent "${m.name}" equips ${e}, an OAuth connection: equip the tool that uses it (one with auth: ${e}) instead`, m.loc, e);
    }
    const sandbox = sandboxProblem(m, this.tools, this.policies);
    if (sandbox) this.add("error", sandbox, m.loc);
    if (m.params.preset !== undefined && !findPreset(m.params.preset)) {
      this.add("error", `Agent "${m.name}": unknown preset "${m.params.preset}" (use ${PRESET_NAMES.join(", ")})`, m.loc);
    }
    if (this.options.canHandleModel && !this.options.canHandleModel(m.modelId)) {
      this.add("warning", `Agent "${m.name}": no adapter handles model "${m.modelId}"`, m.loc);
    }
    for (const d of m.directives ?? []) {
      this.checkDirective(d, m.loc, "agent");
      if (d.name === "shadow") {
        const target = d.value;
        if (target === m.name) this.add("error", `Agent "${m.name}" cannot shadow itself`, m.loc);
        else if (!this.agents.has(target) && !/[-/]/.test(target)) {
          this.add("warning", `@shadow(${target}) on "${m.name}": "${target}" is not a defined agent or model, so it will never run`, m.loc);
        }
      }
      if (d.name === "cascade") {
        const seen = new Set([m.modelId]);
        for (const target of d.value ? d.value.split(/\s*,\s*/).filter(Boolean) : []) {
          const model = this.agents.get(target)?.modelId ?? target;
          if (!this.agents.has(target) && !/[-/]/.test(target)) {
            this.add("error", `@cascade(${d.value}) on "${m.name}": "${target}" is not a model id or a defined agent`, m.loc);
          } else if (seen.has(model)) {
            this.add("warning", `@cascade on "${m.name}": "${model}" is already ${model === m.modelId ? "the agent's own model" : "earlier in the cascade"}, so it adds nothing`, m.loc);
          } else if (this.options.canHandleModel && !this.options.canHandleModel(model)) {
            this.add("warning", `@cascade on "${m.name}": no adapter handles model "${model}"`, m.loc);
          }
          seen.add(model);
        }
      }
    }
  }

  private checkDirective(d: { name: string; value: string; args?: string[] }, loc: Loc | undefined, on: "agent" | "pipeline") {
    if (!includes(DIRECTIVES, d.name)) {
      const near = didYouMean(d.name, DIRECTIVES);
      this.add("error", `@${d.name} is not a directive${near ? `; did you mean @${near}?` : ` (directives: ${DIRECTIVES.map((x) => "@" + x).join(", ")})`}`, loc, d.name);
      return;
    }
    const args = d.value ? d.value.split(/\s*,\s*/) : [];
    if (d.name === "timeout" && !(args.length === 1 && parseDuration(args[0]!) > 0)) {
      this.add("error", `@timeout needs one duration, e.g. @timeout(30s)`, loc);
    }
    if (d.name === "retry") {
      const [count, delay] = args;
      if (!count || !/^\d+$/.test(count) || (delay !== undefined && !(parseDuration(delay) >= 0))) {
        this.add("error", `@retry needs a count and optional delay, e.g. @retry(3, 2s)`, loc);
      }
    }
    if (d.name === "shadow" && args.length !== 1) this.add("error", `@shadow needs exactly one target`, loc);
    if (d.name === "shadow" && on === "pipeline") this.add("warning", `@shadow only applies to agents`, loc);
    if (d.name === "cascade" && !args.length) this.add("error", `@cascade needs at least one model to move up to, e.g. @cascade(anthropic/claude-opus-4-5)`, loc);
    if (d.name === "cascade" && on === "pipeline") this.add("warning", `@cascade only applies to agents`, loc);
    if (d.name === "checkpoint" && on === "agent") this.add("warning", `@checkpoint only applies to pipelines`, loc);
    if (d.name === "private" && on === "agent") this.add("error", `@private only applies to pipelines`, loc);
    if (d.name === "private" && (d.value || d.args?.length)) this.add("error", `@private takes no arguments`, loc);
    if (d.name === "thread" && on === "agent") this.add("warning", `@thread only applies to pipelines`, loc);
    if (d.name === "expect") {
      if (on === "agent") this.add("warning", `@expect only applies to pipelines`, loc);
      if (!d.args?.length) this.add("error", `@expect needs at least one condition, e.g. @expect("output.labels.length <= 3")`, loc);
      for (const text of d.args ?? []) {
        const parsed = parseCondition(text);
        if (parsed.errors.length) this.add("error", `@expect condition "${text}" is not valid: ${parsed.errors.join("; ")}`, loc);
      }
    }
    if (d.name === "thread" && (args.length < 1 || args.length > 2)) this.add("error", `@thread needs the input that keys the thread, and optionally a thread name, e.g. @thread(user_id) or @thread(user_id, Support)`, loc);
  }

  private checkSchema(sc: SchemaDeclaration) {
    if (includes(MEDIA_TYPE_NAMES, sc.name)) this.add("warning", `Schema "${sc.name}" replaces the built-in ${sc.name} type in this program: a value of it is an object with these fields, not a file`, sc.loc);
    const names = new Set<string>();
    for (const f of sc.fields) {
      if (names.has(f.name)) this.add("error", `Schema "${sc.name}": duplicate field "${f.name}"`, sc.loc);
      names.add(f.name);
      this.checkTypeName(f.type, `Schema "${sc.name}": field "${f.name}"`, sc.loc);
    }
    if (sc.alias !== undefined) {
      this.checkTypeName(sc.alias, `Schema "${sc.name}"`, sc.loc);
      const loop = this.aliasLoop(sc.name);
      if (loop) this.add("error", `Schema "${sc.name}" is defined in terms of itself (${loop.join(" -> ")})`, sc.loc, sc.name);
    }
  }

  /** The chain of names a `schema A = B | ...` comes back to itself through, if it does. */
  private aliasLoop(name: string, path: string[] = []): string[] | undefined {
    if (path.includes(name)) return [...path.slice(path.indexOf(name)), name];
    const alias = this.schemas.get(name)?.alias;
    if (alias === undefined) return undefined;
    for (const term of parseTypeExpr(alias).terms) {
      if (term.kind !== "named") continue;
      const loop = this.aliasLoop(term.name, [...path, name]);
      if (loop) return loop;
    }
    return undefined;
  }

  /**
   * Every name in a written type (`Array<Profile>`) should be a built-in type or a declared schema.
   * A near miss of one (`Numbr`, `Profil`) is an error. Any other name is a warning: it documents
   * the value but isn't checked, as `Report` or `GitHub.PullRequest` often do.
   */
  private checkTypeName(type: string, what: string, loc?: Loc, options: { agent?: boolean } = {}) {
    const known = [...SCHEMA_TYPES, ...this.schemas.keys()];
    const expr = parseTypeExpr(type);
    // `Result<T>` is a pipeline's output checked as T: one type inside, or none (`Result` is unchecked).
    this.eachTerm(expr, (term) => {
      if (term.name === "Result" && term.args.length > 1) this.add("error", `${what}: Result<...> takes one type, the output's (Result<Reply>); it has no error type, because a failed run is an error, not a value`, loc, "Result");
    });
    this.checkUnions(expr, what, loc);
    for (const t of typeNames(type)) {
      if (known.includes(t)) continue;
      // `Agent` is not a type of value: a parameter of that type takes the name of an agent (see specialize.ts).
      if (t === AGENT_TYPE) {
        if (!options.agent) this.add("error", `${what}: Agent is only the type of a pipeline's parameter that takes an agent`, loc, t);
        continue;
      }
      const near = known.find((k) => nearMiss(t, k));
      if (near) this.add("error", `${what}: "${t}" is not a type; did you mean "${near}"?`, loc, t);
      else this.add("warning", `${what}: "${t}" is not a declared schema, so it isn't checked (declare \`schema ${t} { ... }\`, or use ${SCHEMA_TYPES.join(", ")})`, loc, t);
    }
  }

  /** Calls `fn` on every named term of a type, at any depth. */
  private eachTerm(expr: TypeExpr, fn: (term: { name: string; args: TypeExpr[] }) => void) {
    for (const term of expr.terms) {
      if (term.kind !== "named") continue;
      fn(term);
      for (const arg of term.args) this.eachTerm(arg, fn);
    }
  }

  /** A union of schemas needs a field that says which one a value is: the same name in each, holding a different fixed string. */
  private checkUnions(expr: TypeExpr, what: string, loc?: Loc) {
    const members = expr.terms.flatMap((t) => (t.kind === "named" && !t.args.length && this.schemas.get(t.name)?.alias === undefined && this.schemas.has(t.name) ? [t.name] : []));
    if (members.length > 1 && !unionTag(expr.terms, (n) => this.schemas.get(n))) {
      const example = members.slice(0, 2).map((m) => `kind: "${m.replace(/^./, (c) => c.toLowerCase())}" in ${m}`).join(" and ");
      this.add("error", `${what}: ${members.join(" | ")} can't be told apart. Give each a field of the same name that holds a different fixed string, e.g. ${example}`, loc, members[0]);
    }
    this.eachTerm(expr, (term) => term.args.forEach((a) => this.checkUnions(a, what, loc)));
  }

  /** The strings a type allows, when it is a set of fixed strings (`"low" | "high"`, or a name for one). */
  private enumValues(type: string, depth = 0): string[] | undefined {
    if (depth > 8) return undefined;
    const out: string[] = [];
    for (const term of parseTypeExpr(type).terms) {
      if (term.kind === "literal") out.push(term.value);
      else {
        const alias = !term.args.length ? this.schemas.get(term.name)?.alias : undefined;
        const inner = alias === undefined ? undefined : this.enumValues(alias, depth + 1);
        if (!inner) return undefined;
        out.push(...inner);
      }
    }
    return out;
  }

  // ── Types of values in a pipeline ──

  /** The declared type of `path` read from a parameter (`p`, `p.address.city`), or undefined if it isn't a parameter. Reports fields the schema doesn't have. */
  private paramPathType(path: string[], s: PipelineDeclaration, loc?: Loc, report = true): string | undefined {
    const param = s.params.find((p) => p.name === path[0]);
    if (!param) return undefined;
    let type = param.type;
    for (const [i, field] of path.slice(1).entries()) {
      const schema = this.schemas.get(baseType(type));
      if (!schema && kindOf(baseType(type), this.schemas) === "media" && !/[<]/.test(type)) {
        // A file's fields are fixed.
        const known = MEDIA_FIELDS[field];
        if (!known && report) {
          const read = path.slice(0, i + 2).join(".");
          this.add("error", `Pipeline "${s.name}": ${read}: "${field}" is not something ${article(baseType(type))} has (it has ${Object.keys(MEDIA_FIELDS).join(", ")})`, loc, read);
        }
        if (!known) return "";
        type = known;
        continue;
      }
      if (!schema || schema.alias !== undefined) return ""; // not a schema (Object, Any, a union, ...): fields aren't known
      const f = schema.fields.find((x) => x.name === field);
      if (!f) {
        if (!report) return "";
        const read = path.slice(0, i + 2).join(".");
        this.add("error", `Pipeline "${s.name}": ${read}: "${field}" is not a field of ${schema.name} (it has ${schema.fields.map((x) => x.name).join(", ") || "no fields"})`, loc, read);
        return "";
      }
      type = f.type;
    }
    return type;
  }

  /** The type of a value as written, when the validator can tell: a literal, or a parameter (`p.age`, `context.input.p.age`). */
  private valueType(v: Value, s: PipelineDeclaration): string {
    switch (v.kind) {
      case "string":
        return "String";
      case "number":
        return Number.isInteger(v.value) ? "Integer" : "Number";
      case "bool":
        return "Boolean";
      case "list":
        return "List";
      case "ref":
        return this.paramPathType(v.path, s, undefined, false) ?? "";
      case "context":
        return v.path[0] === "input" ? (this.paramPathType(v.path.slice(1), s, undefined, false) ?? "") : "";
      default:
        return "";
    }
  }

  /** A pipeline call's arguments against the callee's parameter types. */
  private checkCallTypes(call: CallStage, callee: PipelineDeclaration, s: PipelineDeclaration) {
    const positional = call.argList.filter((a) => !a.name);
    for (const arg of call.argList) {
      const param = arg.name ? callee.params.find((p) => p.name === arg.name) : callee.params[positional.indexOf(arg)];
      if (!param) continue;
      const given = this.valueType(arg.value, s);
      // A string written out where the parameter takes one of a set of strings must be one of them.
      const written = arg.value.kind === "string" && !arg.value.value.includes("{{") ? arg.value.value : undefined;
      const allowed = written === undefined ? undefined : this.enumValues(param.type);
      if (allowed && !allowed.includes(written!)) {
        this.add("error", `Pipeline "${s.name}": ${callee.name}(...) passes ${JSON.stringify(written)} to "${param.name}", which takes one of ${allowed.map((a) => JSON.stringify(a)).join(", ")}`, call.loc, arg.name ? `${arg.name}:` : undefined);
        continue;
      }
      const fraction = arg.value.kind === "number" && !Number.isInteger(arg.value.value) && baseType(param.type) === "Integer";
      if (fraction || !this.assignable(given, param.type)) {
        this.add("error", `Pipeline "${s.name}": ${callee.name}(...) passes ${article(baseType(given))} to "${param.name}", which is ${article(baseType(param.type))}`, call.loc, arg.name ? `${arg.name}:` : undefined);
      }
    }
  }

  /** Whether a value of type `from` can go where `to` is declared. Unknown or unchecked types always can. */
  private assignable(from: string, to: string): boolean {
    const a = kindOf(baseType(from), this.schemas);
    const b = kindOf(baseType(to), this.schemas);
    if (a === "any" || b === "any") return true;
    if (a === b) return (a !== "schema" && a !== "media") || baseType(from) === baseType(to);
    // A Number may hold a whole number; only a written 1.5 is known not to (see checkCallTypes).
    if ((a === "integer" && b === "number") || (a === "number" && b === "integer")) return true;
    if (a === "schema" && b === "object") return true;
    if (a === "object" && b === "schema") return true;
    return false;
  }

  // ── Pipelines ──

  private checkPipeline(s: PipelineDeclaration) {
    for (const d of s.directives) this.checkDirective(d, s.loc, "pipeline");
    const thread = s.directives.find((d) => d.name === "thread");
    const keyParam = thread?.value.split(/\s*,\s*/)[0];
    if (keyParam && !s.params.some((p) => p.name === keyParam)) {
      this.add("error", `Pipeline "${s.name}": @thread(${keyParam}) keys the thread by an input, but "${keyParam}" is not a parameter`, s.loc);
    }

    for (const p of s.params) {
      if (!p.type) continue;
      this.checkTypeName(p.type, `Pipeline "${s.name}": parameter "${p.name}"`, s.loc, { agent: true });
      // A parameter takes an agent as a whole (Agent), not inside another type.
      if (p.type.trim() !== AGENT_TYPE && typeNames(p.type).includes(AGENT_TYPE) && !this.schemas.has(AGENT_TYPE)) {
        this.add("error", `Pipeline "${s.name}": parameter "${p.name}": Agent can only be a parameter's whole type, not part of ${p.type}`, s.loc, p.type);
      }
    }
    if (s.returnType) this.checkTypeName(s.returnType, `Pipeline "${s.name}": return type`, s.loc);
    this.checkFence(s);

    // A pipeline that takes an agent is a template: its steps are checked in each copy made for a call.
    if (isTemplate(s) && !this.schemas.has(AGENT_TYPE)) {
      const copies = this.ast.pipelines.some((p) => p.name.startsWith(`${s.name}[`));
      if (!copies && !s.name.includes("#")) {
        this.add("warning", `Pipeline "${s.name}" takes an agent (${agentParams(s).join(", ")}) and nothing calls it with one, so its steps aren't checked and it can't run`, s.loc);
      }
      return;
    }

    const params = new Set(s.params.map((p) => p.name));
    // Names available under context.data as the pipeline progresses.
    const data = new Set<string>(params);

    s.pipeline.forEach((stage, i) => {
      // `as __proto__` would replace context.data's prototype instead of naming a result.
      for (const key of producedKeys(stage)) {
        if (UNSAFE_NAMES.has(key)) this.add("error", `Pipeline "${s.name}": "${key}" can't be used as a name (as ${key})`, stage.loc);
      }
      // `as msg` on a parameter would hide it in {{msg}} but not in a bare `msg` argument, so it is refused.
      for (const key of boundNames(stage)) {
        if (params.has(key)) this.add("error", `Pipeline "${s.name}": \`as ${key}\` reuses the parameter name "${key}"; pick a new name`, stage.loc);
      }
      if (stage.kind === "expression") {
        if (stage.expr.kind === "ref" && !params.has(stage.expr.path[0]!)) {
          this.add("error", `Pipeline "${s.name}": undefined variable "${stage.expr.path[0]}"`, stage.loc);
        } else if (stage.expr.kind === "ref") {
          this.paramPathType(stage.expr.path, s, stage.loc);
        } else if (stage.expr.kind === "context") {
          this.checkContextRef(stage.expr.path, s, data, stage.loc);
        }
        if (i !== 0) this.add("error", `Pipeline "${s.name}": an expression can only start a pipeline`, stage.loc);
        return;
      }
      if (stage.kind === "loop" && this.agents.has(stage.target) && !s.pipeline.slice(0, i).some((x) => x.kind === "call" && x.callee === stage.target)) {
        this.add("error", `Pipeline "${s.name}": loop(${stage.target}, ...) needs an earlier ${stage.target} stage to go back to`, stage.loc);
      }
      this.checkStage(stage, s, params, data);
      for (const key of producedKeys(stage)) data.add(key);
    });
  }

  /**
   * `requires` on a pipeline: each policy exists. What a pipeline with `requires` returns is the only thing
   * that leaves it, so when another pipeline calls it, that has to be something the runtime checks.
   */
  private checkFence(s: PipelineDeclaration) {
    for (const r of s.requires ?? []) {
      if (!this.policies.has(r)) this.add("error", `Pipeline "${s.name}" requires undefined policy "${r}"`, s.loc, r);
    }
    if (s.requires?.length && this.called.has(s.name) && !this.checkable(s.returnType)) {
      this.add("error", `Pipeline "${s.name}" requires ${s.requires.join(", ")} and is called by another pipeline, so its return type must be one the runtime checks (a declared schema or a built-in type; it has ${s.returnType ? `"${s.returnType}"` : "none"}): what it returns is the only thing that leaves it`, s.loc, s.returnType || undefined);
    }
  }

  /** Whether the runtime holds a value to this type: not a missing type, Any, an unchecked Result, or a name that isn't declared. */
  private checkable(type: string): boolean {
    if (!type.trim()) return false;
    return parseTypeExpr(type).terms.every((t) => {
      if (t.kind === "literal") return true;
      if (t.name === "Result") return t.args.length > 0 && t.args.every((a) => this.checkable(formatTypeExpr(a)));
      return t.name !== "Any" && (includes(SCHEMA_TYPES, t.name) || this.schemas.has(t.name));
    });
  }

  private checkStage(stage: Exclude<PipelineStage, { kind: "expression" }>, s: PipelineDeclaration, params: Set<string>, data: Set<string>) {
    switch (stage.kind) {
      case "call":
        this.checkCall(stage, s, params, data);
        break;
      case "fanout":
        for (const sub of stage.stages) this.checkCall(sub, s, params, data);
        break;
      case "branch":
        stage.arms.forEach((arm, i) => {
          if (arm.expr) this.checkCond(arm.expr, s, params, data, stage.loc);
          else if (i !== stage.arms.length - 1) this.add("error", `Pipeline "${s.name}": the else arm must come last in a branch`, arm.call.loc);
          this.checkCall(arm.call, s, params, data);
        });
        break;
      case "each": {
        this.checkValue(stage.list, s, params, data, stage.loc);
        if (params.has(stage.item) || this.isDeclaredName(stage.item)) {
          this.add("error", `Pipeline "${s.name}": each(${stage.item} in ...) reuses the name "${stage.item}"; pick a new loop variable`, stage.loc);
        }
        for (const o of stage.options) {
          if (o.name !== "concurrency" && o.name !== "limit") this.add("warning", `Pipeline "${s.name}": each(...) has no option "${o.name ?? "(positional)"}" (use concurrency: n or limit: n)`, stage.loc);
        }
        // The loop variable and its index are visible only inside the call.
        this.checkCall(stage.call, s, params, new Set([...data, stage.item, "index"]));
        break;
      }
      case "gate":
        this.checkCond(stage.expr, s, params, data, stage.loc);
        if (stage.arrow) this.add("warning", `Pipeline "${s.name}": the => after |? (${stage.condition}) does nothing; a gate only stops the run when the condition is false. Remove it (to choose between calls, use |? { (cond) => Call(), else => Call() })`, stage.loc, "=>");
        break;
      case "loop":
        if (!this.agents.has(stage.target)) this.add("error", `Pipeline "${s.name}": loop(${stage.target}, ...) needs an agent to retry with, but "${stage.target}" is not an agent`, stage.loc);
        for (const e of stage.conditionErrors ?? []) this.add("error", `Pipeline "${s.name}": loop condition "${stage.condition}" is not valid: ${e}`, stage.loc);
        if (stage.expr) this.checkCond(stage.expr, s, params, data, stage.loc);
        for (const o of stage.options) {
          if (o.name !== "max") this.add("error", `Pipeline "${s.name}": loop(...) has no option "${o.name ?? "(positional)"}"${o.name && didYouMean(o.name, ["max"]) ? "; did you mean max?" : " (only max: n)"}`, stage.loc, o.name);
          else if (o.value.kind !== "number" ? ["string", "bool", "null", "list"].includes(o.value.kind) : !Number.isInteger(o.value.value) || o.value.value < 1) {
            this.add("error", `Pipeline "${s.name}": loop(${stage.target}, ...) max must be a whole number of at least 1`, stage.loc);
          }
        }
        break;
      case "interrupt": {
        this.checkArgs(stage.argList, s, params, data, stage.loc);
        // yield(connect: X): X is an OAuth declaration.
        const connect = stage.argList.find((a) => a.name === "connect")?.value;
        if (connect) {
          const name = connect.kind === "ref" ? connect.path.join(".") : connect.kind === "string" ? connect.value : undefined;
          if (!name || this.tools.get(name)?.provider !== "OAuth") this.add("error", `Pipeline "${s.name}": yield(connect: ${name ?? "?"}) names an OAuth declaration${name && this.tools.has(name) ? `; ${name} is a ${this.tools.get(name)!.provider} tool` : ""}`, stage.loc, name);
        }
        break;
      }
      case "listen":
        if (stage.targetValue.kind === "context") this.checkContextRef(stage.targetValue.path, s, data, stage.loc);
        break;
    }
  }

  private checkCall(call: CallStage, s: PipelineDeclaration, params: Set<string>, data: Set<string>) {
    const where = `Pipeline "${s.name}"`;
    const target = `${call.callee}${call.method ? "." + call.method : ""}`;
    // An agent's `tools: [A, B]` names tools, not values.
    const isAgent = this.agents.has(call.callee);
    this.checkArgs(isAgent ? call.argList.filter((a) => a.name !== "tools") : call.argList, s, params, data, call.loc);
    if (call.within) this.checkWithin(call, call.within, s, params, data);

    if (call.callee === "System") {
      const known = includes(SYSTEM_METHODS, call.method) || includes(SYSTEM_EVENTS, call.method) || this.options.systemMethods?.includes(call.method);
      if (!known) this.add("error", `${where}: unknown System method "${call.method}"`, call.loc);
      else this.checkSystem(call, where);
      return;
    }
    // A declared `Thread` (a tool, say) takes the name over from the built-in.
    if (call.callee === "Thread" && !this.declared("Thread")) {
      if (!includes(THREAD_METHODS, call.method)) this.add("error", `${where}: unknown Thread method "${call.method}" (use ${THREAD_METHODS.join(", ")})`, call.loc);
      else if (call.method !== "clear" && !call.argList.some((a) => a.name && a.name !== "keep")) {
        this.add("error", `${where}: Thread.${call.method} takes fields by name, e.g. Thread.${call.method}(${call.method === "set" ? "summary: context.data.summary" : "messages: context.data.reply, keep: 20"})`, call.loc);
      } else if (call.method !== "append" && call.argList.some((a) => a.name === "keep")) this.add("warning", `${where}: keep: only applies to Thread.append`, call.loc);
      this.needsThread(s, `Thread.${call.method}`, call.loc);
      return;
    }
    if (!call.method) {
      const callee = this.pipelines.get(call.callee);
      if (!callee) this.add("error", `${where}: "${call.callee}(...)" is not a defined pipeline`, call.loc);
      else {
        if (call.callee === s.name) this.add("warning", `${where}: calls itself recursively`, call.loc);
        // With no arguments, the flowing value fills the first parameter.
        const positional = call.argList.filter((a) => !a.name).length;
        // A parameter written `T?` may be left out.
        const missing = callee.params.filter((p, i) => (call.argList.length ? i >= positional : i > 0) && !call.argList.some((a) => a.name === p.name) && !isOptionalType(p.type));
        if (missing.length) this.add("warning", `${where}: ${call.callee}(...) is called without ${missing.map((p) => `"${p.name}"`).join(", ")}`, call.loc);
        this.checkCallTypes(call, callee, s);
      }
      return;
    }

    const agent = this.agents.get(call.callee);
    if (agent) {
      this.checkToolset(agent, call, where);
      const toolArg = call.argList.find((a) => a.name === "tool");
      if (toolArg) {
        const toolName = toolArg.value.kind === "ref" ? toolArg.value.path.join(".") : undefined;
        if (!toolName || !this.tools.has(toolName)) {
          this.add("error", `${where}: ${target} uses undefined tool "${toolName ?? "?"}"`, call.loc);
        } else if (!agent.equips?.includes(toolName)) {
          this.add("error", `${where}: agent "${agent.name}" is not equipped with tool "${toolName}" (add \`equips ${toolName}\`)`, call.loc);
        } else if (PARAMETERISED_SQL_PROVIDERS.has(this.tools.get(toolName)!.provider)) {
          this.checkSql(this.tools.get(toolName)!, call, where, false);
        }
      }
      return;
    }
    const tool = this.tools.get(call.callee);
    if (tool) {
      if (tool.provider === "OAuth") this.add("error", `${where}: ${call.callee} is an OAuth connection, not a tool to call: call a tool that has auth: ${call.callee}`, call.loc);
      if (tool.provider === "Bash") this.checkShell(call, where);
      if (tool.provider === "Halo") this.checkHaloCall(tool, call, where);
      if (tool.provider === "A2A") this.checkA2ACall(tool, call, where);
      if (PARAMETERISED_SQL_PROVIDERS.has(tool.provider)) this.checkSql(tool, call, where, true);
      return;
    }
    if (call.implicit && this.pipelines.has(call.callee)) return;
    this.add("error", `${where}: unknown callee "${call.callee}" in ${target}(...)`, call.loc);
  }

  /**
   * `within X`: a declared policy whose rules a scope can carry, or a value the pipeline has (a
   * parameter, an `as` name, an each item, a context path). A dynamic scope is checked when it runs.
   */
  private checkWithin(call: CallStage, v: Value, s: PipelineDeclaration, params: Set<string>, data: Set<string>) {
    const where = `Pipeline "${s.name}": ${call.callee}${call.method ? "." + call.method : ""}(...) within`;
    if (v.kind === "context") return this.checkContextRef(v.path, s, data, call.loc);
    if (v.kind !== "ref") return;
    const root = v.path[0]!;
    const policy = this.policies.get(root);
    if (policy && v.path.length === 1) {
      try {
        scopeFromPolicy(policy);
      } catch (err) {
        this.add("error", `${where} ${root}: ${(err as Error).message.replace(/^within \w+: /, "")}`, call.loc, root);
      }
      return;
    }
    if (!params.has(root) && !data.has(root)) {
      this.add("error", `${where} ${v.path.join(".")}: "${root}" is not a declared policy, a parameter, or a value the pipeline has made by then (a policy, or a value like t.scope from each(t in ...))`, call.loc, root);
    }
  }

  /** `tools: [A, B]` on an agent call (or `tools: auto` on the agent): each must be a declared tool the agent equips. */
  private checkToolset(agent: Agent, call: CallStage, where: string) {
    const arg = call.argList.find((a) => a.name === "tools");
    if (!arg) return;
    const items = arg.value.kind === "list" ? arg.value.items : [arg.value];
    for (const v of items) {
      const name = v.kind === "ref" ? v.path.join(".") : v.kind === "string" ? v.value : undefined;
      if (name === "auto" || name === "all" || name === "none") continue;
      if (!name || !this.tools.has(name)) this.add("error", `${where}: ${agent.name}.${call.method} has tools: naming "${name ?? "?"}", which is not a declared tool`, call.loc);
      else if (!agent.equips?.includes(name)) this.add("error", `${where}: agent "${agent.name}" is not equipped with tool "${name}" (add \`equips ${name}\`)`, call.loc);
    }
    const steps = call.argList.find((a) => a.name === "max_steps");
    if (steps && !(steps.value.kind === "number" && steps.value.value >= 0)) this.add("error", `${where}: max_steps needs a number`, call.loc);
  }

  /** A SQLite call: parameterised SQL only, and execute only on a tool declared with write: true. */
  private checkSql(tool: { name: string; argList: Arg[] }, call: CallStage, where: string, positional: boolean) {
    const problem = sqlArgProblem(call.argList, positional);
    if (problem) this.add("error", `${where}: ${call.callee}.${call.method}: ${problem}`, call.loc);
    const write = tool.argList.find((a) => a.name === "write")?.value;
    if (call.method === "execute" && !(write?.kind === "bool" && write.value)) {
      this.add("error", `${where}: ${call.callee}.execute changes the database, but tool "${tool.name}" isn't declared with write: true`, call.loc);
    }
  }

  /**
   * The runtime escapes each {{placeholder}} in a Bash command for where it sits,
   * so the shell reads the value as data. Warn where nothing can: a command that
   * isn't written out, or one that runs a value as code.
   */
  private checkShell(call: CallStage, where: string) {
    const arg = call.argList.find((a) => a.name === "command");
    if (!arg) return;
    const target = `${call.callee}.${call.method}`;
    const warn = (why: string) => this.add("warning", `${where}: ${target} ${why}`, call.loc);
    if (arg.value.kind !== "string") {
      warn("runs a command that isn't written in the pipeline, so nothing in it is quoted; write the command as a string with {{placeholders}}");
      return;
    }
    const cmd = arg.value.value;
    // bash -c '...{{x}}', eval, ssh host ...: a second shell parses the value; the run refuses these.
    const { spots, runsCode } = reparseChecks(cmd);
    const reparsed = [...spots.values()].filter((s) => s.reparse);
    for (const s of reparsed) warn(`runs ${s.name}'s value as shell code, so the run will refuse it: ${s.reparse}`);
    if (!reparsed.length && (/\b(?:eval|(?:ba|z|da)?sh\s+-c)\s+\{\{/.test(cmd) || /\{\{[^}]*\}\}[^\n;&]*\|\s*(?:ba|z|da)?sh\b/.test(cmd))) warn("runs a {{placeholder}}'s value as shell code (eval, sh -c, or | sh); pass it as data instead");
    // A value can reach eval through a variable or a file in ways the run can't follow.
    if (runsCode.includes("eval") && /\{\{/.test(cmd) && !reparsed.length) warn("uses eval in a command with a {{placeholder}}; if the value reaches eval (through a variable, a file, or a command's output), it runs as shell code, so check the value with a policy or gate first, or don't use eval");
  }

  /** System calls whose arguments are wrong in a way the runtime would only find when it gets there. */
  private checkSystem(call: CallStage, where: string) {
    const positional = call.argList.filter((a) => !a.name);
    if (call.method === "Value" && call.argList.length !== 1) this.add("error", `${where}: System.Value takes exactly one value, e.g. System.Value(context.data.review)`, call.loc);
    if (call.method === "Pick" && !call.argList.some((a) => a.name === "fields") && positional.length < 2) {
      this.add("error", `${where}: System.Pick needs fields, e.g. System.Pick(context.data.x, fields: ["id", "user.login"])`, call.loc);
    }
    if (call.method === "Item") this.checkItem(call, positional, where);
    if (call.method === "Pack" && !call.argList.some((a) => a.name === "budget")) this.add("error", `${where}: System.Pack needs a budget, e.g. System.Pack(budget: 3000)`, call.loc);
    if (call.method === "Rescore" && !call.argList.some((a) => a.name === "scores") && positional.length < 2) this.add("error", `${where}: System.Rescore needs scores, e.g. System.Rescore(scores: context.data.grades, keep: 6)`, call.loc);
    const first = positional[0]?.value;
    if (call.method === "Sleep" && (!first || ((first.kind === "string" || first.kind === "duration") && !(parseDuration(first.kind === "string" ? first.value : first.raw) >= 0)))) {
      this.add("error", `${where}: System.Sleep needs a duration, e.g. System.Sleep(2s)`, call.loc);
    }
  }

  /** System.Item(list, index: n): an index is given, and one written out is a whole number inside a written list. */
  private checkItem(call: CallStage, positional: Arg[], where: string) {
    const named = call.argList.find((a) => a.name === "index");
    if (!named && positional.length < 2) {
      this.add("error", `${where}: System.Item needs an index, e.g. System.Item(context.data.attempts, index: context.data.best.index)`, call.loc);
      return;
    }
    const index = (named ?? positional[1])!.value;
    const list = named ? positional[0]?.value : positional[0]!.value;
    if (index.kind === "string" && /^\s*\d+\s*$/.test(index.value)) return;
    // A ref or a context path is only known at run time, where System.Item checks it.
    if (index.kind === "ref" || index.kind === "context") return;
    if (index.kind !== "number" || !Number.isInteger(index.value) || index.value < 0) {
      this.add("error", `${where}: System.Item's index must be a whole number from 0, got ${render(index)}`, call.loc);
    } else if (list?.kind === "list" && index.value >= list.items.length) {
      this.add("error", `${where}: System.Item's index ${index.value} is past the end of the list, which has ${list.items.length} item${list.items.length === 1 ? "" : "s"}`, call.loc);
    }
  }

  private checkArgs(args: Arg[], s: PipelineDeclaration, params: Set<string>, data: Set<string>, loc?: Loc) {
    for (const a of args) this.checkValue(a.value, s, params, data, loc);
  }

  private checkValue(v: Value, s: PipelineDeclaration, params: Set<string>, data: Set<string>, loc?: Loc) {
    if (v.kind === "context") this.checkContextRef(v.path, s, data, loc);
    else if (v.kind === "ref") this.paramPathType(v.path, s, loc);
    else if (v.kind === "list") for (const item of v.items) this.checkValue(item, s, params, data, loc);
    else if (v.kind === "string") this.checkTemplate(v.value, s, params, data, loc);
  }

  private checkTemplate(text: string, s: PipelineDeclaration, params: Set<string>, data: Set<string>, loc?: Loc) {
    for (const [, expr] of text.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)) {
      const path = expr!.split(".");
      if (path[0] === "context") {
        this.checkContextRef(path.slice(1), s, data, loc);
      } else if (params.has(path[0]!)) {
        this.paramPathType(path, s, loc);
      } else if (path[0] !== "current" && !params.has(path[0]!) && !data.has(path[0]!) && path[0] !== "Env") {
        this.add("warning", `Pipeline "${s.name}": template {{${expr}}} does not match a parameter or an earlier result`, loc);
      }
    }
  }

  private checkCond(c: CondExpr, s: PipelineDeclaration, params: Set<string>, data: Set<string>, loc?: Loc) {
    switch (c.kind) {
      case "or":
      case "and":
        for (const t of c.terms) this.checkCond(t, s, params, data, loc);
        break;
      case "not":
        this.checkCond(c.expr, s, params, data, loc);
        break;
      case "compare":
        this.checkCond(c.left, s, params, data, loc);
        this.checkCond(c.right, s, params, data, loc);
        break;
      case "value":
        if (c.value.kind === "context") this.checkContextRef(c.value.path, s, data, loc);
        else if (c.value.kind === "ref" && c.value.path[0] === "Env") {
          this.add("error", `Pipeline "${s.name}": ${c.value.path.join(".")} can only be used in tool declarations, not in a condition`, loc);
        } else if (c.value.kind === "ref" && !params.has(c.value.path[0]!) && !data.has(c.value.path[0]!)) {
          this.add("warning", `Pipeline "${s.name}": "${c.value.path.join(".")}" in a gate is not a parameter or result; it compares as a string`, loc);
        } else if (c.value.kind === "ref") {
          this.paramPathType(c.value.path, s, loc);
        }
        break;
    }
  }

  private declared(name: string): boolean {
    return [this.ast.tools, this.ast.stores, this.ast.agents, this.ast.pipelines].some((list) => list.some((d) => d.name === name));
  }

  /** Thread state belongs to a `@thread` pipeline's run, which shares it with the pipelines it calls. */
  private needsThread(s: PipelineDeclaration, what: string, loc?: Loc) {
    if (s.directives.some((d) => d.name === "thread")) return;
    if (this.ast.pipelines.some((p) => p.directives.some((d) => d.name === "thread"))) return;
    this.add("error", `Pipeline "${s.name}": ${what} needs a thread; add @thread(<input>) to the pipeline, e.g. @thread(user_id)`, loc);
  }

  private checkContextRef(path: string[], s: PipelineDeclaration, data: Set<string>, loc?: Loc) {
    const [ns, key] = path;
    if (ns === undefined) return;
    if (!includes(CONTEXT_NAMESPACES, ns)) {
      this.add("warning", `Pipeline "${s.name}": context.${ns} is not a context namespace (use ${CONTEXT_NAMESPACES.map((n) => "context." + n).join(", ")})`, loc);
      return;
    }
    if (ns === "thread") this.needsThread(s, "context.thread", loc);
    if (key === undefined) return;
    if (ns === "data" && !data.has(key)) {
      this.add("warning", `Pipeline "${s.name}": context.data.${key} is never set before it is read (bind a result with \`as ${key}\`)`, loc);
    }
    if (ns === "input" && !s.params.some((p) => p.name === key)) {
      this.add("warning", `Pipeline "${s.name}": context.input.${key} is not a parameter of this pipeline`, loc);
    } else if (ns === "input") {
      this.paramPathType(path.slice(1), s, loc);
    }
  }
}

/** Keys a stage writes under `context.data`. */
export function producedKeys(stage: PipelineStage): string[] {
  switch (stage.kind) {
    case "call":
      return [...callKeys(stage), ...(stage.bind ? [stage.bind] : [])];
    case "fanout":
      return [...stage.stages.flatMap((s) => [...callKeys(s), ...(s.bind ? [s.bind] : [])]), ...(stage.bind ? [stage.bind] : [])];
    case "branch":
      return [...stage.arms.flatMap((a) => callKeys(a.call)), ...(stage.bind ? [stage.bind] : [])];
    case "each":
      return [...callKeys(stage.call), ...(stage.bind ? [stage.bind] : [])];
    case "loop":
      return [stage.alias ?? stage.target, ...(stage.bind ? [stage.bind] : [])];
    case "listen":
      return [stage.target.split(".")[0]!, ...(stage.bind ? [stage.bind] : [])];
    case "interrupt":
      return ["yield", ...(stage.bind ? [stage.bind] : [])];
    default:
      return [];
  }
}

/** Names a stage binds with `as`, including on fanout items. */
function boundNames(stage: PipelineStage): string[] {
  const inner = stage.kind === "fanout" ? stage.stages.flatMap((s) => (s.bind ? [s.bind] : [])) : [];
  return [...inner, ...("bind" in stage && stage.bind ? [stage.bind] : [])];
}

/** A call's result is stored at `context.data.<Callee>.<method>` and `context.data.<method>`. */
function callKeys(call: CallStage): string[] {
  if (call.callee === "System" || (call.callee === "Thread" && includes(THREAD_METHODS, call.method))) return [];
  const callee = call.alias ?? call.callee;
  return call.method ? [callee, call.method] : [callee];
}

const UNSAFE_NAMES = new Set(["__proto__", "prototype", "constructor"]);

/** `Array<String>` → `Array`, `Image?` → `Image`. A union is "", which nothing here checks. */
function baseType(type: string): string {
  const expr = parseTypeExpr(type);
  if (expr.terms.length !== 1) return "";
  const term = expr.terms[0]!;
  if (term.kind === "literal") return "String";
  // `Result<T>` is T, checked.
  if (term.name === "Result" && term.args.length) return baseType(formatTypeExpr(term.args[0]!));
  return term.name;
}

type Kind = "string" | "number" | "integer" | "boolean" | "list" | "object" | "schema" | "media" | "any";

/** What a type name accepts, folding aliases (List = Array, JSON = Map = Object). Unknown and unchecked types are "any". */
function kindOf(base: string, schemas: Map<string, SchemaDeclaration>): Kind {
  switch (base) {
    case "String":
      return "string";
    case "Number":
      return "number";
    case "Integer":
      return "integer";
    case "Boolean":
      return "boolean";
    case "Array":
    case "List":
      return "list";
    case "Object":
    case "JSON":
    case "Map":
      return "object";
  }
  // A name for a union or a set of strings (`schema Severity = ...`) isn't one shape: not checked here.
  if (schemas.has(base)) return schemas.get(base)!.alias !== undefined ? "any" : "schema";
  return includes(MEDIA_TYPE_NAMES, base) ? "media" : "any";
}


/** The known name `written` is most likely a misspelling of (any case, a letter or two off), if any. */
function didYouMean(written: string, known: readonly string[]): string | undefined {
  return known.find((k) => k.toLowerCase() === written.toLowerCase()) ?? known.find((k) => nearMiss(written, k));
}

function nearMiss(written: string, known: string): boolean {
  if (written.toLowerCase() === known.toLowerCase()) return true;
  const limit = Math.min(written.length, known.length) <= 4 ? 1 : 2;
  if (Math.abs(written.length - known.length) > limit) return false;
  let prev = Array.from({ length: known.length + 1 }, (_, j) => j);
  for (let i = 1; i <= written.length; i++) {
    const row = [i];
    for (let j = 1; j <= known.length; j++) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (written[i - 1] === known[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[known.length]! <= limit;
}

function article(type: string): string {
  return `${/^[AEIOU]/.test(type) ? "an" : "a"} ${type}`;
}

