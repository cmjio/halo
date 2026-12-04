# Halo

A **declarative language for AI workflows**. A `.halo` file declares agents, tools, policies, and schemas, then wires them into pipelines with pipe operators, with gates, branches, loops, parallel calls, and human approval built in. Agents can also choose their own tool calls, fenced in by tool policies.

```halo
policy Safe   : Block(PromptInjection) & Redact(APIKey)
policy Budget : MaxSpend(0.25)

agent Writer [anthropic/claude-haiku-4-5, temp: 0.4]
  system "You write short, friendly explanations."
  requires Safe, Budget

pipeline Explain(topic: String) -> Result:
  topic
    |> Writer.explain("Explain {{topic}} in three sentences.") as explanation
    |! yield(msg: "Publish this?", [context.data.explanation]) as review
    |? (context.data.review.approved == true)
    |> System.Print()
```

## Quick Start

```bash
curl -fsSL https://halolang.com/install.sh | sh     # macOS, Linux
# or: brew install cmjio/halo/halolang
# Windows (PowerShell): irm https://halolang.com/install.ps1 | iex

halo init my-project && cd my-project
halo test main.halo --arg topic="tide pools"   # offline: every call mocked
cp .env.example .env                           # add your API key
halo run main.halo --arg topic="tide pools"    # for real
```

The installer puts a standalone `halo` binary (Bun is built in) in `~/.halo/bin` and checks it against the release's checksums; `halo upgrade` updates it (with Homebrew, `brew upgrade halolang`). After an upgrade, `halo migrate` in a project shows what the new version changes for it, and `halo migrate --write` applies what it can. For prereleases or nightly builds of `main`, install with `HALO_VERSION=next` or `HALO_VERSION=nightly` (or `@halolang/halo@next`, `ghcr.io/cmjio/halo:nightly`).

From 0.5.0 it also fits whatever you already run:

```bash
npx @halolang/halo init my-project                        # npm, pnpm, Yarn, Bun
docker run -p 8080:8080 -v "$PWD:/app" -e HALO_SERVE_TOKEN -e ANTHROPIC_API_KEY ghcr.io/cmjio/halo   # serve this folder
```

```yaml
- uses: cmjio/halo@v0.5.0          # GitHub Actions: halo on PATH for later steps
  with: { command: validate --strict pipelines/ }
```

