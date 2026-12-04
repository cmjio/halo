/**
 * `halo migrate`: bring a project written for an older Halo up to this one.
 *
 * A project records the Halo it was written for in halo.json:
 *
 *   { "halo": "^1.4.0" }
 *
 * Every change to Halo that can alter what an existing project does ships with a migration
 * in MIGRATIONS, tagged with the version that made the change. `halo migrate` runs the ones
 * newer than the project's version (all of them when halo.json doesn't say), and shows what
 * each found. `--write` applies the ones that can be applied in code and records the new
 * version; the rest are a person's to decide, and are listed with the file and line.
 *
 * A migration finds its cases in the files themselves, so running it twice changes nothing.
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parse } from "../parser/index.js";
import type { LoopStage, ParseResult, PipelineStage } from "../parser/types.js";
import { validate, type Diagnostic } from "../parser/validate.js";
import { readProjectConfig, writeProjectConfig } from "../registry/config.js";
import { HALO_VERSION, installProject } from "../registry/install.js";
import { readAnyLock } from "../registry/lockfile.js";
import { compare, parseRange, parseVersion, satisfies } from "../registry/semver.js";
import { BASH_BASE_ENV } from "../runtime/integrations.js";
import { argRules } from "../runtime/tool-rules.js";
import { AdapterRegistry } from "../runtime/adapter.js";
import { priceOf, type Prices } from "../runtime/prices.js";
import { hasLegacyTrust } from "../registry/trust.js";
import { scopePath } from "../parser/builtins.js";
import { copiedIn, projectFiles } from "../runtime/providers/sandbox-kit.js";
import { sandboxChoice, sandboxLimits } from "../runtime/sandbox-agents.js";

export interface ProjectFile {
  /** Relative to the project, with forward slashes. */
  path: string;
  ast: ParseResult;
}

export interface Project {
  root: string;
  /** halo.json, or {} when there is none. */
  config: Record<string, unknown>;
  /** Every .halo file outside dot-folders and node_modules. */
  files: ProjectFile[];
}

export interface Finding {
  file: string;
  line?: number;
  message: string;
}

export interface ApplyOptions {
  /** Allow packages that run their own code, as `halo install --trust` does. */
  trust?: boolean;
}

export interface Migration {
  id: string;
  /** The Halo version that made the change. */
  since: string;
  title: string;
  /** What changed, and what to do about it. */
  detail: string;
  find(project: Project): Finding[];
  /** Rewrites the project. A migration without it is a person's to act on. */
  apply?(project: Project, options: ApplyOptions): Promise<void>;
}

const names = (v: unknown[]) => v.join(", ");

/** Where `within` names something, which it can't since 1.13.0 (a line with strings and comments blanked). */
const WITHIN_AS_NAME = [
  /\b(?:agent|tool|store|policy|schema|pipeline)\s+within\b/, // a declaration's name
  /\bpipeline\s+\w+\s*\([^)]*\bwithin\s*:/, // a pipeline parameter
  /\beach\s*\(\s*within\s+in\b/, // an each variable
  /\b(?:requires|equips)\b.*\bwithin\b/, // a policy or tool named within
  /\buse\b.*\{[^}]*\bwithin\b/, // an imported name
  // A value: not a method or path (.within), a named argument (within:), an as name, or the keyword after a call.
  /(?<![.\w])(?<!\bas\s+)(?<!\)\s*)within\b(?!\s*:)/,
];

// ── 1.9.0: names that did nothing are errors ──

/** The validator's errors since 1.9.0 for a name that, misspelled, used to be a warning and do nothing. */
const STRICT_NAME = [
  /is not a policy rule/,
  /is not a category it can detect/,
  /\) is not something it can check/,
  /\) can't be checked; only Enforce\(JSON\) is/,
  /^@\w+ is not a directive/,
  /Vault has no setting/,
  /which is not a declared tool; did you mean/,
  /is not a Vault tool; did you mean/,
  /loop\(\.\.\.\) has no option/,
];

interface NameFix {
  file: string;
  line: number;
  /** The name as written, and what it should be (undefined: no close match, a person decides). */
  from: string;
  to?: string;
  message: string;
}

function strictNames(project: Project): NameFix[] {
  const out: NameFix[] = [];
  for (const file of project.files) {
    if (file.ast.errors.length) continue;
    for (const d of validate(file.ast) as Diagnostic[]) {
      if (d.severity !== "error" || !STRICT_NAME.some((r) => r.test(d.message))) continue;
      const to = /did you mean @?([\w.]+)\?/.exec(d.message)?.[1];
      out.push({ file: file.path, line: d.line ?? 1, from: d.token ?? "", ...(to ? { to } : {}), message: d.message });
    }
  }
  return out;
}

/** Each source line of every stage in a pipeline, nested arms and fan-outs included. */
function stagesOf(ast: ParseResult): PipelineStage[] {
  const out: PipelineStage[] = [];
  for (const p of ast.pipelines) for (const st of p.pipeline) out.push(st);
  return out;
}

/** Rewrites each file `edit` changes, and keeps the change only if the file still parses. */
function rewrite(project: Project, files: string[], edit: (text: string) => string, same: (before: ParseResult, after: ParseResult) => boolean): void {
  const refused: string[] = [];
  for (const path of files) {
    const full = join(project.root, path);
    const text = readFileSync(full, "utf8");
    const next = edit(text);
    if (next === text) continue;
    const before = parse(text);
    const after = parse(next);
    if (after.errors.length || !same(before, after)) {
      refused.push(path);
      continue;
    }
    writeFileSync(full, next);
  }
  if (refused.length) throw new Error(`left ${names(refused)} as they were: the rewrite didn't read back the same; change them by hand`);
}

const loops = (ast: ParseResult) => stagesOf(ast).filter((s): s is LoopStage => s.kind === "loop");

