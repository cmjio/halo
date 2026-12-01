# Maintaining Halo: a 101

How to extend Halo's language and runtime, on your own, without anyone to ask. It says where to go, what you need, how to test, when to say no, which conventions we hold to, and how a change gets from your laptop to a release.

It is for maintainers. [CONTRIBUTING.md](CONTRIBUTING.md) is the short version for outside contributors, and [`.github/RELEASING.md`](.github/RELEASING.md) is the full release runbook. This guide ties them together and fills the gaps.

**How much of this is checked.** Every command, file path and function name below was read in the repo at v1.12.0. The worked example in [Tutorial 1](#tutorial-1-add-a-built-in-tool-provider) was built in a scratch worktree: it passed its own tests, `test/providers-local.test.ts` and `test/builtins-kit.test.ts`, and `halo tools` listed it. `bun run generate` reproduced the committed parser byte for byte. Things I could not check are in [What this guide doesn't cover](#what-this-guide-doesnt-cover).

## Contents

1. [Mission, vision and principles](#1-mission-vision-and-principles)
2. [How a `.halo` file becomes a run](#2-how-a-halo-file-becomes-a-run)
3. [Set up and the daily loop](#3-set-up-and-the-daily-loop)
4. [Should I extend Halo at all?](#4-should-i-extend-halo-at-all)
5. [Tutorial 1: add a built-in tool provider](#tutorial-1-add-a-built-in-tool-provider)
6. [Tutorial 2: add a System method, a directive or a policy rule](#tutorial-2-add-a-system-method-a-directive-or-a-policy-rule)
7. [Tutorial 3: change the syntax](#tutorial-3-change-the-syntax)
8. [Testing](#8-testing)
9. [Conventions](#9-conventions)
10. [Build](#10-build)
11. [Release](#11-release)
12. [Gotchas](#12-gotchas)
13. [Definition of done, by kind of change](#13-definition-of-done-by-kind-of-change)
14. [A first week](#14-a-first-week)
15. [What this guide doesn't cover](#what-this-guide-doesnt-cover)

---

## 1. Mission, vision and principles

The repo has no single mission statement. What follows is drawn from the README, `docs/spec.md`, `docs/guide/architecture/guardrails-and-safety.md`, `SECURITY.md`, the proposals and the 1.9.0 release. Rewrite it in your own words if it's off. It is here so you have something to test a change against.

**Mission.** Let people write AI workflows as declarations that can be read, checked and audited, and let the rules that must hold be enforced by code, not by a prompt.

**Vision.** A `.halo` file you can read aloud, and before you run it, ask what it could do (`halo plan`), whether a change made it more powerful (`halo compare`), and what it did last time (`halo replay`). A run that can pause for a person, resume days later, and prove what it did (`context.trace`). Agents that can choose their own tool calls, fenced in by policies.

**Principles.** Each one has evidence in the code. Use them as questions when you review your own change.

| Principle | Where you can see it | The question to ask |
|---|---|---|
| **Declarative and readable.** A workflow is declarations plus pipe operators, not control-flow code. | `docs/spec.md` ("readable, auditable data flows"); gates, branches and loops are stages, not statements | Can someone who hasn't seen my feature read the `.halo` that uses it? |
| **Rules live in code, not prompts.** A system prompt can be talked around; a policy can't. | `docs/guide/architecture/guardrails-and-safety.md`; `src/runtime/policies.ts` | Am I relying on a model to behave, where I could check in code? |
| **Zero trust, least authority.** An agent uses only what it `equips`. Every tool method declares an effect. | `ToolEffect` in `src/runtime/tools.ts`; `halo plan` lists effects; `src/fence.ts` | Does it reach files, network, a shell or a secret? Is that visible in `plan`, and can a policy limit it? |
| **Fail closed, and never silently.** A name that can't do anything is an error, with what was meant. A check that can't be decided refuses. | 1.9.0 ("a misspelling stops the file"); `src/runtime/safe-regex.ts`; `didYouMean` in `src/parser/validate.ts` | If it's wrong, does it stop with a clear message, or quietly run as if the rule weren't there? |
| **Deterministic and testable offline.** No API key, no network, in tests. | `halo test`, `--mock`, `mockAll`, `halo replay` | Can I test this with no network? |
| **Existing projects keep working.** If behavior changes, a migration finds and (where safe) rewrites the old form. | `MIGRATIONS` in `src/migrate/index.ts` | Does a project that worked on the last release behave the same? |
| **Say what isn't done.** Unfinished things are labelled, not hidden. | `Tone`, `Anonymize` and `MaxDensity` are "recognized but not enforced yet", and validate warns | Does the doc say exactly what is and isn't enforced? |
| **One small runtime.** Bun, one process, built-in APIs. | `CLAUDE.md` (use `Bun.serve`, `bun:sqlite`, `Bun.file`; no express, no dotenv) | Do I need a new dependency? |

**Non-goals** we've already written down: Halo has no test syntax of its own ("for assertions, use `bun test`"); patterns are regular languages, not a general parser language (`proposals/regex.md`); `Code(...)` is not a sandbox; Halo doesn't prove things about what models will try, only about what the rules let through.

---

## 2. How a `.halo` file becomes a run

```mermaid
flowchart TD
    A[".halo source"] --> B["parse: src/parser/index.ts (ANTLR parser and Walker)"]
    B --> C["AST: src/parser/types.ts"]
    C --> D["link: src/linker (resolves use imports)"]
    D --> E["validate: src/parser/validate.ts"]
    E --> F["plan: src/plan.ts"]
    E --> G["run: src/runtime/runtime.ts (executeStages)"]
    G --> H["agents: adapters, router, policies"]
    G --> I["tools: providers in src/runtime"]
    G --> J["pause, resume, checkpoint, trace"]
```

The AST is the contract between the front end and everything else. `halo parse file.halo` prints it as JSON, which is the fastest way to see what the parser made of your syntax.

### Where things live

| Path | What's there | You'll go here to |
|---|---|---|
| `grammars/Halo.g4` | The grammar. **The source of truth for syntax.** | Change syntax |
| `src/parser/generated/` | ANTLR output, committed. **Never edit by hand.** | Nothing; `bun run generate` rewrites it |
| `src/parser/index.ts` | `parse()` and the `Walker` that turns parse-tree nodes into AST nodes | Teach the parser a new shape |
| `src/parser/types.ts` | AST types (`PipelineStage`, `Directive`, ...) | Add or change an AST node |
| `src/parser/builtins.ts` | **Closed catalogs of built-in names**: `DIRECTIVES`, `SYSTEM_METHODS`, `TOOL_PROVIDERS`, `ENFORCED_RULES`, `SCHEMA_TYPES`, ... | Add a name. Start here for most extensions |
| `src/parser/validate.ts` | The validator behind `halo validate` | Add a check or an error message |
| `src/parser/labels.ts` | `stageLabel`: how a stage is named in events and traces | Add a stage kind |
| `src/linker/` | `use` imports: resolves files and packages, qualifies names | Anything that walks stages or names |
| `src/runtime/runtime.ts` | `HaloRuntime`: `executeStages`, `systemCall`, pause/resume, checkpoints, trace | Change how a run behaves |
| `src/runtime/policies.ts`, `tool-rules.ts` | Policy enforcement | Add a policy rule |
| `src/runtime/tools.ts` | Provider types (`ToolProvider`, `ToolCall`, `ToolEffect`) and the REST/POST providers | Read the provider contract |
| `src/runtime/providers/` | Local built-in providers (`clock.ts`, `kv.ts`, `workspace.ts`, ...) and `index.ts`, which registers them | Add a provider |
| `src/runtime/adapter.ts`, `router.ts` | Model adapters and routing | Add a model provider |
| `src/cli.ts` | Every `halo <command>` | Add a command |
| `src/plan.ts`, `src/fence.ts`, `src/compare.ts`, `src/evolve.ts` | `plan`, the "can it do more than before" fence, `compare`, `evolve` | Anything that changes what a run can do |
| `src/migrate/index.ts` | `MIGRATIONS` and `halo migrate` | Ship a breaking change |
| `src/lsp/` | Language server: completions, hover, diagnostics | Make editors know your change |
| `src/serve/` | `halo serve`, schedules, webhooks, MCP server | Serving behavior |
| `src/registry/` | Tool packages: install, trust, lockfile | Package behavior |
| `editors/` | VS Code, Zed, Sublime, tree-sitter | Keep editors in step with syntax |
| `docs/` | The published docs (VitePress) | Document the change |
| `proposals/` | Design documents, **not** published | Propose a big change |
| `examples/`, `blueprints/` | Every file is validated by tests and CI | Show the feature in use |
| `site/`, `studio/`, `services/` | halolang.com, Halo Studio, the registry Worker | Rarely, for a language change |
| `test/` | All tests (`bunfig.toml` sets this as the test root) | Test the change |

**The best trick in the codebase: the closed catalogs.** `src/parser/builtins.ts` is the one place built-in names are declared. The validator checks names against it (an unknown one is an error with `didYouMean`), and the LSP builds completions from it. So adding a name there makes validation and completion follow without more work. Most extensions start by adding to one of those lists.

---

## 3. Set up and the daily loop

**You need**

| Tool | For | Notes |
|---|---|---|
| [Bun](https://bun.sh) | Everything | CI pins `BUN_VERSION` in `.github/workflows/ci.yml` (1.4.4 when this was written). When a test fails only in CI, check that your local version matches |
| Git | Everything | |
| Java 11+ | `bun run generate` (ANTLR) | Only when you change the grammar |
| `tree-sitter` CLI and `zig` | `bun run build:zed` | Only when you change syntax, for the Zed grammar |
| Node and `vsce` | `bun run package:vsx` | Only when you package the VS Code extension |
| `wrangler` | Site and registry deploys | In `devDependencies`; needs Cloudflare login |
| Docker | Remote/sandbox tests and the container image check | Optional locally; CI covers it |

**First time**

```bash
git clone https://github.com/cmjio/halo && cd halo
bun install
bun link                  # your checkout is now `halo` on PATH
halo --version
```

Inside the repo, `bun run index.ts <command>` is the same as `halo <command>`. You need no API key for most work: `halo test` and `--mock` answer every model call offline.

**The loop, fastest first**

| You want to | Run | Takes |
|---|---|---|
| See what the parser made of a file | `bun run index.ts parse x.halo` | instant |
| See what validation says | `bun run index.ts validate x.halo` | instant |
| Run a pipeline with no network | `bun run index.ts test x.halo --arg k=v` | seconds |
| See every stage, prompt and value | `bun run index.ts debug x.halo --mock --arg k=v` | seconds |
| Run one test file | `bun test test/operators.test.ts` | about 2s for `operators` + `validate` |
| Run a few related files | `bun test test/slug.test.ts test/providers-local.test.ts` | about 10s |
| Filter by test name | `bun test -t "a mistyped operator"` | seconds |
| What CI runs, step by step | `bun run typecheck`, `bun test`, `bun run validate` | typecheck can take a couple of minutes cold |

Before a pull request, run all three CI commands. CI also runs the compiled binary, the container image, the GitHub Action, the npm package and the site build, and runs tests on both Linux and macOS.

`bun test` uses `test/setup.ts` as a preload. It points the trust file and the OAuth credentials file at throwaway temp files, so a test never touches your real `~/.config/halo`.

---

## 4. Should I extend Halo at all?

Every addition is permanent: it gets documented, migrated, kept working, and learned by users. Choose the cheapest rung that does the job.

| Rung | What it is | Choose it when | Cost |
|---|---|---|---|
| 0. Write a pipeline | An example, a skill (`SKILL.md`), an agent preset | The need is a workflow, not a capability | Lowest |
| 1. A tool package | A REST API described as data, an MCP server, or code, installed with `halo add` | It's a third-party service. The README's rule of thumb: built-ins need no account; services are packages | Low; no core change |
| 2. A custom provider | `runtime.registerToolProvider(name, fn, info)` in the embedder's code | One application needs it (see `docs/guide/integrations/custom-tools.md`) | None to Halo |
| 3. A built-in provider | A file in `src/runtime/providers/` | It's local, needs no account, is useful to many pipelines, and every method has a clear effect | Medium: code, docs, tests |
| 4. A new name in a catalog | A System method, a directive, a policy rule | It's a small named behavior with arguments that fit the existing grammar | Medium |
| 5. An option on an existing stage | `loop(..., max: 3)`, `each(..., limit: 5)` | The stage exists and needs a knob. Options are plain named arguments, checked in the validator, so **no grammar change** | Medium |
| 6. New syntax | A new operator, declaration or stage | Nothing above can express it, and you can state why in a proposal | Highest: see Tutorial 3 |

### When to go ahead

- A bug fix, with a test that fails without it.
- Something that makes existing behavior safer or the message clearer.
- A built-in that needs no account and that two or more real pipelines want.
- A gap `halo validate` should have caught: a name that does nothing, or a silent no-op.

### When not to

- **The need is one service.** Make it a package.
- **A prompt would do.** If a better system prompt solves it, don't add a feature.
- **It weakens a guarantee.** Anything that lets an agent reach more without a policy able to limit it, hides an effect from `halo plan`, or lets a typo run as no rule. Fix the design first.
- **It needs a model to judge it.** Halo's policies are deterministic. `Tone` is "not enforced yet" for that reason; don't add another one that looks enforced and isn't.
- **It adds a dependency** for something Bun already does.
- **It's syntax for convenience.** Syntax is the most expensive thing we have. `docs` already reserve union `|`, `T?` and a trailing `?`; don't spend more of that space without a reason.
- **You can't say how an old project migrates.**

### The process

1. **Small fix** (typo, docs, example, obvious bug): open a pull request.
2. **Language or runtime change** (new syntax, operator, tool, CLI command): open an issue first and agree the design (`CONTRIBUTING.md`).
3. **A big idea**: write `proposals/<name>.md` and open a pull request. Look at `proposals/regex.md` or `proposals/oauth.md`. They share a shape: a status table (Status, Date, Builds on), **Summary**, **What exists today** (with file and line references), **Goals**, **Non-goals**, **Design**, **Compatibility and migration**, **Rollout**, **Open questions**. They say "placeholder" for names not yet decided. They live outside `docs/` because everything in `docs/` is published to halolang.com. After it ships, update the Status line (OAuth's says "Phases 1 to 5 built for 1.12.0" with an "As built" section).

---

## Tutorial 1: add a built-in tool provider

**Goal:** add `Slug`, a tool that turns text into a URL-safe slug.

```halo
tool Slugs : Slug(max: 40)

pipeline Make(title: String) -> Result:
  title |> Slugs.make(text: title)
```

This is the most common extension, and the safest. `src/runtime/providers/clock.ts` is a good one to read first: it is small and shows every convention.

**Is it right for a built-in?** Local, no account, useful widely, every method has an effect. Yes. (If it called a service, it would be a package.)

### Step 1. Write the provider

`src/runtime/providers/slug.ts`

```ts
/**
 * Slug: turn text into a URL-safe slug.
 *
 *   tool Slugs : Slug(max: 40)
 *     make(text, max?)
 */

import type { ToolProvider } from "../tools.js";
import { intArg, need, unknownMethod } from "./common.js";

const METHODS = ["make"];

export const slug: ToolProvider = async (call) => {
  switch (call.method) {
    case "make": {
      const text = need(call, "text", call.named.text ?? call.positional[0]);
      const max = intArg(call, "max", call.named.max ?? call.config("max"), 60, 1, 200);
      const made = text
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, max)
        .replace(/-+$/g, "");
      return { slug: made };
    }
    default:
      return unknownMethod(call, METHODS);
  }
};
```

What the conventions are, as in the other providers:

- A header comment showing the declaration and the methods.
- A provider is `async (call, services) => value`. The return value becomes the stage's value.
- Read arguments from `call.named` and `call.positional` (the first positional defaults to the flowing value), and settings from `call.config("name")`.
- Use the helpers in `providers/common.ts`: `need` (a required argument, with a standard error), `intArg` (a clamped integer), `explicitFirst`, `unknownMethod` (the standard "has no method" error).
- Throw `HaloError` with a `code` such as `TOOL_ARGUMENT`, `TOOL_METHOD` or `TOOL_CONFIG`. Name the tool and method in the message.
- Anything with I/O goes through `services` (for example `services.fetch`), not a global, so tests can fake it.

### Step 2. Register it, and describe it

In `src/runtime/providers/index.ts`:

1. `import { slug } from "./slug.js";`
2. Add `Slug: slug` to `LOCAL_PROVIDERS`.
3. Add a `Slug` entry to `LOCAL_PROVIDER_INFO`:

```ts
Slug: {
  description: "Turn text into a URL-safe slug.",
  methods: [
    {
      name: "make",
      description: "Lowercase text, strip accents, and join words with hyphens. Returns { slug }.",
      params: object({ text: { type: "string", description: "The text to slugify." }, max: { type: "number", description: "Longest slug (default 60)." } }, ["text"]),
      effect: "read",
    },
  ],
},
```

4. Add a line to the doc comment at the top of the file.

**Why `LOCAL_PROVIDER_INFO` matters.** The model sees these descriptions and schemas when an agent chooses its own tool calls. `halo plan` lists effects from it. The LSP offers method completions from it. Be accurate about `effect`:

| Effect | Means |
|---|---|
| `read` | Reads only |
| `write` | Changes local state (files, a local database) |
| `external` | Acts on the world (sends, posts, pays, deploys) |
| `wallet` | Types a wallet value into a page |

`test/providers-local.test.ts` asserts that `LOCAL_PROVIDER_INFO` and `LOCAL_PROVIDERS` have the same keys. Forget one and that test fails.

### Step 3. Add it to the catalog

In `src/parser/builtins.ts`, add `"Slug"` to `TOOL_PROVIDERS`. Without this, `halo validate` warns `Tool "Slugs" uses unknown provider "Slug"`.

### Step 4. Classify its effects for packages

In `src/linker/analyze.ts`, add `"Slug"` to `PURE` (it touches nothing). Pick the right set for yours: `LOCAL` (reads or writes local files or databases), or add a branch like the ones for `Bash`, `Git` or `WebSearch` that records what it spawns or reaches. A provider that is in none of them is reported as having `unknown` effects, which package pages and `halo add` show to users.

### Step 5. Test it

`test/slug.test.ts`. The pattern is a real pipeline run against a real runtime, offline:

```ts
import { test, expect, describe } from "bun:test";
import { parse } from "../src/parser/index";
import { validate } from "../src/parser/validate";
import { HaloRuntime } from "../src/runtime/runtime";

const quiet = { log() {}, warn() {} };

const SRC = `
tool Slugs : Slug(max: 12)

pipeline Make(title: String) -> Result:
  title
    |> Slugs.make(text: title)
`;

describe("Slug", () => {
  test("validates with no unknown-provider warning", () => {
    const ast = parse(SRC);
    expect(ast.errors).toEqual([]);
    expect(validate(ast).map((d) => d.message)).toEqual([]);
  });

  test("makes a slug, and the tool's max: applies", async () => {
    const rt = new HaloRuntime({ logger: quiet, threadPath: ":memory:" }).load(parse(SRC));
    const r = await rt.run("Make", { title: "Crème Brûlée: the Best Dessert Ever!" });
    expect(r.status).toBe("completed");
    expect(r.output).toEqual({ slug: "creme-brulee" });
  });

  test("an unknown method names the ones that exist", async () => {
    const rt = new HaloRuntime({ logger: quiet, threadPath: ":memory:" }).load(parse(SRC.replace("make(text", "nope(text")));
    await expect(rt.execute("Make", { title: "x" })).rejects.toThrow(/has no method "nope" \(use make\)/);
  });
});
```

```bash
bun test test/slug.test.ts test/providers-local.test.ts test/builtins-kit.test.ts
bun run index.ts tools | grep Slug      # it's listed: "Slug (built in) Turn text into a URL-safe slug."
```

For providers that touch files, a shell or the network, also copy the **adversarial** style of `test/sec-workspace-git.test.ts` or `test/redteam-*.test.ts`: paths that climb out with `..`, symlinks, huge inputs.

### Step 6. Document it

- `docs/stdlib/utility-tools.md`, or the page that fits (`local-tools.md`, `tools.md`'s table). Say what each method returns, and the effect.
- `README.md`'s "Built in" list, if it's one users will look for.
- `bun run docs:dev` to preview. It runs `site/build.ts --generate` first, which reads every provider's methods from the code, so the generated tables follow your `LOCAL_PROVIDER_INFO`.

### Step 7. Check, commit

```bash
bun run typecheck && bun test && bun run validate
```

Commit message, in the imperative and saying why: `Add a Slug tool for URL-safe slugs, so pipelines stop asking a model to do it`.

**Did it need a migration?** No: adding a name that didn't exist can't change a project that worked. (A new provider name could collide with a package of the same name; check `halo search` first.)

---

## Tutorial 2: add a System method, a directive or a policy rule

All three are "a new name with a behavior". Same recipe: add the name to the catalog, enforce it in the runtime, make the validator check its arguments, document it, test it.

### A System method (`|> System.Something(...)`)

| Step | Where |
|---|---|
| Add the name | `SYSTEM_METHODS` in `src/parser/builtins.ts`. (`SYSTEM_EVENTS` is for methods that only emit an event to `onSystemEvent`) |
| Implement it | The `switch (stage.method)` in `systemCall` in `src/runtime/runtime.ts`. Existing cases (`Sleep`, `Fail`, `Value`, `Pick`) show how to read `positional` and `named`, how to throw `HaloError`, and what to return |
| Check arguments before a run | `src/parser/validate.ts`, near where it checks `System.*` (it already errors on an unknown method). Validate what you can without running |
| Docs | `docs/spec.md`, `docs/dictionary.md`, and the reference page that lists System methods |
| Test | A pipeline in `test/` with `mockAll` where needed. Test the error path: a wrong argument gives the message you wrote |

The validator and the LSP completion for `System.` pick the name up from the catalog.

Ask first: **does this need to be a System method, or could it be a tool?** If it's a pure data operation, it likely belongs in the `Data` or `Calc` provider, where it has an effect declared and is available to agents too.

### A directive (`@something(...)`)

| Step | Where |
|---|---|
| Add the name | `DIRECTIVES` in `src/parser/builtins.ts` |
| Parse | Nothing. `directive` in the grammar takes any name and arguments. Strings keep their commas in `Directive.args` |
| Validate arguments | `src/parser/validate.ts`, where it checks `DIRECTIVES` (an unknown one is an error with `didYouMean`). Add where it's allowed (agent, pipeline, or both) and what its arguments must be |
| Behave | Read it where it takes effect: `findDirective(list, "name")` in `src/runtime/runtime.ts` is how `@timeout`, `@thread` and `@shadow` are read |
| Docs | `docs/reference/compiler-directives.md`, `docs/spec.md` |
| Test | `test/new-features.test.ts` has a "COMPILER DIRECTIVES" section to copy from |

Consider `halo plan` (does the directive change what a run can do or cost?) and `src/fence.ts` (could a rewrite by `halo evolve` use it to reach something new?).

### A policy rule (`policy P : MyRule(args)`)

This is a safety feature, so it gets the most care.

| Step | Where |
|---|---|
| Add the name | `ENFORCED_RULES` in `src/parser/builtins.ts`. A rule about tool calls goes in `TOOL_RULES`, which `ENFORCED_RULES` includes |
| Validate arguments | `checkPolicy` in `src/parser/validate.ts`: argument count and types, categories that exist, regexes that compile (it has `checkRegex`), `didYouMean` for typos |
| Enforce | `src/runtime/policies.ts` (look at how `MaxWords` is applied). For tool-call rules, `src/runtime/tool-rules.ts` |
| Check the fence | `src/fence.ts` compares policies between versions of a pipeline, so `halo compare` and `halo evolve` notice when a change weakens one. Make sure a new rule is compared sensibly |
| Docs | `docs/stdlib/policies.md`, `docs/guide/architecture/guardrails-and-safety.md` |
| Tests | Both outcomes: it blocks what it should, and lets what it should pass. Plus adversarial inputs. See `test/policies-apikey.test.ts`, `test/tool-rules.test.ts` and `test/redteam-*.test.ts` |

**Rules for a rule:**

- It must be deterministic. If it needs a model to judge, it goes in `UNENFORCED_RULES` with a validate warning, not in `ENFORCED_RULES`.
- It must fail closed: if it can't decide, it refuses or counts a violation. It never passes.
- A typo in its name must be an error, never a rule that silently does nothing. (That was the 1.9.0 bug: `maxspend(0.25)` once validated and ran with no cap.)
- Regexes run through `src/runtime/safe-regex.ts` (RE2, linear time). Never call `new RegExp` on a pattern an author or a model can write.

---

## Tutorial 3: change the syntax

This is the most expensive kind of change. Read [section 4](#4-should-i-extend-halo-at-all) again and make sure a lower rung really can't do it.

**Before you touch the grammar, check whether it's an option.** `loop(Agent, (cond), max: 3)` and `each(x in list, concurrency: 2, limit: 5)` take `callArgs`, so a new option like `loop(..., backoff: 2s)` needs no grammar change. The parser accepts any named argument; `validate.ts` is what rejects `loop(...) has no option "mx"; did you mean max?`. Add the option there, read it in the runtime, document it. Done.

What follows is for when it truly needs new syntax. The reference for how much that touches is the 1.9.0 commit: `git show --stat 059d7f0` (a 60-file change: grammar, generated parser, validator, migrations, editors, docs, examples, site).

### Step 0. Write the test first

Start in `test/parser.test.ts` or a new file: what should `parse()` return for the new form, and what errors should the old misuse give? `test/operators.test.ts` is the model: it asserts exact AST shapes and exact error messages.

### Step 1. Edit the grammar

`grammars/Halo.g4`. Things that will bite you:

- **Soft keywords.** The `name` rule lists keywords that may still be used as names (`'policy' | 'tool' | ... | 'with'`). A new keyword you add to the grammar becomes reserved, and **breaks any existing program that used that word as a method, argument or path name**. Add it to `name` so the old programs still parse. Check by running the whole test suite and `bun run validate`.
- **Lexer order matters.** Equal-length matches go to the earlier rule. `MODEL_REF` (`openai/gpt-4o`) and `IDENTIFIER` are an example; the `BAD_OP` token exists so a mistyped operator gives one clear error instead of dropping the rest of the pipeline.
- **Errors are product.** `CollectingErrorListener` in `src/parser/index.ts` shapes syntax errors. If your syntax has a likely mistake, make the message name it and say what was meant.
- **Operator characters are scarce.** Look at the lexer rules (`|>`, `|?`, `|*`, `|!`, `|<>`, `~>`) before choosing.

### Step 2. Regenerate the parser

```bash
bun run generate        # needs Java 11+; runs generate-grammar.sh
git status src/parser/generated
```

Commit the regenerated `src/parser/generated/`. Never edit those files by hand. Regeneration is reproducible: on an unchanged grammar it produces no diff, so a diff in `generated/` that you didn't expect means the grammar changed.

### Step 3. Teach the AST and the walker

1. `src/parser/types.ts`: add the AST node, and add it to the `PipelineStage` union if it's a stage.
2. `src/parser/index.ts`: in `Walker`, add a branch (for a stage, an `instanceof YourOpContext` branch in `pipelineOp`) that builds the node, including `loc` so errors point at the right line.
3. `src/parser/labels.ts`: add a `case` to `stageLabel`, which names stages in events, traces and plans.

### Step 4. Validate it

`src/parser/validate.ts`: `checkPipeline` is where stages are checked. Add errors that say what's wrong and what was meant (`didYouMean`). Decide error vs. warning by the principle in section 1: if the form can't do anything, it's an error.

### Step 5. Find every place that walks stages

This is the step people miss. `PipelineStage` is a union, and TypeScript only complains about a missing case where the code is a `switch` with an exhaustiveness check. Several places instead use inline ladders like `s.kind === "call" ? ... : s.kind === "fanout" ? ... : s.kind === "each" ? ...`, which compile fine and silently ignore your new kind. Find them all:

```bash
grep -rln '"fanout"' src site/src test
```

At v1.12.0 that finds, in `src/`: `linker/index.ts`, `runtime/runtime.ts`, `cli.ts`, `parser/validate.ts`, `parser/types.ts`, `parser/index.ts`, `parser/labels.ts`, `fence.ts`, `registry/hosted.ts`, and `plan.ts`; and `site/src/playground.ts` and `site/src/challenges.ts`. Also grep for `kind === "loop"` and `kind === "each"`, since `migrate/index.ts` and others use them. For each, decide: does my new stage contain calls (the wallet check, the fence, `plan` and hosted-package pause analysis all need to see inside), or does it just pass through?

### Step 6. Run it

`src/runtime/runtime.ts`, `executeStages`: add a `case` to the `switch (stage.kind)`. The code around the switch already does the shared work for every stage:

- emits `stage` start and end events,
- appends to the hash-chained `context.trace` (`appendTrace`),
- writes a checkpoint (`writeCheckpoint`) so `@checkpoint` and `halo rewind` work.

If your stage can pause (like `yield` and `listen`), study `Pause` and `resumePaused`. A resumed run re-enters at `nextStage`, so the stage must be safe to run again, or must record what it already did. If it makes tool calls, they get an idempotency key; keep it stable across retries.

### Step 7. `plan`, `fence`, linker, CLI

- `src/plan.ts`: what does the stage do to the worst-case cost, effects and approvals shown by `halo plan`?
- `src/fence.ts`: can the new stage reach something the old pipeline couldn't? If so, `halo compare` and `halo evolve` must see it.
- `src/linker/index.ts`: the `stage()` method qualifies names from `use` imports. A stage that names agents or pipelines must be qualified here, or imported packages break.

### Step 8. Editors, in step

CONTRIBUTING says "keep the editors in step". Concretely:

| Editor | What to do |
|---|---|
| LSP | `src/lsp/completions.ts` (keywords, templates), `src/lsp/hover.ts` (`OPERATORS` and `wordAt`) |
| Tree-sitter (Zed) | Edit `editors/tree-sitter-halo/grammar.js`; `bun run build:zed` regenerates the parser (needs the `tree-sitter` CLI and `zig`). Commit `src/grammar.json`, `src/node-types.json` and `src/parser.c`: Zed builds from them |
| VS Code | `editors/vscode/syntaxes/` (TextMate). Then `bun run build:vsx`, which bundles the language server into `editors/vscode/server.js`. That file is committed |
| Sublime | `editors/sublime/Halo.sublime-syntax` |

The docs site highlights ```` ```halo ```` blocks with the VS Code TextMate grammar, so a stale one shows up on halolang.com.

### Step 9. Docs, examples, site

- `docs/reference/operators.md`, `docs/spec.md`, `docs/dictionary.md`, `docs/guide/concepts.md`, `docs/guide/reference.md`.
- An example in `examples/learn/` (numbered, one concept each) or `examples/patterns/`. It must validate; CI runs `bun run validate`, and `test/examples.test.ts` runs every one. A new folder must be listed in `examples/catalog.ts`.
- `site/src/playground.ts` and `site/src/challenges.ts` teach syntax on the site. Update them if what they teach changed.

### Step 10. A migration, if an old program changes meaning

The rule from CONTRIBUTING: if a project that worked on the last release would behave differently, add an entry to `MIGRATIONS` in `src/migrate/index.ts`:

```ts
{
  id: "short-kebab-id",
  since: "1.13.0",                 // the Halo version that makes the change
  title: "What changed, in a line",
  detail: "What changed, and what to do about it.",
  find(project) { /* return Finding[] with file, line and message */ },
  apply: async (project, options) => { /* only if it can rewrite without guessing */ },
}
```

- `find` reports each affected place. `apply` is optional: with it, `halo migrate --write` rewrites automatically; without it, the finding is "yours to decide".
- `since` is the version that ships the change. `halo migrate` ignores migrations newer than the running Halo, so a migration tagged `1.13.0` stays invisible until `package.json` is bumped to 1.13.0.
- Add a row to the table in `docs/guide/production/upgrading.md`.
- Test it in the style of `test/migrate.test.ts`.

### Step 11. The whole check

```bash
bun run generate && git diff --stat src/parser/generated   # expected: only your grammar's effect
bun run typecheck && bun test && bun run validate
```

Then open the pull request with the checklist from `.github/pull_request_template.md`, including "Grammar changes: ran `bun run generate` and updated `editors/`".

---

## 8. Testing

**What kinds of test exist, and which one you want**

| You changed | Write | Model file |
|---|---|---|
| The parser or grammar | A test that asserts the AST (`parse(src)`) and the exact error messages | `test/operators.test.ts`, `test/parser.test.ts` |
| A validator rule | A test on `validate(parse(src))` messages, for the error and the clean case | `test/validate.test.ts` |
| A provider | A real pipeline with `HaloRuntime`, or `LOCAL_PROVIDERS[name](makeCall(...))` directly | `test/providers-local.test.ts` (has `makeCall`) |
| Runtime behavior | A pipeline run with `mockAll` for the models | `test/runtime.test.ts`, `test/semantics.test.ts` |
| A policy | Blocks what it should, passes what it should, plus hostile inputs | `test/policies-apikey.test.ts`, `test/tool-rules.test.ts` |
| Something that touches files, shell, network or secrets | An adversarial test | `test/redteam-*.test.ts`, `test/sec-*.test.ts` |
| A CLI command | Run the command, assert its output | `test/cli.test.ts` |
| Serving | Start a server in the test | `test/serve.test.ts` |
| Editor features | Call the LSP functions | `test/lsp-symbols.test.ts`, `test/lsp-tools.test.ts` |
| A breaking change | A migration test | `test/migrate.test.ts` |
| A new example | Nothing: `test/examples.test.ts` covers every file | |

**Rules we follow**

- **Offline.** Tests never need a key or a network. Models are answered by `mockAll` (see `docs/dx/testing-and-mocks.md` for the key table: `"Agent.method"`, `"Tool"`, `"*"`, `"yield"`, ...). HTTP is faked with `config.fetch`. OAuth tests use a fake authorization server.
- **A bug fix comes with a test that fails without it.** Write the test first, watch it fail, then fix.
- **Names read like sentences about behavior**: `"an option other than max is an error, with max suggested for a near miss"`.
- **Error messages are tested exactly.** They're part of the product. If you reword one, you'll update its test; that's intended.
- **Test both directions** for anything that allows or blocks.
- **`halo test` is not a test framework.** It's `halo run --mock --auto-approve`: it checks the plumbing, not answer quality. There's no `.test.halo`.
- **The suite has a few guard tests you can trip by accident**: `test/no-emoji.test.ts` (no emoji anywhere, including untracked files; use text symbols like ✓ ✗ in terminals and docs, Tabler icons in web UI) and `test/examples.test.ts` (every example folder is a section in `examples/catalog.ts`, and file names are unique).

**What to run when**

| Moment | Run |
|---|---|
| While writing | The one test file, `bun test path -t "name"` |
| Before committing | `bun test` for the area, then typecheck |
| Before a pull request | `bun run typecheck`, `bun test`, `bun run validate` |
| After a grammar change | The above, plus `bun run generate` leaves only expected diffs |
| A failure only on CI | Same Bun version as `ci.yml`; Linux vs macOS differences |



---

## 9. Conventions

**Code**

- TypeScript, ESM. In `src/`, local imports end in `.js` (`from "../tools.js"`); tests import without the suffix.
- Use Bun's built-ins (`Bun.file`, `bun:sqlite`, `Bun.serve`, `Bun.$`) as `CLAUDE.md` says. Don't add `express`, `ws`, `dotenv`, `better-sqlite3` and the like. Bun loads `.env` itself.
- Every module starts with a doc comment saying what it is and showing its use.
- Comments explain why, not what.
- Throw `HaloError` (`src/runtime/errors.ts`, `src/errors.ts`) with a `code`. Messages say what's wrong, name the thing (`Tool "X"`, `Pipeline "P"`), and say what to do or what was meant.
- Unknown names are errors with `didYouMean`, not silent. Undecidable checks fail closed.
- Secrets: never log them, never let them reach telemetry, recordings or traces. `src/runtime/secret-mask.ts` and `Env.*` rules (readable only in tool declarations) exist for this. `SECURITY.md` lists what we most want to hear about.

**Docs**

- Docs ship with the code in the same pull request. `docs/` is published; `proposals/` is not.
- No emoji. Plain text symbols only.
- State what is not enforced or not built. Don't imply it.
- Examples in docs must be real: they're highlighted by the same grammar and many are generated from the repo (`site/build.ts`).

**Git**

- Branch from `main`. One change per pull request.
- Commit messages are imperative and say what and why: `Let next and nightly builds of Halo install packages`. Release commits read `Halo 1.12.0: <what's in it>`, and the body lists the changes.
- Fill in the pull request template (what changed, how it was tested, the checklist).
- The history shows feature branches (`feat/...`) kept as git worktrees under `.worktrees/`, merged into an integration branch before `main`. `CONTRIBUTING.md` says branch from `main`. Worktrees are a good way to keep work side by side, but they aren't required.

**Generated files are committed**

| File | Regenerate with |
|---|---|
| `src/parser/generated/*` | `bun run generate` |
| `editors/tree-sitter-halo/src/{grammar.json,node-types.json,parser.c}` | `bun run build:zed` |
| `editors/vscode/server.js` | `bun run build:vsx` |

`editors/tree-sitter-halo/halo.wasm` and `*.vsix` are build artifacts and are git-ignored.

**Compatibility**

Anything that changes what an existing project does needs a migration and a row in `upgrading.md`. A project records the Halo it was written for in `halo.json` (`"halo": "^1.4.0"`), and `halo migrate` checks it.

---

## 10. Build

| Goal | Command |
|---|---|
| Run from source | `bun run index.ts <command>`, or `halo <command>` after `bun link` |
| Bundle (bun target) | `bun run build` (outputs to `dist/`) |
| Standalone binary, current platform | `bun build index.ts --compile --minify --outfile ./halo-local` (this is what CI's binary job does) |
| Binaries for every platform | `bun scripts/release.ts --no-upload` (into `dist/release/<version>`) |
| npm packages | `bun scripts/npm.ts` (CI uses `--from dist/release/ci --only linux-x64`) |
| Docs, with live reload | `bun run docs:dev` |
| Docs build | `bun run docs:build` |
| The site (halolang.com) | `bun run site:build` (runs the tests first; `bun site/build.ts --no-tests` skips them), `bun run site:dev` |
| Studio | `bun run studio` (same as `halo serve`) |
| Zed extension | `bun run build:zed` |
| VS Code extension | `bun run package:vsx` |
| Registry Worker | `bun run registry:dev` (local D1 + wrangler) |

After you build a binary, run it the way CI does: from an empty directory with no `bun` on `PATH`, `halo --version`, `halo init demo`, then `halo test main.halo` inside `demo`. That catches things that only work from a checkout.

---

## 11. Release

The full runbook is [`.github/RELEASING.md`](.github/RELEASING.md). The short form:

**Channels.** The version string picks the channel (`src/channel.ts`):

| Channel | Version | How it ships |
|---|---|---|
| `latest` | `1.13.0` | push a tag `v1.13.0` |
| `next` | `1.13.0-next.1`, `1.13.0-rc.1` | push a prerelease tag |
| `nightly` | `1.12.1-nightly.20261113.g9172379` | automatic, every night from `main`; never tagged |

**Before you cut one**

1. `main` is green on CI (typecheck, tests on Linux and macOS, examples, binary, container, action, npm, site).
2. Every behavior change since the last release has its migration (`since` = this version) and its row in `docs/guide/production/upgrading.md`. Run `halo migrate` against `examples/` and a real project.
3. Docs match the code. README's command list and counts (examples, providers) are right.
4. For a risky release, ship a prerelease first (`1.13.0-next.1`) and try `HALO_VERSION=next` on a real machine.

**Cut it**

```bash
# 1. bump "version" in package.json, with the release commit message "Halo 1.13.0: <summary>"
git add -A && git commit -m "Halo 1.13.0: <summary>" && git push
# 2. tag exactly that version and push the tag
git tag v1.13.0 && git push origin v1.13.0
```

The tag must match `package.json`; the workflow checks. CI then builds every platform, tests the installers on macOS and Windows, runs the Linux builds in Debian/Alpine/arm64 containers, publishes the GitHub release with `SHA256SUMS`, uploads to halolang.com/dl, redeploys the site, builds and pushes the container image (`ghcr.io/cmjio/halo`), publishes the npm packages (`@halolang/halo` and `@halolang/halo-<platform>`, with provenance), and for a stable release updates the Homebrew tap.

**After**

- `curl -fsSL https://halolang.com/install.sh | sh` then `halo --version`, and `halo upgrade` from the previous version.
- `npx @halolang/halo --version`, `docker run ghcr.io/cmjio/halo --version`, `brew upgrade halolang`.
- If only the npm job failed, fix the setup and `gh run rerun <id> --failed`. Already-published versions are skipped.

**Rollback.** There isn't one: a version's files are cached forever once published. **A fix is a new version.** That's why prereleases exist, and why you read the diff once more before tagging.

**Secrets and setup you'll need** (one-time, described in RELEASING.md): `CLOUDFLARE_API_TOKEN` (secret) and `CLOUDFLARE_ACCOUNT_ID` (variable), npm trusted publishing set up per package, and `HOMEBREW_TAP_TOKEN`.

**Security fixes** go to `latest`. Handle reports from GitHub's private vulnerability reporting (`SECURITY.md`), agree a disclosure date, credit the reporter, and release as a patch.

---

## 12. Gotchas

| Symptom | Cause and fix |
|---|---|
| `Tool "X" uses unknown provider "Slug"` | Forgot `TOOL_PROVIDERS` in `src/parser/builtins.ts` |
| A providers test says keys differ | `LOCAL_PROVIDERS` and `LOCAL_PROVIDER_INFO` must have the same keys |
| Your new syntax parses to nothing, or the old one breaks | Forgot `bun run generate`, or the generated files weren't committed |
| Programs that worked now fail to parse after a grammar change | A new keyword needs adding to the `name` rule |
| New stage works in `run` but `plan`, `compare` or a wallet check ignore it | Inline `s.kind === ...` ladders don't fail typecheck. Grep for `"fanout"` (Tutorial 3, step 5) |
| After `bun run generate`, `tsc` complains about implicit `any` in `src/parser/index.ts` | I saw this once, right after regenerating in a scratch worktree; a rerun of `tsc` was clean. Re-run before debugging |
| `bun test` fails with an emoji error on a file you didn't touch | `no-emoji` also scans untracked files (`git ls-files -co`). Find it in the output |
| A test passes locally and fails in CI | Different Bun version (see `ci.yml`), or macOS vs Linux, or a test that used the real network or your real `~/.config/halo`. Tests must not |
| `halo migrate` doesn't show your new migration | Its `since` is newer than `package.json`'s version. Bump the version, or lower `since` |
| Editors still show old syntax | `editors/` is a separate step: tree-sitter, TextMate, `server.js`, Sublime |
| `halo plan` says a provider's effect is `unknown` | It isn't in `PURE`, `LOCAL` or a branch in `src/linker/analyze.ts` |
| The Zed grammar doesn't build | Needs the `tree-sitter` CLI and `zig` (see `editors/zed/build.sh`) |
| Runtime state appears in the repo (`.halo/`) | It's per-project run state (runs, recordings, telemetry). It's not source |

---

## 13. Definition of done, by kind of change

Paste the row into your pull request description.

| Change | Done when |
|---|---|
| **Bug fix** | A test that failed before passes now; `typecheck`, `test`, `validate` green; docs corrected if they were wrong |
| **Built-in provider** | Provider file; registered in `LOCAL_PROVIDERS` and `LOCAL_PROVIDER_INFO` (effects right); in `TOOL_PROVIDERS`; classified in `linker/analyze.ts`; tests (including adversarial, if it touches files, a shell or the network); docs (`stdlib`, README if notable); `halo tools` lists it |
| **System method** | In `SYSTEM_METHODS`; implemented in `systemCall`; arguments validated; docs (`spec.md`, dictionary); tests for success and for the error |
| **Directive** | In `DIRECTIVES`; validated (where allowed, argument shape); read in the runtime; `plan` and `fence` considered; `compiler-directives.md`; tests |
| **Policy rule** | In `ENFORCED_RULES` or `TOOL_RULES`; validated, with `didYouMean`; enforced in `policies.ts` or `tool-rules.ts`; deterministic and fails closed; `fence.ts` considered; `policies.md`; tests that include hostile input |
| **Option on a stage** | Checked in `validate.ts` with `didYouMean`; read in the runtime; `operators.md`; test |
| **New syntax** | Test first; grammar edited; `bun run generate` and result committed; AST, walker, label; validator; **every stage-walker found by grep**; runtime; `plan`/`fence`/linker; LSP; tree-sitter, TextMate, `server.js` and Sublime updated; docs, an example, site teaching; migration if old programs change; the proposal's Status updated |
| **Breaking change** | `MIGRATIONS` entry with `find` (and `apply` if safe); row in `upgrading.md`; test in `migrate.test.ts` |
| **CLI command** | Added in `src/cli.ts`; `docs/reference/cli.md` and the README's command list; a test in `cli.test.ts` |
| **Release** | CI green on `main`; migrations and `upgrading.md` current; version bumped; tag matches; after publishing, install and `halo --version` checked on each channel |

---

## 14. A first week

| Day | Do |
|---|---|
| 1 | Read `README.md`, run through `examples/learn/` (19 files, one concept each) with `halo test`. Read `docs/spec.md` and `docs/dictionary.md` |
| 2 | Read `src/parser/types.ts` and `src/parser/builtins.ts`. Run `halo parse` on three examples and read the JSON |
| 3 | Read `Walker` in `src/parser/index.ts` and `checkPipeline` in `src/parser/validate.ts`. Make a deliberate mistake in a `.halo` file and follow the error back to the line that produced it |
| 4 | Read `executeStages` and `systemCall` in `src/runtime/runtime.ts`, and `clock.ts` plus `providers/index.ts`. Step through a `halo debug --mock` run |
| 5 | Do Tutorial 1 for real, with a provider nobody asked for, on a branch. Delete it afterwards. Read `proposals/regex.md` and `.github/RELEASING.md` |

When stuck, the order to look: the test for the nearest feature (it shows intended behavior), `git log -p -- <file>` (the commit message says why), the `proposals/` page for that area, then `docs/`.

---

## What this guide doesn't cover

Things I could not or did not do, so you know where to double-check:

- **The mission and vision are inferred**, as said in section 1. There's no statement of them in the repo.
- **I did not run the full suite.** I ran `test/operators.test.ts`, `test/validate.test.ts`, the example's own test, `test/providers-local.test.ts` and `test/builtins-kit.test.ts` (all passed), and `bunx tsc --noEmit` for the root project (clean on a rerun; see Gotchas). I did not run the studio and tooling typecheck projects, `bun run validate`, or CI.
- **I did not build the editors** (tree-sitter/Zed needs `tree-sitter` and `zig`; VS Code needs `vsce`) and did not run a release. Those steps are from reading `package.json`, `editors/zed/build.sh`, `RELEASING.md` and the workflows.
- **The Tutorial 2 steps** (System method, directive, policy rule) come from reading the code paths; I did not build one. The catalog and enforcement locations are real, but expect small details (for example exactly where in `validate.ts` a new argument check belongs) to need a look.
- **Out of scope here:** model adapters and routing (`src/runtime/adapter.ts`, `router.ts`), `halo serve` internals, the registry Worker (`services/registry`), Studio, and the wallet. Each has a proposal in `proposals/` that is the best starting point.
- **Known drift to fix:** `.github/RELEASING.md` still uses `0.2.0` in its examples and the README pins the Action at `cmjio/halo@v0.5.0`, while the current version is 1.12.0.