`halo serve` reads `PORT` (and listens on every interface, with a token) on Render, Railway, Heroku, Cloud Run and Fly. See [Use what you already have](docs/guide/production/deploying.md#use-what-you-already-have). To work on Halo itself: `git clone https://github.com/cmjio/halo && cd halo && bun install && bun link`. Docs and playground: [halolang.com](https://halolang.com).

Inside this repo, `bun run index.ts ...` works the same as `halo ...`.

### Try the flagship

[`examples/engineering/github-triage.halo`](examples/engineering/github-triage.halo) triages a public repo's open issues for real:
- fetches issues from GitHub's public API (no token needed)
- trims each payload with `System.Pick`
- classifies the issues and searches past reports in parallel
- stops if the model is unsure
- writes a report and asks you before saving it, so the next run flags repeats

Answer `label` instead of `approve` and it also adds each issue's suggested labels with `|* each` (set `GITHUB_TOKEN`). It needs only an Anthropic key; a run costs about $0.02.

```bash
ANTHROPIC_API_KEY=... halo debug examples/engineering/github-triage.halo --arg repo=oven-sh/bun --arg limit=8
```

### Start from a blueprint

A blueprint is a complete app you can deploy: pipelines, `halo.json`, sample data, offline tests, a `Dockerfile` and `fly.toml`. [`support-inbox`](blueprints/support-inbox) answers customer email: a webhook receives each email, Halo drafts a reply from your help articles, and a person approves or edits it before Resend sends it. [`fix-issue`](blueprints/fix-issue) fixes GitHub issues: a coding agent works on a copy of your repository in a sandbox and runs the tests there, and the change becomes a pull request only after a person approves the diff.

```bash
halo init my-inbox --template support-inbox && cd my-inbox
halo test pipelines/support.halo -p HandleEmail --body samples/email.json --mocks samples/mocks.json
```

```bash
halo init my-fixer --template fix-issue && cd my-fixer
halo test pipelines/fix.halo -p FixIssue --arg number=42 --mocks samples/mocks.json
```

## The language

| Declaration | Example |
|---|---|
| `agent` | `agent Analyst [openai/gpt-4o, temp: 0.1]` with optional `system "..."`, `equips Tool, Store`, `requires Policy` |
| `tool` / `store` | `tool GitHub : REST("api.github.com")`, `store KB : VectorStore(namespace: "faq")` |
| `policy` | `policy Safe : Block(PromptInjection) & Redact(Email) & MaxSpend(1.00)` |
| `schema` | `schema Profile { name: String, age: Number, tags: Array<String> }` |
| `pipeline` | `pipeline Name(arg: Type) -> Type:` followed by stages |

| Operator | Meaning |
|---|---|
| `\|> Call(...) as name` | Run a call on the current value; `as` also stores it at `context.data.name` |
| `\|? (cond)` | Gate: stop the run (status `halted`) unless the condition holds. `&&`, `\|\|`, `!`, `==`, `>=`, `null`, ... |
| `\|? { (cond) => A(), else => B() }` | Branch: run the first matching arm |
| `\|* { A(), B() }` | Fan out: run calls in parallel; the result is the list |
| `\|* each(item in list, concurrency: 2, limit: 5) => Call()` | One call per item (the first 5), in parallel |
| `\|<> loop(Agent, (cond), max: 3)` | While the condition holds, go back to the agent's stage (e.g. until tests pass) |
| `\|! yield(msg: "...")` | Ask a human |
| `~> listen(Slack.Reaction)` | Wait for an external event |
| `\|> Call() within Scope` | Run a call inside a [scope](docs/guide/architecture/scopes.md): limits (files, hosts, secrets, tools, budget, isolation) that can only narrow what the code allows |

Directives: `@retry(3, 2s)`, `@timeout(5m)`, `@checkpoint` (snapshot every step, for `halo history` and `halo rewind`), `@thread(user_id)` (keep state between runs, per user), `@shadow(Primary)` (runs this agent alongside `Primary` and records its output), `@correct(2)` (when a policy rejects an answer, tells the agent why and asks again), `@expect("output.labels.length <= 3")` (hard checks on the output, for `halo test`, `halo compare` and `halo evolve`).

### Built in: tools, agents, and skills

- **Tools** that need no account: `Workspace`, `KV`, `SQLite`, `Code`, `Documents`, `Clock` (dates and timezones), `Calc` (exact arithmetic), `Data` (filter, group, aggregate, join, diff, CSV), and `Git` (read a repo; commit with `write: true`). Plus `WebSearch` (Brave, Tavily, Serper or Exa), `Remote` (a server over SSH, or a sandbox that lasts one run: E2B, Daytona, or a local Docker container that forks, rewinds, and reaches only the hosts you allow), `Browser`, `Chrome`, `REST`, `MCP` and service clients. `halo tools` lists them all.
- **Files**: `pipeline Assess(photo: Image) -> Result: photo |> Inspector.assess()` sends the model the picture itself. `Image`, `Document` (PDF, Word, PowerPoint, Excel, email, CSV, text), `Audio` and `Video` (or a YouTube link) are types. A model gets a file as itself when it can take it, and otherwise as what it can read: a document's text, a recording's transcript, a video's transcript and frames. Files come from paths, URLs, uploads, email attachments, text messages (Twilio) and tools, and go to tools as uploads too. See [Files](docs/guide/files.md).
- **Agent presets**: `agent R [anthropic/claude-sonnet-4-5, preset: CodeReviewer]` gives an agent a ready-made prompt, settings and skills. Thirteen ship: `Summarizer`, `Classifier`, `Extractor`, `Judge`, `Researcher`, `Writer`, `Editor`, `Planner`, `Coder`, `CodeReviewer`, `Translator`, `Triager`, `Evolver` (`halo agents`). The JSON ones say their fields, so gates can read `context.data.verdict.pass`. `sandbox: "e2b"` (or `"docker"`, a container on this machine) gives an agent its own sandbox for the run, to run what it writes.
- **Skills**: instructions for one kind of task, in the Agent Skills `SKILL.md` format. `skills: "release-notes"` loads one into an agent's prompt; `tool Kit : Skills("./skills")` lets an agent pick and load its own. Seven ship (`code-review`, `write-tests`, `web-research`, `data-extraction`, `release-notes`, `incident-postmortem`, `bug-triage`); yours in `./skills` come first (`halo skills`).

See [`examples/patterns/builtin-kit.halo`](examples/patterns/builtin-kit.halo), [Agent Presets](docs/stdlib/agent-presets.md), [Skills](docs/stdlib/skills.md), [Utility Tools](docs/stdlib/utility-tools.md) and [Remote Computers](docs/stdlib/remote.md).

### How a pipeline runs

- The flowing value is `context.current`. Each call's result is also stored at `context.data.<Callee>.<method>`, at `context.data.<method>`, and at any `as` binding. Pipeline arguments are bare names (`lang`) and `context.input.lang`.
- Paths reach into lists: `issues.0.title` is the first title, `issues.length` the count, and `issues.title` every title. `System.Value(x)` makes `x` the flowing value.
- `{{name}}` and `{{context.data.x.y}}` in strings are filled in at runtime. `Env.*` is only readable in tool declarations, so secrets can't leak into prompts.
- `Agent.task(tools: [Files, Shell])` lets the agent choose its own calls (native tool calling) until it answers, up to `max_steps` (10). Each call is checked first against its policies' tool rules; results pass through its input policies; errors go back to the model. See [Agents with Tools](docs/guide/agents-with-tools.md).
- An agent's prompt is built from the method name (as the task), its string arguments, the input, any `tool:` result, its named arguments, and context from what it `equips`: the closest entries of an equipped `VectorStore` and the recent conversation in an equipped `File` store. JSON answers are parsed, so gates can read `context.data.review.approved`.
- A pipeline whose return type is a declared `schema` must produce matching output, or the run fails with a `SchemaValidationError`.
- `|! yield` and `~> listen` ask your handler. With no handler, the run **pauses** (status `paused`) and `runtime.signal(runId, ...)` or `halo resume` continues it later.
- `context.meta` records cost, tokens, every call, policy violations, and shadow results. `context.trace` is a SHA-256 hash chain over every stage and what its tool calls did.
- In a `@thread(user_id)` pipeline, `context.thread` is state kept between runs for that user. `Thread.set`, `Thread.append` and `Thread.clear` change it, and the changes are saved when the run ends. See [Thread State](docs/guide/thread-state.md).

## CLI

```bash
halo run <file.halo> [--pipeline Name] [--arg k=v ...] [--args '<json>'] [--json]
halo debug <file.halo> ...            # same, with every stage, prompt, and model call
halo test <file.halo> ...             # offline: --mock --auto-approve (--mocks answers.json, --body webhook.json)
halo resume <file.halo> <runId> --payload approve   # continue a paused run
halo validate <file.halo|dir ...> [--strict]
halo parse <file.halo>                # the AST as JSON
halo init [name] [--template support-inbox|fix-issue]   # a new project, or a deployable blueprint
halo serve [files|dirs] [--port 8080] # run pipelines as a service (below)
halo plan <file.halo>                 # what a run could do: model calls, worst-case cost, tool effects, approvals
halo replay <file.halo> <runId>       # rerun a recorded run with the answers it got (--live-models, --live-changed, --live-tools)
halo compare <file.halo> --from main  # can the changed file do anything main's couldn't? is it better on recorded runs? (or two files)
halo evolve <file.halo> --criteria c.md   # a model proposes rewrites; those inside the fence are judged on recorded runs, the best on held-out ones
halo evolve apply <dir> [variant]     # write the winner over the file (evolve itself changes nothing); --pr opens a pull request instead
halo history <runId> [--step N]       # every step of a @checkpoint run, or its state after step N
halo rewind <file.halo> <runId> --step N   # continue a @checkpoint run from a step, as a new run
halo threads | thread <name> <key>    # list threads, show one (--reset --yes deletes its state)
halo mcp [files|dirs]                 # serve pipelines as MCP tools over stdio
halo remote lock | diff | show | list | add   # other Halo instances: pin what they offer, find drift, browse a catalog
halo a2a show | lock | diff           # A2A agents: read and pin their agent cards, find drift
halo agents | skills [name]           # the built-in agent presets; skills (yours and built-in)
halo search | add | remove | install | tools | pack | publish   # tool packages
```

`validate` catches undefined agents, tools, and policies; tools an agent uses without `equips`; unknown `System.*` methods; `context.data.x` values nothing writes; bad schema types and loop targets; and policy rules the runtime can't enforce.

In a terminal, the CLI asks you at `|! yield` and `~> listen`. Elsewhere (CI, a server), the run pauses and prints the `halo resume` command; paused runs are kept in `.halo/runs`. Every CLI run is recorded to `.halo/telemetry.db` for Halo Studio unless you pass `--no-telemetry`, and to `.halo/recordings` for `halo replay` (unredacted; the newest 50 are kept, or `recordings.keep` in `halo.json`) unless you pass `--no-record`. See [Plan and Replay](docs/guide/plan-and-replay.md).

### Pipelines that improve themselves

`halo evolve` points a model at your pipeline and its real traffic. It proposes rewrites (sharper prompts, cheaper models, an extra check), throws away any that would reach something new (a tool, an effect, a provider, a weaker policy, a missing approval, a higher spend cap), replays the rest against recorded runs without touching the world, has a judge compare each with the original, and checks the best on runs the proposer never saw. You get one diff and a report. On the flagship triage example, run on 14 real repositories, it spent $1.20 and found a 9-line severity-calibration prompt for the Editor that beat the original on held-out runs, 3 to 2, at the same cost. It also threw away a rewrite that named a model that doesn't exist, and one that added a tool call it couldn't replay ([the run](docs/guide/plan-and-replay.md#halo-evolve)). It changes nothing until you run `halo evolve apply`, or `--pr` opens a pull request with the winner. Studio has an Evolve tab for the same loop, and `halo serve` can record production runs (`"recordings": { "serve": true }`) for it to learn from. See [`halo evolve`](docs/guide/plan-and-replay.md#halo-evolve).

## Serving pipelines

`halo serve` turns a folder of pipelines into a service, in one Bun process:

- **Triggers**: an HTTP API (`POST /api/pipelines/<name>/runs`), webhooks (`POST /hooks/<path>`, with a shared secret or GitHub signatures), cron schedules (in any time zone, safe across restarts and clock changes, with catch-up after downtime), and watches (a URL, file, or command's output changed)
- **Approvals**: when a run pauses at `|! yield` or for a tool call, it gets a signed approve/reject link, logged and optionally posted to Slack, with Approve/Reject buttons when you give it your Slack app's signing secret. Paused runs survive restarts
- **MCP** at `/mcp`: every pipeline as a tool for Claude, Cursor, and other MCP clients, behind the API token
- **A2A** (opt in with `"a2a": { "enabled": true }`): an agent card and `/a2a`, so ADK, LangGraph and other A2A clients can send a pipeline a task (see [A2A](docs/guide/integrations/a2a.md))
- **Other Halo instances**: `GET /.well-known/halo.json` says what each pipeline takes, can do and may cost; peers with tokens of their own call only what `discovery.expose` lists (see [Halo to Halo](docs/guide/integrations/halo-to-halo.md))
- **Halo Studio** at `/`: start runs, watch them, and approve paused ones

```json
// halo.json (optional)
{
  "timezone": "America/New_York",
  "schedules": [{ "pipeline": "TriageIssues", "cron": "0 9 * * 1-5", "args": { "repo": "acme/api", "limit": 10 } }],
  "webhooks": [{ "path": "github", "pipeline": "TriageIssues", "secret": "Env.GITHUB_WEBHOOK_SECRET" }],
  "notify": { "slack": "Env.SLACK_WEBHOOK_URL" },
  "publicUrl": "https://halo.example.com"
}
```

It listens on localhost unless you set `HALO_SERVE_TOKEN`. See [Serving pipelines](docs/guide/production/serving.md).

## Library

```ts
import { compile, HaloRuntime, FileRunStore } from "halo";

const { ast, diagnostics, ok } = compile(await Bun.file("flow.halo").text());
const rt = new HaloRuntime({
  runStore: new FileRunStore(".halo/runs"),           // paused runs survive restarts
  onEvent: (e) => console.debug(e),                   // stages, model calls, tools, ...
}).load(ast);

const run = await rt.run("Explain", { topic: "tides" });
if (run.status === "paused") {
  // later, e.g. from a Slack button handler:
  await rt.signal(run.runId, "yield", { approved: true });
}

for await (const event of rt.stream("Explain", { topic: "tides" })) { /* live events */ }
```

Register an `onInterrupt` / `onListen` handler to answer humans and events in-process instead of pausing. Extension points: `registerAdapter()` (any OpenAI-compatible API via `OpenAICompatibleAdapter`), `registerToolProvider()`, `registerSystem()`, and `mockAll()` for tests. Errors are `HaloError`s with a `code` (`PolicyViolation`, `SchemaValidationError`, `TimeoutError`, `LoopLimitError`, ...).

## Model providers

| Provider | Model prefix | API key |
|---|---|---|
| OpenAI | `openai/*`, `oai/*`, `gpt-*`, `o1*` | `OPENAI_API_KEY` |
| Anthropic | `anthropic/*`, `claude/*`, `claude-*` | `ANTHROPIC_API_KEY` |
| Google Gemini | `google/*`, `gemini/*`, `gemini-*` | `GEMINI_API_KEY` or `GOOGLE_API_KEY` |
| OpenRouter | `openrouter/*`, `or/*` | `OPENROUTER_API_KEY` |
| Together AI | `together/*`, `tog/*` | `TOGETHER_API_KEY` |
| Replicate | `replicate/*`, `rep/*` | `REPLICATE_API_TOKEN` |
| Ollama (local) | `ollama/*`, `local/*` | none (`OLLAMA_HOST` to change the host) |

`HALO_API_KEY` (or `--api-key`) is used for any provider without its own key.

## Tools

| Provider | What it does |
|---|---|
| `REST(url)` / `GET` | `Tool.method(...)` sends a GET to `url/method` (or `path:`; `Tool.get()` calls `url` itself), named args as query params |
| `POST(url)` | Named args as a JSON body. Only what you pass is sent |
| `VectorStore(namespace: "x")` | Local vector store in `.halo/vectors.sqlite`: `log`, `search` (filter with `tags:` and `exclude_tags:`, `order: "recent"` for newest first), `delete`, `count`. Lexical (hashed) embeddings, no network |
| `Index(chunk: "headings", size: 800)` | Documents cut into passages with source positions, kept with BM25 and vectors in `.halo/index.sqlite`: `ingest`, `search` (`mode: "hybrid"`, `"dense"` or `"lexical"`), `expand`, `forget`. With `Documents.chunk`, `Rerank(...)` and `System.Fuse`/`Pack`/`Rescore` (see [Retrieval](docs/stdlib/retrieval.md)) |
| `File(path, keep: 10)` | Text entries in a JSON file: `read`, `append`, `clear`. Equipped by an agent, it's that agent's chat history |
| `PostgreSQL(url)` / `SQL` | `query(sql: "...", params: [...])` via `Bun.SQL`; read-only unless `readOnly: false` |
| `Bash()` | `run(command: "...")` → `{stdout, stderr, exitCode}`. Values inserted with `{{...}}` are shell-quoted |
| `Browser()` | `fetch(url)` → the page's title and readable text |
| `Slack(token)` | `post(channel:, text:, buttons:)` via `chat.postMessage` |
| `Email(token, from:)` | `send(to:, subject:, body:)` via Resend |
| `GitHub(token)` | `create_issue`, `comment`, `add_labels`, `create_pr`, `get_issue`, `list_issues` (`repo: "owner/name"`) |
| `Linear(token)` | `create_issue(team:, title:, description:)` |
| `Figma(token)` | `get_file(file:)`, `get_node(file:, node:)` |
| `Chrome(allow: [...])` | A headless Chrome tab: `open`, `click`, `fill`, `press`, `text`, `screenshot`, ... limited to the hosts you allow |
| `Workspace(dir, write: true)` | `read`, `write`, `edit`, `list`, `glob`, `search`, `delete` inside one folder (read-only by default) |
| `KV(path)` | `get`, `set` (with `ttl:`), `delete`, `list`, `incr` in a local SQLite file |
| `SQLite(path, write: true)` | `query`, `get`, `tables` (reads) and `execute` (writes) on a SQLite file in the project, with parameterised SQL only (read-only by default) |
| `Code("python")` | `run(code:, input:)` in its own process, without your environment (not a sandbox) |
| `Documents()` | `extract(path)`: text from Markdown, HTML, CSV, JSON, Word, and PDF |
| `MCP(command)` / `MCP(url: ...)` | Every tool of an MCP server, over stdio or Streamable HTTP |
| `Halo(remote: "name")` / `Halo(url: ...)` | The pipelines of another Halo instance, typed and checked from a pin in `halo.lock`; `halo plan` shows what they can do and cost |
| `A2A(url: ..., effects: "read")` | An agent that speaks A2A 1.0, with the effect you declare for it and its card pinned in `halo.lock` |

Tokens can be `Env.NAME` or the string `"Env.NAME"`. An agent calls an equipped tool first with `Agent.task(tool: T, ...)`, or chooses its own calls with `tools: [T]`. `VectorStore(embeddings: "openai/text-embedding-3-small")` searches by meaning, and `url:` keeps it in Postgres with pgvector.

**Tool packages** add providers from a registry: `halo add stripe` (also `jira`, `notion`, `sentry`, `github-mcp`, `world-time`, and the clouds: `aws`, `gcp`, `azure`, `cloudflare`). A package is a REST API described as data, an MCP server, or code; anything that runs code needs `--trust` (`aws` and `azure` do, `gcp` and `cloudflare` don't), and `halo.lock` pins each one's checksum. Every cloud method says whether it reads or changes things, so `AllowEffects(read)` gives an agent a look and `ApproveEffects(external)` puts a person before any change. See [Tool Packages](docs/guide/tool-packages.md).

## Policies

Checked on every prompt (input) and answer (output) of agents that `requires` them:

- `Block(...)`: Profanity, DestructiveOps, PromptInjection, PII, SSN, CreditCard (Luhn-checked), Email, Phone, APIKey, IPAddress, Markdown
- `Redact(...)`: PII, SSN, CreditCard, Email, Phone, APIKey, IPAddress
- `MaxWords(n)`, `MaxChars(n)`, `MaxTokens(n)`, `MaxSpend(usd)` (per run)
- `Require(JSON | XML | Citation)` (`Enforce(JSON)` also works), `MatchRegex("...")`
- `Validate("amount", "<=", "context.data.coverage.max_payout")`: compare an output field with a context value
- `LogViolation()`
- Tool rules, for tool calls an agent chooses: `AllowTools("Files.*")`, `DenyTools("Files.delete")`, `AllowEffects(read)`, `ApproveTools(...)` / `ApproveEffects(write, external)` (a person approves first), `DenyArgs("Shell.run", "command", "^(?!bun test)")`
- Scopes, for one call: `|* each(t in plan) => Task(task: t.task) within t.scope` gives each task a fresh sandbox narrowed to its own files, hosts and secrets, and a budget of its own. A scope that asks for more than the code allows is refused ([Scopes](docs/guide/architecture/scopes.md))

`Tone`, `Anonymize` and `MaxDensity` need a model to judge them and are **not enforced yet**; `validate` warns wherever they're used. Anything else a policy can't check (an unknown rule like `maxspend`, a category it can't detect, `Require(Approver)`) is an error, with the name you probably meant, so a misspelled rule never runs as no rule at all.

## Tooling

- **Editors**: VS Code (`editors/vscode`, with a language server for errors, hover, and completion), Zed (`editors/zed`, tree-sitter), Sublime Text (`editors/sublime`).
- **Halo Studio** (`studio/`): browse runs, start them, and approve paused ones. It's served by `halo serve` at `/` (`bun run studio` does the same).
- **Docs site**: `bun run docs:dev`.

## Examples

`examples/` holds 172 examples. [`learn/`](examples/learn/) is the place to start: 19 files, one concept each, numbered so they read in order. [`patterns/`](examples/patterns/) shows features in context, and every other folder is a domain: [`engineering/`](examples/engineering/), [`product/`](examples/product/), [`security/`](examples/security/), [`data-research/`](examples/data-research/), [`support/`](examples/support/), [`sales-marketing/`](examples/sales-marketing/), [`finance/`](examples/finance/), [`legal-hr/`](examples/legal-hr/), [`healthcare/`](examples/healthcare/), [`operations/`](examples/operations/), and [`personal/`](examples/personal/). Most are agent designs from real work: a system prompt, its tools, and what the agent may do freely, must confirm, or must never do, with the rules that have to hold enforced by policies, gates and approvals rather than by the prompt. [`examples/README.md`](examples/README.md) maps them all. Highlights:

| Example | What it shows |
|---|---|
| [`legal-hr/applicant-screening`](examples/legal-hr/applicant-screening.halo) | Contact details redacted before scoring, `\|* each`, a recruiter approves the shortlist |
| [`personal/essay-feedback`](examples/personal/essay-feedback.halo) | Draft feedback per essay, `@correct` fixes drafts that break policy, the teacher approves before release |
| [`personal/shopping-restock`](examples/personal/shopping-restock.halo) | The budget enforced in code with `Validate`, approval before ordering |
| [`engineering/team-report`](examples/engineering/team-report.halo) | GitHub issues trimmed with `System.Pick`, reviewed, then posted to Slack |
| [`personal/sports-scouting`](examples/personal/sports-scouting.halo) | Two analysts in parallel, output checked against a `schema` |
| [`personal/esports-review`](examples/personal/esports-review.halo) | OpenDota's free API (runs for real); reuses a saved review; compares a player only with their own past matches |
| [`personal/meal-planner`](examples/personal/meal-planner.halo) | Allergens checked by `grep`, `\|<> loop` replans until the plan is clean |
| [`support/ecommerce-refund`](examples/support/ecommerce-refund.halo) | Small refunds in chat: a `Validate` caps the amount at $100, and a person approves the exact figure first |
| [`engineering/pipeline-author`](examples/engineering/pipeline-author.halo) | **Describe a workflow in English**; an agent writes the `.halo` file, the real validator checks it, and `\|<> loop` sends errors back until it passes |
| [`security/dependency-watch`](examples/security/dependency-watch.halo) | Installed versions checked against OSV.dev (free), sorted by severity, alerts only on new advisories |
| [`healthcare/recall-monitor`](examples/healthcare/recall-monitor.halo) | openFDA (free) recalls explained in plain language; publishing waits for approval |
| [`engineering/code-writer`](examples/engineering/code-writer.halo) | **An agent writes code**, the real tests run, and failing output goes back until they pass (run it in a sandbox) |
| [`engineering/software-team`](examples/engineering/software-team.halo) | **A software team**: an architect plans modules, coders build them in parallel, an integrator wires them up, and a fixer patches until the acceptance tests pass. Built the spreadsheet engine in `examples/projects/spreadsheet` (1,400 lines, 29/29 tests, 16/16 hidden) in 4 minutes for $0.68 |

Every example validates, and `test/examples.test.ts` runs them.

## Layout

```
grammars/Halo.g4        the grammar (source of truth); `bun run generate` rebuilds the parser (needs Java)
src/parser/             generated parser, AST walker, validator
src/runtime/            runtime, adapters, router, policies, schemas, tools, telemetry
src/cli.ts, src/lsp/    CLI and language server
src/migrate/            what each release changed for existing projects (`halo migrate`)
editors/, studio/, docs/, examples/, test/
```

```bash
bun test              # parser, validator, runtime, adapters over HTTP, tools, CLI, LSP, every example
bunx tsc --noEmit
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Please follow the [Code of Conduct](CODE_OF_CONDUCT.md), and report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE). Releases before the change from the MIT License remain available under it.