export const MIGRATIONS: Migration[] = [
  {
    id: "lockfile-v2",
    since: "1.0.0",
    title: "halo.lock is in the 0.x format",
    detail: "Packages are now dependencies in halo.json, pinned by a version 2 halo.lock. This installs the same packages again and rewrites both files.",
    find(project) {
      const any = readAnyLock(project.root);
      if (any.version !== 1) return [];
      const tools = Object.keys(any.lock.tools);
      return [{ file: "halo.lock", message: tools.length ? `lists ${names(tools)} in the old format` : "is in the old format" }];
    },
    async apply(project, options) {
      await installProject({ root: project.root, trust: options.trust });
    },
  },
  {
    id: "post-path-locked",
    since: "1.4.0",
    title: "A model can no longer choose a POST tool's path",
    detail:
      'An agent that calls a POST tool reaches only the address the tool declares; a call that sets path is refused. Calls a pipeline makes itself still pass path:. If the tool has one endpoint, nothing needs to change, or write & Fixed("path", "/the/endpoint") to send a path on every call. To let the model choose again, as before 1.4.0, add & Unlocked("path").',
    find(project) {
      const equipped = new Set(project.files.flatMap((f) => f.ast.agents.flatMap((a) => a.equips ?? [])));
      const out: Finding[] = [];
      for (const file of project.files) {
        for (const tool of file.ast.tools) {
          if (tool.provider !== "POST" || !equipped.has(tool.name)) continue;
          // Any rule that names path means its author has already decided.
          const decided = (tool.rules ?? []).some((r) => r.args.some((a) => a.kind === "string" && a.value === "path"));
          if (decided || !argRules(tool).locked.has("path")) continue;
          out.push({ file: file.path, line: tool.loc?.line, message: `tool ${tool.name} is equipped by an agent and has no rule for path` });
        }
      }
      return out;
    },
  },
  {
    id: "screenshot-image",
    since: "1.6.0",
    title: "Chrome.screenshot returns an image, not base64",
    detail:
      "Without a path, Chrome.screenshot used to return { mimeType, base64 }. It now returns { image }, an image value: a model the result reaches is sent the picture itself, and the text reads [image: screenshot.png #abc123]. Read .image instead of .base64; to keep the file, pass path: as before.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        if (!file.ast.tools.some((t) => t.provider === "Chrome")) continue;
        const lines = readFileSync(join(project.root, file.path), "utf8").split("\n");
        for (const [i, line] of lines.entries()) {
          if (/\.base64\b|\bmimeType\b/.test(line.replace(/\/\/.*$/, ""))) out.push({ file: file.path, line: i + 1, message: "reads a screenshot's base64 or mimeType" });
        }
      }
      return out;
    },
  },
  {
    id: "bash-clean-env",
    since: "1.7.0",
    title: "Bash commands no longer see Halo's whole environment",
    detail:
      'A Bash command used to inherit every variable Halo was started with, API keys included, so an agent with a shell could print them. It now sees only PATH, HOME, USER, LOGNAME, SHELL, LANG, LC_ALL, LC_CTYPE, TMPDIR, TZ and TERM. Pass on what its commands need by name: Bash(env: ["DATABASE_URL"]). A variable read only by a script the command runs can\'t be found here, so check those too.',
    find(project) {
      // HOME too: a command still gets one (a private one since 1.12.1, see bash-private-home).
      const base = new Set<string>([...BASH_BASE_ENV, "HOME"]);
      const out: Finding[] = [];
      for (const file of project.files) {
        const tools = file.ast.tools.filter((t) => t.provider === "Bash" && !t.argList.some((a) => a.name === "env"));
        if (!tools.length) continue;
        const lines = readFileSync(join(project.root, file.path), "utf8").split("\n");
        for (const tool of tools) {
          // Variables named in the commands of this tool's calls, the ones a reader can see.
          const call = new RegExp(`\\b${tool.name}\\.\\w+\\s*\\(`);
          const used = new Set<string>();
          for (const line of lines) {
            if (!call.test(line)) continue;
            for (const m of line.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) if (!base.has(m[1]!)) used.add(m[1]!);
          }
          const names = [...used].sort();
          const message = names.length ? `tool ${tool.name} has no env:, and its commands read ${names.map((n) => `$${n}`).join(", ")}` : `tool ${tool.name} has no env:`;
          out.push({ file: file.path, line: tool.loc?.line, message });
        }
      }
      return out;
    },
  },
  {
    id: "misspelled-names",
    since: "1.9.0",
    title: "A misspelled policy rule, category, directive, Vault setting or loop option is an error",
    detail:
      "Before 1.9.0 these were warnings, and the misspelled name did nothing: maxspend(0.25) ran with no spend cap, Block(PromptInjecton) blocked nothing, @retyr(3) never retried. Now the file doesn't load. --write renames each one to the name it was close to, which turns that rule on: check that a newly enforced cap, block or retry is what you want.",
    find(project) {
      return strictNames(project)
        .filter((f) => f.to)
        .map((f) => ({ file: f.file, line: f.line, message: `${f.from} → ${f.to}` }));
    },
    async apply(project) {
      const fixes = strictNames(project).filter((f) => f.to && f.from);
      const byFile = new Map<string, NameFix[]>();
      for (const f of fixes) byFile.set(f.file, [...(byFile.get(f.file) ?? []), f]);
      for (const [path, list] of byFile) {
        const full = join(project.root, path);
        const lines = readFileSync(full, "utf8").split("\n");
        for (const f of list) {
          // The diagnostic points at the declaration. The name is on that line, a few after it (a policy can
          // span lines), or just before it (a directive sits above its agent or pipeline): nearest first.
          const word = new RegExp(`(?<![\\w])${f.from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`);
          const at = f.line - 1;
          const order = [at, ...Array.from({ length: 30 }, (_, k) => [at + k + 1, at - k - 1]).flat()].filter((i) => i >= 0 && i < lines.length);
          for (const i of order) {
            if (!word.test(lines[i]!.replace(/\/\/.*$/, ""))) continue;
            lines[i] = lines[i]!.replace(word, f.to!);
            break;
          }
        }
        writeFileSync(full, lines.join("\n"));
      }
      const left = strictNames(loadProject(project.root)).filter((f) => f.to);
      if (left.length) throw new Error(`couldn't find ${names(left.map((f) => `${f.from} (${f.file}:${f.line})`))} to rename; change them by hand`);
    },
  },
  {
    id: "unknown-names",
    since: "1.9.0",
    title: "A policy rule or check Halo can't apply is an error",
    detail:
      "Before 1.9.0 these were warnings, and the runtime ignored them, so they never ran. Now the file doesn't load. None of them is close to a name Halo has, so there's nothing to rename: remove the rule, or replace it with one that is enforced (see the Policies page). For a person's approval, use |! yield.",
    find(project) {
      return strictNames(project)
        .filter((f) => !f.to)
        .map((f) => ({ file: f.file, line: f.line, message: f.message }));
    },
  },
  {
    id: "loop-condition",
    since: "1.9.0",
    title: "A loop's condition is written in parentheses, like a gate's",
    detail:
      'loop(Coder, "context.data.tests.exitCode != 0") becomes loop(Coder, (context.data.tests.exitCode != 0)). The quoted form still works, so nothing changes in how a run behaves; --write rewrites it to the form the docs use and the editor checks as you type.',
    find(project) {
      return project.files.flatMap((f) => loops(f.ast).filter((l) => l.quoted).map((l) => ({ file: f.path, line: l.loc?.line, message: `loop(${l.target}, "${l.condition}")` })));
    },
    async apply(project) {
      const files = project.files.filter((f) => loops(f.ast).some((l) => l.quoted)).map((f) => f.path);
      rewrite(
        project,
        files,
        (text) =>
          text.replace(/(loop\(\s*\w+\s*,\s*)"(?!"")((?:[^"\\\n]|\\.)*)"/g, (whole, head: string, cond: string) => {
            // Inside the quotes, \" was a quote and \\ a backslash; in parentheses they're written as they are.
            return `${head}(${cond.replace(/\\(.)/g, "$1")})`;
          }),
        (a, b) => JSON.stringify(loops(a).map((l) => l.expr)) === JSON.stringify(loops(b).map((l) => l.expr)),
      );
    },
  },
  {
    id: "gate-arrow",
    since: "1.9.0",
    title: "A => after a gate's condition does nothing",
    detail:
      "|? (cond) => was allowed and did nothing: a gate stops the run when the condition is false, and doesn't choose what runs next. It is a warning now. --write removes the =>. If you meant to do something only in some cases and carry on either way, that's a branch: |? { (cond) => Call(), else => Call() }.",
    find(project) {
      return project.files.flatMap((f) => stagesOf(f.ast).filter((s) => s.kind === "gate" && s.arrow).map((s) => ({ file: f.path, line: s.loc?.line, message: `|? (${(s as { condition: string }).condition}) =>` })));
    },
    async apply(project) {
      const files = project.files.filter((f) => stagesOf(f.ast).some((s) => s.kind === "gate" && s.arrow)).map((f) => f.path);
      rewrite(
        project,
        files,
        (text) => text.replace(/^(\s*\|\?\s*\(.*\))[ \t]*=>[ \t]*$/gm, "$1"),
        (a, b) => stagesOf(a).length === stagesOf(b).length && !stagesOf(b).some((s) => s.kind === "gate" && s.arrow),
      );
    },
  },
  {
    id: "result-type-checked",
    since: "1.9.0",
    title: "Result<T> is checked as T",
    detail:
      "Before 1.9.0, Result<T> was accepted but T was ignored, so -> Result<Reply> checked nothing. Now the output is checked as T, the same as -> Reply, and a run whose output doesn't match fails with a SchemaValidationError. Check that each pipeline's output matches; to keep it unchecked, write -> Result. Result takes one type: Result<A, B> is an error.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        for (const p of file.ast.pipelines) {
          const where = [p.returnType, ...p.params.map((x) => x.type)].filter((t) => /\bResult\s*</.test(t));
          for (const t of where) out.push({ file: file.path, line: p.loc?.line, message: `${p.name}: ${t}` });
        }
        for (const sc of file.ast.schemas) {
          for (const f of sc.fields) if (/\bResult\s*</.test(f.type)) out.push({ file: file.path, line: sc.loc?.line, message: `schema ${sc.name}: ${f.name}: ${f.type}` });
        }
      }
      return out;
    },
  },
  {
    id: "package-trust-moved",
    since: "1.10.0",
    title: "Package trust is kept on this machine, outside the project",
    detail:
      "Before 1.10.0, trust for packages that run their own code was kept in the project's .halo/trust.json, so a repo could ship its own trust and have its code run by halo test or by opening a file in an editor. Now it is in ~/.config/halo/trust.json, keyed by the project's folder, and .halo/trust.json is ignored. Run halo install --trust once in this project (check halo.lock first), and delete .halo/trust.json.",
    find(project) {
      const out: Finding[] = [];
      if (hasLegacyTrust(project.root)) out.push({ file: ".halo/trust.json", message: "ignored now: run halo install --trust here, then delete it" });
      const lock = readAnyLock(project.root);
      if (lock.version === 2) {
        for (const [name, entry] of Object.entries(lock.lock.packages)) {
          if (entry.permissions?.code) out.push({ file: "halo.lock", message: `${name} runs its own code, so it needs halo install --trust on this machine` });
        }
      }
      return out;
    },
  },
  {
    id: "maxspend-needs-a-price",
    since: "1.10.0",
    title: "MaxSpend refuses a model Halo can't price",
    detail:
      "Before 1.10.0, MaxSpend counted spend with prices guessed from the model's name, or a flat rate for OpenRouter and Together, or nothing for a generic OpenAI-compatible endpoint, so a budget could let a run spend many times its cap. Now prices are exact, and an agent under MaxSpend whose model has no price is refused before the call is sent. Add each model listed here to \"prices\" in halo.json, in USD per million tokens: {\"prices\": {\"openrouter/openai/o1-pro\": {\"input\": <USD>, \"output\": <USD>}}}. Reported costs change too: claude-haiku-4-5 is counted at its real $1/$5.",
    find(project) {
      const registry = new AdapterRegistry();
      const prices = (project.config.prices ?? {}) as Prices;
      const slots = (project.config.models ?? {}) as Record<string, string>;
      const out: Finding[] = [];
      for (const file of project.files) {
        const capped = new Set(file.ast.policies.filter((p) => p.rules.some((r) => r.name === "MaxSpend")).map((p) => p.name));
        for (const agent of file.ast.agents) {
          if (!(agent.requires ?? []).some((r) => capped.has(r))) continue;
          const model = agent.modelId.startsWith("models.") ? slots[agent.modelId.slice(7)] : agent.modelId;
          if (!model) continue;
          if (!priceOf(model, 0, registry.findAdapter(model), prices)) out.push({ file: file.path, line: agent.loc?.line, message: `${agent.name} (${model}) has MaxSpend and no price: add ${model} to "prices"` });
        }
      }
      return out;
    },
  },
  {
    id: "query-locked",
    since: "1.10.0",
    title: "A model can't set query: on a GET, REST or POST tool",
    detail:
      "query: is a raw query string, so a model could put any parameter in it, past the tool's Locked, Fixed and Match rules. Now a model's call can't set it unless the tool says & Unlocked(\"query\"), and a key in it that one of those rules names is refused for any call. The tools listed are ones an agent equips: if a model should be able to pass extra parameters, give the tool & Unlocked(\"query\"), or better, name each parameter.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        const equipped = new Set(file.ast.agents.flatMap((a) => a.equips ?? []));
        for (const tool of file.ast.tools) {
          if (!["GET", "REST", "POST"].includes(tool.provider) || !equipped.has(tool.name)) continue;
          if (!argRules(tool).locked.has("query")) continue;
          out.push({ file: file.path, line: tool.loc?.line, message: `${tool.name} (${tool.provider}): an agent's call can't set query: now` });
        }
      }
      return out;
    },
  },
  {
    id: "bash-second-shell",
    since: "1.10.0",
    title: "A Bash placeholder that a second shell would read is refused",
    detail:
      "Halo escapes a {{placeholder}} for the bash that runs the command, but a value inside bash -c '...', sh -c \"...\", eval or an ssh command is read again by another shell, which can run it. A value that starts with - is also refused where a command would read it as an option, unless -- comes first. These commands now fail before they run: pass the value as an argument (bash -c '... \"$1\"' _ {{x}}), through an exported variable, or after --.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        for (const d of validate(file.ast)) {
          if (d.severity === "warning" && /as shell code, so the run will refuse it|would read as an option/.test(d.message)) out.push({ file: file.path, line: d.line, message: d.message });
        }
      }
      return out;
    },
  },
  {
    id: "workspace-no-git",
    since: "1.10.0",
    title: "A Workspace can't read or write inside .git",
    detail:
      "A repository's .git/config names programs git runs on ordinary calls, so a Workspace that could write it could run commands. Paths inside a .git folder are now refused, and so is a Workspace rooted in one. Listed: Workspaces rooted in a .git folder. If a tool really must reach .git, declare it with git: true.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        for (const tool of file.ast.tools) {
          if (tool.provider !== "Workspace") continue;
          const root = tool.args?.[0] as { kind?: string; value?: unknown } | undefined;
          if (root?.kind === "string" && typeof root.value === "string" && root.value.split(/[\\/]/).some((p) => p.toLowerCase() === ".git")) out.push({ file: file.path, line: tool.loc?.line, message: `${tool.name} is rooted in .git` });
        }
      }
      return out;
    },
  },
  {
    id: "secrets-not-in-urls",
    since: "1.10.0",
    title: "halo serve doesn't take the API token or a webhook secret from the URL",
    detail:
      "URLs end up in logs and proxies. The API (and /mcp) now needs Authorization: Bearer <token>; ?token= gets 401. A webhook's secret must come in the x-halo-secret header (or a GitHub signature); ?secret= is accepted only for a webhook with \"secretInQuery\": true, for senders that can only put it in the URL. Listed: webhooks with a secret.",
    find(project) {
      const hooks = Array.isArray(project.config.webhooks) ? (project.config.webhooks as Array<{ path?: string; secret?: unknown; secretInQuery?: boolean }>) : [];
      return hooks.filter((h) => h.secret && !h.secretInQuery).map((h) => ({ file: "halo.json", message: `webhook /hooks/${h.path}: send the secret as x-halo-secret, or add "secretInQuery": true` }));
    },
  },
  {
    id: "env-values-masked",
    since: "1.12.0",
    title: "A value read from Env is masked when a tool sends it back",
    detail:
      "A service that echoes a key it was sent (an error page quoting the Authorization header) put the key in the terminal, telemetry, recordings and the model's context. Halo now replaces each value it read from Env.NAME with [secret NAME] in tool results and errors. Values under 8 characters, numbers, booleans, words like us-east-1, host names, paths and plain URLs are left alone unless the variable's name says it's a secret. A pipeline that compared a tool's result with such a value (an account ID it also sends) now sees [secret NAME]. Listed: Env variables read by tools whose names don't say they're secrets. Redact(APIKey) also finds more kinds of secret (Bearer tokens, passwords in URLs, named hex secrets).",
    find(project) {
      const out: Finding[] = [];
      const secret = /KEY|TOKEN|SECRET|PASS|PWD|AUTH|CRED|PRIVATE|SIGN|SALT|DSN|WEBHOOK|COOKIE|SESSION/i;
      for (const file of project.files) {
        for (const tool of file.ast.tools) {
          const names = new Set([...JSON.stringify([tool.argList, tool.rules ?? []]).matchAll(/Env\.(\w+)|"path":\["Env","(\w+)"/g)].map((m) => m[1] ?? m[2]!));
          for (const n of names) if (!secret.test(n)) out.push({ file: file.path, line: tool.loc?.line, message: `${tool.name} reads Env.${n}: if a service sends its value back, the run sees [secret ${n}]` });
        }
      }
      return out;
    },
  },
  {
    id: "mcp-private-cwd",
    since: "1.12.0",
    title: "A stdio MCP server starts in a private empty folder",
    detail:
      "Bun and many dotenv libraries load .env from the folder a program starts in, so a server started in the project could read its keys. Without cwd:, a stdio MCP server now starts in a new empty folder, and relative paths in its command (./server.ts, server.ts, .) are made absolute against the project first. A server that needs to start in the project (python -m, uv run, a node_modules/.bin program, one that reads settings from its folder) needs cwd: \".\". Listed: each MCP tool with a command and no cwd:.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        for (const tool of file.ast.tools) {
          if (tool.provider !== "MCP" || tool.argList.some((a) => a.name === "cwd" || a.name === "url")) continue;
          const first = tool.argList.find((a) => !a.name)?.value;
          if (first?.kind !== "string" || /^https?:\/\//i.test(first.value.trim())) continue;
          out.push({ file: file.path, line: tool.loc?.line, message: `${tool.name} ("${first.value}") starts in an empty folder; add cwd: "." if it needs the project's` });
        }
      }
      return out;
    },
  },
  {
    id: "mcp-unknown-settings",
    since: "1.12.0",
    title: "An MCP setting Halo doesn't read is an error",
    detail:
      "Before 1.12.0, MCP(\"...\", timeout: 5) loaded and the setting did nothing: the call still waited the default 60 seconds. Now the file doesn't load. Rename each one to the setting you meant (timeout_ms, apiKey, ...) or remove it.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        if (file.ast.errors.length) continue;
        for (const d of validate(file.ast)) {
          if (d.severity === "error" && /MCP has no setting|MCP takes one server/.test(d.message)) out.push({ file: file.path, line: d.line, message: d.message });
        }
      }
      return out;
    },
  },
  {
    id: "remote-ssh-pinned",
    since: "1.12.0",
    title: "Remote over SSH ignores ~/.ssh/config settings that hand the host more than a shell",
    detail:
      "Halo now sets StrictHostKeyChecking yes (accept-new with accept_new_hosts: true), ForwardAgent no, ForwardX11 no, ClearAllForwardings yes, ControlMaster no and PermitLocalCommand no on every ssh call, and gives ssh only PATH, HOME, USER, LOGNAME, SSH_AUTH_SOCK, KRB5CCNAME, TMPDIR and LANG/LC_*, so a Host * block in ~/.ssh/config can't turn these back on and SendEnv can't send your API keys. Host aliases (HostName, User, Port, IdentityFile, ProxyJump) still work. A host that only worked because of StrictHostKeyChecking no now fails until its key is in known_hosts, or pinned with hostKey: \"SHA256:…\"; a remote command that used your forwarded agent (git clone over ssh on the host) needs a deploy key there. A remote command that exits 255 now returns exitCode 255 instead of failing as \"couldn't reach\", and a connection that drops while a command runs is no longer retried. write replaces a file by renaming a new one over it (a symlink there is replaced, not written through). Listed: each Remote tool that reaches a machine over SSH.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        for (const tool of file.ast.tools) {
          if (tool.provider !== "Remote") continue;
          const spec = tool.argList.find((a) => !a.name)?.value;
          if (spec?.kind !== "string" || /^(e2b|daytona|docker|auto)$/i.test(spec.value.trim())) continue;
          out.push({ file: file.path, line: tool.loc?.line, message: `${tool.name} (${spec.value}): ssh now ignores StrictHostKeyChecking no, ForwardAgent, port forwards, ControlMaster and SendEnv from your ssh config` });
        }
      }
      return out;
    },
  },
  {
    id: "remote-credential-files",
    since: "1.12.0",
    title: "Remote upload and download refuse credential files unless allowFiles: names them",
    detail:
      "An agent could be talked into Box.upload(from: \".env\") or a private key, sending it to the host or sandbox. Now upload refuses a credential file (.env, id_*, *.pem, *.key, .npmrc, .netrc, credentials.json...), or a symlink to one, and download won't write one here, unless the declaration names it: allowFiles: [\"deploy/.env\"] (for a sandbox, files: naming it exactly also works). Listed: Remote tools whose pipelines upload or download a path that looks like a credential file.",
    find(project) {
      const out: Finding[] = [];
      const cred = /(?:^|[\/"])(?:\.env(?:\.[\w.-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|[\w.-]+\.(?:pem|key|p12|pfx)|\.npmrc|\.netrc|\.pypirc|credentials(?:\.json)?)"/;
      for (const file of project.files) {
        const remotes = new Set(file.ast.tools.filter((t) => t.provider === "Remote" && !t.argList.some((a) => a.name === "allowFiles")).map((t) => t.name));
        if (!remotes.size) continue;
        const text = readFileSync(join(project.root, file.path), "utf8").split("\n");
        text.forEach((line, i) => {
          const m = /(\w+)\.(upload|download)\(/.exec(line);
          if (m && remotes.has(m[1]!) && cred.test(line) && !/\.env\.(example|sample|template)/.test(line)) out.push({ file: file.path, line: i + 1, message: `${m[1]}.${m[2]} names a credential file: add allowFiles: [...] to ${m[1]}'s declaration if it should` });
        });
      }
      return out;
    },
  },
  {
    id: "bash-ssh-options",
    since: "1.12.0",
    title: "A Bash placeholder in an ssh option that runs a command, or in a remote path, is refused",
    detail:
      "ssh runs -o ProxyCommand=, LocalCommand= and KnownHostsCommand= through a shell on this machine, turns -J into such a command, and scp and rsync can hand a remote path (host:{{f}}) to the remote host's shell; sftp reads a heredoc as its commands. These commands now fail before they run. Write the option out or put it under a Host alias in ~/.ssh/config (ProxyJump for a jump host), use a fixed remote path, and write ./{{f}} for a local scp path.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        for (const d of validate(file.ast)) {
          if (d.severity === "warning" && /ssh's \w+ option|is the value of (?:ssh|scp|sftp|rsync) |part of (?:ssh|scp|sftp)'s options|in a remote path|starts an scp path|commands sftp reads/.test(d.message)) out.push({ file: file.path, line: d.line, message: d.message });
        }
      }
      return out;
    },
  },
  {
    id: "mail-oauth-broker",
    since: "1.12.0",
    title: "Gmail and Outlook tokens go through the OAuth broker, and a rotated refresh token is kept",
    detail:
      "An Email tool with via: \"gmail\" or \"outlook\" that signs in with clientId: (a refresh token, or an app's client secret) now gets its tokens from Halo's OAuth broker. Its settings work as before. What changes: when the provider sends a new refresh token (Microsoft does on every refresh), Halo keeps it outside the project, in ~/.config/halo/credentials.json or the macOS Keychain, keyed by this project and the tool's name, and spends it next time instead of the one in Env (which Halo used to keep sending, until the provider refused it). A new value put in Env wins over the kept one. halo auth list shows it. Where nothing can answer a Keychain prompt (CI on a Mac), set HALO_CREDENTIALS_STORE=file. You can also move the tool to auth: with an OAuth declaration and connect it once with halo auth login. Listed: each such Email tool.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        for (const tool of file.ast.tools) {
          if (tool.provider !== "Email" || !tool.argList.some((a) => a.name === "clientId") || tool.argList.some((a) => a.name === "auth" || a.name === "accessToken")) continue;
          const via = tool.argList.find((a) => a.name === "via")?.value;
          const service = via?.kind === "string" ? via.value.toLowerCase() : "";
          if (service !== "gmail" && service !== "outlook") continue;
          out.push({ file: file.path, line: tool.loc?.line, message: `${tool.name} (Email via ${service}) signs in through the OAuth broker: a refresh token the provider rotates is kept outside the project and used next time` });
        }
      }
      return out;
    },
  },
  {
    id: "serve-run-owners",
    since: "1.12.0",
    title: "halo serve records who started each run; schedules' and watches' runs are the service's",
    detail:
      "Every run halo serve starts records its owner: the operator (HALO_SERVE_TOKEN, through the API, Studio or /mcp), a user (halo.json's new \"users\", each with a token of their own), the service (a webhook, a schedule or a watch) or a package's consumer. In 1.12.0's first OAuth build, a schedule's or a watch's run counted as the operator's, so when it paused for an OAuth connection Studio offered a /connect link. Now it is the service's, like a webhook's: connect the account on the host with halo auth login <Connection>, then resume the run. Runs started over /mcp now record the operator too. With \"users\" set, each user sees and acts on only their own runs (an admin on all), a request needs a token, and Slack buttons act only for users whose \"slack\" id is set. Listed: schedules and watches in halo.json.",
    find(project) {
      const out: Finding[] = [];
      for (const kind of ["schedules", "watches"] as const) {
        const list = Array.isArray(project.config[kind]) ? (project.config[kind] as Array<{ pipeline?: unknown }>) : [];
        for (const s of list) if (typeof s?.pipeline === "string") out.push({ file: "halo.json", message: `${kind === "schedules" ? "schedule" : "watch"} for ${s.pipeline}: its runs are the service's; a connection one pauses for is connected with halo auth login on the host` });
      }
      return out;
    },
  },
  {
    id: "bash-private-home",
    since: "1.12.1",
    title: "Bash commands get a private, empty HOME",
    detail:
      "A Bash command used to get Halo's own HOME, so a model choosing its command could read ~/.config/halo/credentials.json (OAuth tokens, when they aren't in the Keychain), rewrite ~/.config/halo/trust.json, or use ~/.ssh and other tools' saved logins. Now HOME is a new empty folder for each command, removed afterwards, as Code's is. A command that needs the real one (git with your ~/.gitconfig, gh, aws, ssh with your keys) needs Bash(env: [\"HOME\"]), which also gives it everything under it. A private HOME is not a sandbox: a command still runs as you and can read a file by its full path. Listed: Bash tools without HOME in env: whose commands name ~ or $HOME.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        const tools = file.ast.tools.filter((t) => t.provider === "Bash");
        if (!tools.length) continue;
        const lines = readFileSync(join(project.root, file.path), "utf8").split("\n");
        for (const tool of tools) {
          const env = tool.argList.find((a) => a.name === "env")?.value;
          if (env?.kind === "list" && env.items.some((v) => v.kind === "string" && v.value === "HOME")) continue;
          const call = new RegExp(`\\b${tool.name}\\.\\w+\\s*\\(`);
          const at = lines.findIndex((line) => call.test(line) && /(^|[\s"'=:(])~\/|\$\{?HOME\b/.test(line));
          if (at >= 0) out.push({ file: file.path, line: at + 1, message: `${tool.name}'s commands use ~ or $HOME, which is now an empty folder; add env: ["HOME"] if they need yours` });
        }
      }
      return out;
    },
  },
  {
    id: "halo-key-env",
    since: "1.13.0",
    title: "HALO_KEY_ variables belong to the Key tool",
    detail:
      'Halo now moves every HALO_KEY_ variable out of its environment when it starts, as it does HALO_WALLET_ ones, so a Key tool with source: "env" is the only thing that can read it. Env.HALO_KEY_X in a declaration, or HALO_KEY_X in a Bash env: or a Remote secrets: list, is an error, since the value is no longer there. Rename the variable, or move the key into a Key tool (tool Deploy : Key(source: "env", alg: "Ed25519") reads HALO_KEY_DEPLOY). Listed: each place a .halo file or halo.json names a HALO_KEY_ variable.',
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        const lines = readFileSync(join(project.root, file.path), "utf8").split("\n");
        for (const [i, line] of lines.entries()) {
          const m = /\bHALO_KEY_\w+/.exec(line.replace(/\/\/.*$/, ""));
          if (m) out.push({ file: file.path, line: i + 1, message: `names ${m[0]}, which Halo now takes out of its environment for the Key tool` });
        }
      }
      const config = JSON.stringify(project.config);
      for (const m of new Set(config.match(/\bHALO_KEY_\w+/g) ?? [])) out.push({ file: "halo.json", message: `names ${m}, which Halo now takes out of its environment for the Key tool` });
      return out;
    },
  },
  {
    id: "mcp-server-lifetime",
    since: "1.13.0",
    title: "A stdio MCP server is stopped when idle under halo serve, restarted with a wait, and closed with its children",
    detail:
      "Under halo serve and halo mcp, a stdio MCP server that has had no requests for 10 minutes is stopped, and the next call starts a new one, so anything it kept in memory is gone; set idle_ms: 0 to keep it running (halo run never stops one). A server that exits by itself is started again after a wait (0.5s, doubling up to 30s); after 5 exits in 5 minutes, calls fail with MCP_CRASHING until the oldest is 5 minutes old. Each server runs in its own process group, so closing it (or Ctrl-C) also ends what it started, such as npx's node child, after kill_grace_ms (2000) between SIGTERM and SIGKILL. Listed: each MCP tool with a command and no idle_ms:.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        for (const tool of file.ast.tools) {
          if (tool.provider !== "MCP" || tool.argList.some((a) => a.name === "idle_ms" || a.name === "url")) continue;
          const first = tool.argList.find((a) => !a.name)?.value;
          if (first?.kind !== "string" || /^https?:\/\//i.test(first.value.trim())) continue;
          out.push({ file: file.path, line: tool.loc?.line, message: `${tool.name} is stopped after 10 idle minutes under halo serve; add idle_ms: 0 if it keeps state in memory you need` });
        }
      }
      return out;
    },
  },
  {
    id: "vectorstore-upsert-key",
    since: "1.13.0",
    title: "VectorStore.upsert with key: replaces the entry that has that key",
    detail:
      "upsert used to be another name for log: it added an entry every time, and a key: argument was stored as metadata. Now upsert with a key: replaces the entry that has that key in the namespace (the old one is deleted, the new one gets a new id), so calling it twice leaves one entry. Without key: it still adds. Entries saved before this change have no key to match (their key: sits in metadata only), so the first upsert after upgrading adds, and later ones replace. Postgres (url:) still adds. If you relied on two entries with the same key: rename the argument (source:, ref:), or call log. Listed: upsert calls on a VectorStore that pass key:.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        const stores = new Set([...file.ast.tools, ...file.ast.stores].filter((t) => t.provider === "VectorStore").map((t) => t.name));
        if (!stores.size) continue;
        const text = readFileSync(join(project.root, file.path), "utf8");
        for (const m of text.matchAll(/\b(\w+)\.upsert\(/g)) {
          if (!stores.has(m[1]!)) continue;
          // The call's own arguments: up to the matching parenthesis, strings skipped.
          let depth = 1;
          let i = m.index! + m[0].length;
          let quote = "";
          for (; i < text.length && depth > 0; i++) {
            const c = text[i]!;
            if (quote) {
              if (c === "\\") i++;
              else if (c === quote) quote = "";
            } else if (c === '"' || c === "'") quote = c;
            else if (c === "(") depth++;
            else if (c === ")") depth--;
          }
          const args = text.slice(m.index! + m[0].length, i);
          // `key:` at the call's top level (not inside a nested list or object).
          let level = 0;
          let q = "";
          let top = "";
          for (let j = 0; j < args.length; j++) {
            const c = args[j]!;
            if (q) {
              if (c === "\\") j++;
              else if (c === q) q = "";
              continue;
            }
            if (c === '"' || c === "'") q = c;
            else if ("([{".includes(c)) level++;
            else if (")]}".includes(c)) level--;
            else if (level === 0) top += c;
          }
          if (/(?:^|,)\s*key\s*:/.test(top)) out.push({ file: file.path, line: text.slice(0, m.index).split("\n").length, message: `${m[1]}.upsert passes key:, so it now replaces the entry with that key instead of adding another` });
        }
      }
      return out;
    },
  },
  {
    id: "branch-approvals-pause",
    since: "1.13.0",
    title: "An approval in a fan-out, each or branch arm pauses the run instead of failing it",
    detail:
      "An agent called as a branch of a top-level |* { ... } or |* each, or as a top-level branch arm, whose policy asks for approval (ApproveTools, ApproveEffects) used to fail with APPROVAL_NEEDED when nothing could ask at once (halo serve, halo mcp, halo run without a terminal). Now the run pauses until a person answers; the other branches finish first, and only the waiting branch continues. A run that failed before now waits. With onInterrupt or halo run in a terminal, nothing changes. A pipeline called from another still can't pause: halo validate now warns where a called pipeline's agent asks for approval, so halo validate --strict fails there until the agent is called from the calling pipeline instead. Under halo serve, POST /api/runs/<id>/signal answers a fan-out's or each's branch only with that pause's pauseId (paused.pauseId in GET /api/runs/<id>), and refuses it with 409 otherwise, so an answer can't land on the next branch.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        const policies = new Map(file.ast.policies.map((p) => [p.name, p]));
        const asks = new Set(file.ast.agents.filter((a) => (a.requires ?? []).some((p) => (policies.get(p)?.rules ?? []).some((r) => r.name === "ApproveTools" || r.name === "ApproveEffects"))).map((a) => a.name));
        for (const p of file.ast.pipelines) {
          for (const st of p.pipeline) {
            const calls = st.kind === "fanout" ? st.stages : st.kind === "each" ? [st.call] : st.kind === "branch" ? st.arms.map((a) => a.call) : [];
            const hit = calls.find((c) => c.method && asks.has(c.callee));
            if (hit) out.push({ file: file.path, line: hit.loc?.line ?? st.loc?.line, message: `${p.name}: ${hit.callee}.${hit.method} in a ${st.kind === "fanout" ? "fan-out" : st.kind === "each" ? "|* each" : "branch arm"} now pauses for approval instead of failing when nothing can ask at once` });
          }
        }
        for (const d of validate(file.ast)) {
          if (d.severity === "warning" && d.message.includes("can stop for a person's approval")) out.push({ file: file.path, line: d.line, message: d.message });
        }
      }
      return out;
    },
  },
  {
    id: "within-reserved",
    since: "1.13.0",
    title: "within is a keyword: it can't name an agent, tool, policy, pipeline, parameter or each variable",
    detail:
      "`|> Call() within Scope` runs a call inside a scope that can only narrow what it may do (see Scopes in the guide). `within` still works as a method name, a named argument, an `as` name and in context paths, but no longer as the name of a declaration, a pipeline parameter, an each(...) variable or an imported name, so a file that used it that way doesn't parse. Rename it (e.g. to inside). Listed: each line of such a file that uses within outside strings and comments.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        if (!file.ast.errors.length) continue;
        // Strings and comments blanked out, keeping line breaks, so line numbers stay right.
        const blank = (m: string) => m.replace(/[^\n]/g, " ");
        const code = readFileSync(join(project.root, file.path), "utf8").replace(/"""[\s\S]*?"""|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, blank);
        code.split("\n").forEach((line, i) => {
          if (WITHIN_AS_NAME.some((re) => re.test(line))) out.push({ file: file.path, line: i + 1, message: `"within" is used as a name here, and is now a keyword: rename it` });
        });
      }
      return out;
    },
  },
  {
    id: "approval-needs-answer",
    since: "1.13.0",
    title: "Under halo serve, a tool-call approval needs an answer: an empty one is refused",
    detail:
      'POST /api/runs/<id>/signal with no answer (an empty body, {}, null, or {"answer": ""}) used to count as approve, for any pause. For a run waiting for approval of a tool call (waitingFor: "approval") it is now refused with 400, and the call doesn\'t run: send {"answer": "approve"} (or yes, ok, allow, approved), {"payload": {"approved": true}}, or a refusal such as {"answer": "reject"}. An approval link\'s form likewise refuses an empty typed answer. A yield or listen still takes an empty answer as approve. Listed: each agent whose policy asks for approval (ApproveTools, ApproveEffects).',
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        const policies = new Map(file.ast.policies.map((p) => [p.name, p]));
        for (const a of file.ast.agents) {
          if ((a.requires ?? []).some((p) => (policies.get(p)?.rules ?? []).some((r) => r.name === "ApproveTools" || r.name === "ApproveEffects"))) {
            out.push({ file: file.path, line: a.loc?.line, message: `${a.name}'s tool calls wait for approval: under halo serve, answer them with {"answer": "approve"} or {"answer": "reject"}, since an empty /signal body is now refused` });
          }
        }
      }
      return out;
    },
  },
  {
    id: "answer-by-via",
    since: "1.13.0",
    title: "Under halo serve, who answered (by, via) is the server's to say",
    detail:
      'An answer that is an object (a word like approve becomes one) now gets by and via from halo serve, replacing any the answer carried, so nobody can answer in someone else\'s name. Through POST /api/runs/<id>/signal (and Studio), by is the user whose token was sent, or "operator" for HALO_SERVE_TOKEN, and via is "api"; through an approval link, via is "approval-link" and by is removed, since anyone holding the link can use it; Slack\'s were already set this way. A pipeline that read by or via from an answer a client sent, or passes the whole answer on, sees these instead. Listed: each line of a .halo file that reads .by or .via.',
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        const lines = readFileSync(join(project.root, file.path), "utf8").split("\n");
        for (const [i, line] of lines.entries()) {
          // In code or in a {{...}} in a string; a method named by or via isn't one.
          const m = /\.(by|via)\b(?!\s*\()/.exec(line.replace(/\/\/.*$/, ""));
          if (m) out.push({ file: file.path, line: i + 1, message: `reads .${m[1]}: an answer's ${m[1]} is now set by halo serve, not by whoever sent it` });
        }
      }
      return out;
    },
  },
  {
    id: "remote-from-symlinks",
    since: "1.13.0",
    title: "A sandbox's from: copy leaves behind symlinks that lead out of it or to a file it doesn't copy in, and apply doesn't write through symlinks",
    detail:
      "from: copied a symlink as the file it points to, wherever that was: a file outside the from: folder or outside the project, a credential file (.npmrc, .env...), .git/config or a file git ignores. Now a symlink, or a path through a symlinked folder, is copied (as the file it leads to) only when that file is copied in anyway: inside from:, listed by git (or the folder walk), inside files:, and not a credential file files: leaves out. Others are left out, and info() lists them as skipped. Without git, symlinks to such files are now copied, where before every symlink was left out. Copy the file itself into the project if the sandbox needs it. apply no longer writes (or deletes) through a symlink in the project, which could lead to a credential file or outside files:; a change there is listed as outside: edit the file the link leads to instead. Listed: each symlink in a sandbox's from: (left out, or no longer written through).",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        const policies = new Map(file.ast.policies.map((p) => [p.name, p]));
        const copies: { name: string; line?: number; root?: string; from: string; files?: string[] }[] = [];
        const text = (v: { kind: string; value?: unknown } | undefined) => (v?.kind === "string" && typeof v.value === "string" ? v.value : undefined);
        for (const tool of file.ast.tools) {
          if (tool.provider !== "Remote") continue;
          const arg = (n: string) => tool.argList.find((a) => a.name === n)?.value;
          const from = text(arg("from"));
          if (from === undefined) continue;
          const files = arg("files");
          const list = files?.kind === "list" ? files.items.map(text).filter((x): x is string => x !== undefined) : text(files) !== undefined ? [text(files)!] : undefined;
          copies.push({ name: tool.name, line: tool.loc?.line, root: text(arg("root")), from, files: list?.map((f) => scopePath(f) ?? f) });
        }
        for (const agent of file.ast.agents) {
          const choice = sandboxChoice(agent);
          const limits = sandboxLimits(agent, policies);
          if (choice.kind === "service" && limits.files) copies.push({ name: choice.tool, line: agent.loc?.line, from: ".", files: limits.files });
        }
        for (const c of copies) {
          const dir = resolve(project.root, c.root ?? ".", c.from);
          if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
          const { skipped, links } = projectFiles(dir, (p) => copiedIn(p, c.files));
          for (const link of skipped) out.push({ file: file.path, line: c.line, message: `${c.name}: from: "${c.from}" now leaves out ${link}, a symlink that leads out of it or to a file it doesn't copy in` });
          for (const link of links) out.push({ file: file.path, line: c.line, message: `${c.name}: apply now lists a change to ${link}, a symlink in from: "${c.from}", as outside instead of writing through it` });
        }
      }
      return out;
    },
  },
  {
    id: "mcp-limits",
    since: "1.13.0",
    title: "An MCP server's lists, responses and lines are limited",
    detail:
      "Halo used to read whatever an MCP server sent: a list that never ended, a response of any size (a small gzip body that unpacks to 100 MB), a stdio line of any length. Now a tools/list or resources/list stops after 100 pages or 10,000 items (max_pages:, max_items:), an HTTP response is cut off at 16 MiB once decoded, and a stdio server that writes a line over 16 MiB is stopped (max_response_bytes:). The call fails with MCP_LIMIT, naming the server and the setting. A server that really sends more needs the setting raised, e.g. MCP(url: \"https://files.example/mcp\", max_response_bytes: 67108864). Listed: each MCP tool that sets none of max_pages:, max_items: or max_response_bytes:.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        for (const tool of file.ast.tools) {
          if (tool.provider !== "MCP" || tool.argList.some((a) => a.name === "max_pages" || a.name === "max_items" || a.name === "max_response_bytes")) continue;
          out.push({ file: file.path, line: tool.loc?.line, message: `${tool.name} now fails with MCP_LIMIT past 100 pages or 10,000 items of a list, or a response (or stdio line) over 16 MiB; set max_pages:, max_items: or max_response_bytes: if its server sends more` });
        }
      }
      return out;
    },
  },
  {
    id: "approval-whole-call",
    since: "1.13.0",
    title: "An approval question shows the whole call, and refuses one too long to review",
    detail:
      "The question for a tool call that needs approval (ApproveTools, ApproveEffects) used to cut the arguments at 2000 characters, so what was past that was approved unread. Now every character of the arguments is shown; a call with more than 20,000 characters of arguments is refused (the tool doesn't run, and the model is told \"arguments too long to review\") instead of asked about, so an agent that sends that much (a whole file as content:) now has the call refused: have it write in parts, or move that tool out of the approval policy and into one that doesn't ask. A bidi or zero-width character in the arguments is shown as a mark like ⟨U+202E⟩. Listed: each agent whose policies ask for approval.",
    find(project) {
      const out: Finding[] = [];
      for (const file of project.files) {
        const policies = new Map(file.ast.policies.map((p) => [p.name, p]));
        for (const agent of file.ast.agents) {
          const asks = (agent.requires ?? []).some((p) => (policies.get(p)?.rules ?? []).some((r) => r.name === "ApproveTools" || r.name === "ApproveEffects"));
          if (asks) out.push({ file: file.path, line: agent.loc?.line, message: `${agent.name} asks for approval of tool calls: a call with over 20,000 characters of arguments is now refused, not asked about` });
        }
      }
      return out;
    },
  },
  {
    id: "no-redirects-from-configured-urls",
    since: "1.13.0",
    title: "halo serve doesn't follow a redirect from notify.webhook, notify.slack or a Handoff URL, and a watch keeps its headers to its own origin",
    detail:
      "A redirect from notify.webhook, notify.slack or a Handoff tool's URL used to be followed, which sent the body, and the Halo-Signature that proves it came from Halo (a 307 or 308), or a Slack announcement with its approval link, to wherever the redirect named. Now a 3xx answer is a failed delivery, logged with where it pointed, and a callback that got one isn't retried. Use the address your app really answers at (https:// rather than http://, the path with or without its trailing slash). A watch with a url still follows redirects (up to 5), but its headers are sent only to the origin written in halo.json, so a watched address that moves to another host is read without them. Listed: each URL halo.json or a Handoff tool configures, and each watch with headers.",
    find(project) {
      const out: Finding[] = [];
      const notify = (project.config.notify ?? {}) as { webhook?: unknown; slack?: unknown };
      for (const key of ["webhook", "slack"] as const) {
        if (typeof notify[key] === "string") out.push({ file: "halo.json", message: `notify.${key} (${notify[key]}) must answer directly: a redirect from it is now a failed delivery` });
      }
      const watches = Array.isArray(project.config.watches) ? (project.config.watches as Array<{ pipeline?: unknown; url?: unknown; headers?: unknown }>) : [];
      for (const w of watches) {
        if (typeof w?.url === "string" && w.headers && typeof w.headers === "object" && Object.keys(w.headers).length) out.push({ file: "halo.json", message: `watch for ${String(w.pipeline)}: its headers are no longer sent to another origin if ${w.url} redirects there` });
      }
      for (const file of project.files) {
        for (const tool of file.ast.tools) {
          if (tool.provider === "Handoff") out.push({ file: file.path, line: tool.loc?.line, message: `${tool.name} must answer directly: a redirect from its URL now fails the step instead of being followed` });
        }
      }
      return out;
    },
  },
  {
    id: "serve-pages-hardened",
    since: "1.13.0",
    title: "Approval, Connect and Studio pages can't be framed, and a file's address is a link only if it is http(s)",
    detail:
      "The pages halo serve renders (an approval link, a Connect link) are sent with a Content-Security-Policy that loads only their own pictures, sound and video, X-Frame-Options: DENY, no Referer and nosniff; Studio's page at / gets no-framing, no-referrer and nosniff (no script policy). A page of yours that shows one of them in an iframe stops working: link to it instead. The approval page shows a file's address as a link only when it is an http or https address or one of Halo's own file paths (anything else is shown as text), marks text an agent wrote inside the question as \"written by the agent\", and shows bidi and zero-width characters in names as marks like ⟨U+202E⟩ (also in Slack announcements). Listed: halo.json settings that send people these links (publicUrl, notify).",
    find(project) {
      const out: Finding[] = [];
      const notify = (project.config.notify ?? {}) as Record<string, unknown>;
      if (typeof project.config.publicUrl === "string") out.push({ file: "halo.json", message: "publicUrl: approval and Connect links point here; a page that shows them in an iframe stops working" });
      for (const key of ["slack", "webhook"] as const) if (typeof notify[key] === "string") out.push({ file: "halo.json", message: `notify.${key}: it sends approval links, which now open a page that can't be framed` });
      return out;
    },
  },
];

export interface MigrationResult {
  id: string;
  since: string;
  title: string;
  detail: string;
  /** Whether `--write` can apply it. */
  automatic: boolean;
  findings: Finding[];
  applied: boolean;
  /** Why applying it failed. */
  error?: string;
}

export interface MigrationReport {
  root: string;
  /** This Halo. */
  halo: string;
  /** The version the project was written for, when halo.json (or --from) says. */
  from?: string;
  /** Set when the project is for a newer Halo than this one: the range it asks for. Nothing else is checked. */
  needsUpgrade?: string;
  /** Migrations that found something, oldest first. */
  results: MigrationResult[];
  /** The `halo` range to record in halo.json, when it is behind. */
  stamp?: { before?: string; after: string; written: boolean };
}

export interface MigrateOptions extends ApplyOptions {
  /** Apply what can be applied, and record the version. */
  write?: boolean;
  /** Treat the project as written for this version, whatever halo.json says. */
  from?: string;
  haloVersion?: string;
  migrations?: Migration[];
}

export class MigrateError extends Error {}

const core = (version: string) => {
  const v = parseVersion(version);
  return v ? `${v.major}.${v.minor}.${v.patch}` : version;
};

/** The range a project written with this Halo records: "^1.4.0" for 1.4.0 and for its next and nightly builds. */
export const haloRange = (version: string = HALO_VERSION) => `^${core(version)}`;

/** The lowest version a range accepts ("^1.3.0" is 1.3.0), or undefined when it has no lower bound. */
export function minVersion(range: string): string | undefined {
  let lowest: string | undefined;
  for (const set of parseRange(range)) {
    const lower = set.filter((c) => c.op === ">=" || c.op === "=" || c.op === ">").map((c) => core(c.v.raw));
    if (!lower.length) return undefined;
    const bound = lower.sort(compare).at(-1)!;
    if (!lowest || compare(bound, lowest) < 0) lowest = bound;
  }
  return lowest;
}

export function loadProject(root: string): Project {
  root = resolve(root);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new MigrateError(`${root} is not a folder`);
  const files: ProjectFile[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".halo")) files.push({ path: relative(root, full).split("\\").join("/"), ast: parse(readFileSync(full, "utf8")) });
    }
  };
  walk(root);
  return { root, config: readProjectConfig(root), files };
}

/** Check a project against this Halo, and with `write`, bring it up to date. */
export async function migrateProject(root: string, options: MigrateOptions = {}): Promise<MigrationReport> {
  const halo = options.haloVersion ?? HALO_VERSION;
  // Changes from a Halo newer than this one aren't this one's to make.
  const migrations = [...(options.migrations ?? MIGRATIONS)].filter((m) => compare(m.since, core(halo)) <= 0).sort((a, b) => compare(a.since, b.since));
  let project = loadProject(root);
  const report: MigrationReport = { root: project.root, halo, results: [] };

  const range = typeof project.config.halo === "string" ? project.config.halo : undefined;
  let written: string | undefined;
  if (range !== undefined) {
    try {
      written = minVersion(range);
    } catch {
      throw new MigrateError(`halo.json: "halo" is "${range}", which is not a version range (write one like "^${core(halo)}")`);
    }
    // Checked against this Halo's release, so a next or nightly build of 1.5.0 runs a project written for 1.5.0.
    if (written && !satisfies(core(halo), range) && compare(written, core(halo)) > 0) {
      report.needsUpgrade = range;
      return report;
    }
  }
  if (options.from !== undefined && !parseVersion(options.from)) throw new MigrateError(`--from takes a Halo version like 1.2.0, not "${options.from}"`);
  const from = options.from !== undefined ? core(options.from) : written;
  if (from) report.from = from;

  let failed = false;
  for (const m of migrations) {
    if (from && compare(m.since, from) <= 0) continue;
    const findings = m.find(project);
    if (!findings.length) continue;
    const result: MigrationResult = { id: m.id, since: m.since, title: m.title, detail: m.detail, automatic: !!m.apply, findings, applied: false };
    report.results.push(result);
    if (!options.write || !m.apply) continue;
    try {
      await m.apply(project, options);
      result.applied = true;
      // A later migration reads the files as this one left them.
      project = loadProject(root);
    } catch (err) {
      result.error = err instanceof Error ? err.message : String(err);
      failed = true;
    }
  }

  // The lowest Halo the project is now right for: the newest change it has been checked against.
  const newest = migrations.at(-1)?.since;
  if (newest && (!written || compare(written, newest) < 0)) {
    report.stamp = { ...(range !== undefined ? { before: range } : {}), after: `^${newest}`, written: false };
    if (options.write && !failed) {
      const config = readProjectConfig(project.root);
      writeProjectConfig(project.root, { ...config, halo: report.stamp.after });
      report.stamp.written = true;
    }
  }
  return report;
}

/**
 * What `halo validate` and `halo serve` say about a project that is behind or ahead of this
 * Halo, or undefined when there is nothing to say. Never throws: it is a hint.
 */
export async function migrationHint(root: string, haloVersion?: string): Promise<string | undefined> {
  try {
    const report = await migrateProject(root, { haloVersion });
    if (report.needsUpgrade) return `This project is written for Halo ${report.needsUpgrade}, and this is Halo ${report.halo}. Run \`halo upgrade\`.`;
    const n = report.results.reduce((sum, r) => sum + r.findings.length, 0);
    if (!n) return undefined;
    const since = report.from ? `since Halo ${report.from}` : "in newer versions of Halo";
    return `${n} thing(s) in this project are affected by changes ${since}. Run \`halo migrate\` to see them.`;
  } catch {
    return undefined;
  }
}
