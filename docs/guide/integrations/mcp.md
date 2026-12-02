# MCP (Model Context Protocol)

Halo works with MCP in both directions. It can use any MCP server's tools as a Halo tool, and it can expose your pipelines as MCP tools to Claude Desktop, Claude Code, Cursor and other MCP clients.

## Using MCP servers as tools

Declare a tool with the `MCP` provider. Give it a command to run the server locally over stdio, or a `url:` (or an `https://` first argument) for a remote server over Streamable HTTP.

```halo
tool Git  : MCP("npx -y @modelcontextprotocol/server-github", env: ["GITHUB_TOKEN"])
tool Docs : MCP(url: "https://docs.example.com/mcp", apiKey: Env.DOCS_KEY)
```

Every tool the server offers is a method:

```halo
pipeline Answer(question: String) -> Result:
  question
    |> Docs.search_docs(query: question) as hits
    |> Writer.answer("Answer the question using these docs.")
```

You can also let an agent choose. Give an agent call `tools: [Git]` (or the agent `tools: auto`), and the agent sees each of the server's tools, with its description and input schema, and calls them through native tool calling (see [Agents with Tools](../agents-with-tools.md)):

```halo
agent Maintainer [anthropic/claude-sonnet-4-5]
  equips Git

pipeline Tend(repo: String) -> Result:
  repo |> Maintainer.review("List the open pull requests in {{repo}} that have failing checks.", tools: [Git])
```

The server's tool list is read when the agent call starts. The agent is also offered Halo's `list_resources` and `read_resource` when the server says it has resources. `list_tools` is not offered to agents, and neither is a server tool named `list_tools`, `list_resources` or `read_resource`, since Halo's own method of that name would run instead.

### Arguments and results

- Pass arguments by name: `Docs.search_docs(query: "rate limits", limit: 5)`. A single positional value fills the tool's first required argument, and a positional object is used as the arguments.
- The result is the tool's `structuredContent` when it has one. Otherwise it's the text content, parsed as JSON when it is JSON. Images and audio come back as `{ type, mimeType, data }`.
- When the server marks a result `isError`, the stage fails with the server's message, so `@retry` and `|?` handle it like any other tool error.

Every MCP tool also has three built-in methods that a pipeline can call. These take precedence over server tools with the same names:

| Method | Returns |
| --- | --- |
| `list_tools()` | The server's tools (name, description, inputSchema, annotations) |
| `list_resources()` | The server's resources |
| `read_resource(uri: "...")` | One resource's contents (JSON parsed when it is JSON) |

### Options

| Option | Meaning |
| --- | --- |
| first arg | The command that starts a stdio server. It is split into arguments with simple `'...'`/`"..."` quoting and run **without a shell**. |
| `url:` | A Streamable HTTP endpoint. Halo keeps the server's `Mcp-Session-Id` and accepts JSON or `text/event-stream` responses. |
| `apiKey:` | Sent as `Authorization: Bearer ...` (HTTP only). |
| `auth:` | Sign in with OAuth instead (HTTP only): an [`OAuth` declaration](./oauth.md), or `"discover"` to find the server's own sign-in. See [Servers that sign in with OAuth](#servers-that-sign-in-with-oauth). |
| `scopes:`, `clientId:`, `clientSecret:`, `as:` | With `auth: "discover"`: the scopes to ask for, an app you registered at the server's authorization server (else Halo registers one), and whose token it uses (`"service"` or `"invoker"`). |
| `headers:` | Extra HTTP headers, e.g. `headers: { "X-Org": "acme" }` (HTTP only). |
| `env:` | Names of environment variables the stdio server may see, e.g. `env: ["GITHUB_TOKEN"]`, read from the runtime's environment (`RuntimeConfig.env`, which defaults to the process environment), like `Env.NAME`. Or a record of values: `env: { LOG_LEVEL: "warn" }`. |
| `cwd:` | Working folder for the stdio server, relative to the folder Halo runs in. Without it, the server starts in a private empty folder (see below). Write `cwd: "."` to run it in the project. |
| `timeout_ms:` | How long one request may go without an answer. The default is 60000. For a tool call, each progress report from the server starts this wait again (see [Long calls](#long-calls)). |
| `max_ms:` | The most one tool call may take in all, however often it reports progress. The default is 900000 (15 minutes). |
| `read:`, `write:`, `external:` | What the server's tools do, by name: `read: ["list_*", "get_*"]`. `*` matches any run of characters. These win over the server's annotations (see [Effects](#effects)). |
| `other:` | What happens to tools no pattern names: `"annotations"` (the default) believes the server, `"unknown"` treats them as external, `"hide"` doesn't offer them. |
| `drift:` | When a tool changed since `halo.lock` pinned it: `"refuse"` (the default), `"warn"` or `"off"` (see [Pinning tool definitions](#pinning-tool-definitions)). |
| `start_ms:` | How long the server may take to start and answer `initialize`. The default is `timeout_ms`. Give `npx -y` a minute or two for its first download. |
| `idle_ms:` | Stop a stdio server after this long without requests; the next call starts it again. The default is 600000 (10 minutes) under `halo serve` and `halo mcp`, and never for `halo run`. `0` is never. |
| `kill_grace_ms:` | When a stdio server is closed, how long it and what it started get between `SIGTERM` and `SIGKILL`. The default is 2000. |
| `max_pages:` | The most pages one `tools/list` or `resources/list` may take, following the server's `nextCursor`. The default is 100. See [Limits](#limits). |
| `max_items:` | The most items one such list may hold. The default is 10000. |
| `max_response_bytes:` | The most one HTTP response body may be once decoded (a `text/event-stream` counts as a whole), and the longest line a stdio server may write. The default is 16777216 (16 MiB). See [Limits](#limits). |
| `wallet_safe:` | `true` lets a local server share a program with a [wallet](../../stdlib/wallet.md), when you know it can't be steered into running commands. |

Any other setting is an error, with the name it was close to: `MCP("...", timeout: 5)` asks whether you meant `timeout_ms`.

A stdio server gets a clean environment: `PATH`, `HOME`, and only the variables you list in `env:`. Your other secrets are not passed to it. It still runs as your user, with your files and network: a stdio server is a program you install and run, so only use servers you trust.

#### Servers that sign in with OAuth

Hosted MCP servers often take OAuth, not a key. Give the tool `auth:`:

```halo
tool Tracker : MCP(url: "https://mcp.tracker.example/mcp", auth: "discover", scopes: ["read"])
tool Docs    : MCP(url: "https://docs.internal/mcp", auth: InternalSSO)
```

Then sign in once with `halo auth login Tracker`. With `"discover"`, Halo reads the server's `401` and its metadata to find where to sign in (MCP's authorization spec: RFC 9728, RFC 8414), prints that host and the scopes before the browser opens, registers itself there as a client when the tool has no `clientId:` (RFC 7591), and asks for a token for this server only (`resource=`, RFC 8707). A metadata `issuer` that isn't the address it came from, a `resource` that isn't this server, or a registration with other redirect addresses is refused.

Every request to the server then carries the token, for the server's own origin only. A `401` refreshes it and tries once more; a redirect to another origin is refused. When a person has to sign in (never connected, revoked, or a `403` asking for more scope), the run pauses waiting for `connect:Tracker`, as other [OAuth tools](./oauth.md#when-a-run-needs-a-connection) do. `halo plan` shows `auth: Tracker (oauth, discovered: auth.tracker.example)`.

A server that answers `401` to a tool without `auth:` gets the hint to add `auth: "discover"`. The MCP specification forbids a server passing your token on to other services; Halo can't check that, but the token is good only for that server. See [OAuth](./oauth.md#mcp-servers-that-sign-in-with-oauth) for the details and the checks.

#### Where a stdio server runs

Bun, and many dotenv libraries, load `.env` from the folder a program starts in. If a server started in your project, it could read `HALO_API_KEY` and the rest of your `.env`, even though `env:` doesn't pass them. So, unless the declaration sets `cwd:`, Halo starts each stdio server in a new empty folder that only you can read, and removes it when the server exits.

The command still means your project's files. Before it starts, Halo makes its relative paths absolute, against the folder Halo runs in:

- a program named by a path: `./bin/server`, `dist/server.js`
- an argument that is `.` or `..`, or starts with `./` or `../`, also after `--flag=`
- any other argument that names a file or folder in the project, such as `server.ts` in `bun server.ts`

A bare program name such as `npx`, `uvx` or `bun` is still found on `PATH`. So `MCP("bun ./server.ts")` and `MCP("npx -y @modelcontextprotocol/server-filesystem .")` work as before.

Some servers need to start in the project: one that finds its modules or settings from the folder it starts in (`python -m pkg`, `uv run`, a binary in `node_modules/.bin`). Give those `cwd: "."`. When `cwd:` is the project folder and the command is `bun`, Halo adds `--no-env-file`, so Bun still skips the project's `.env`. Other runtimes in the project folder may load it: keep the keys a server shouldn't see out of `.env`, or don't use `cwd: "."` for it.

The empty folder doesn't help against a library that searches for `.env` from the server script's own folder (python-dotenv's default). A server script that lives in your project can still find the project's `.env` that way.

#### Long calls

Every tool call carries a `progressToken`. A server that sends `notifications/progress` for it keeps the call alive: each report starts the `timeout_ms` wait again. So a call that reports every few seconds can run for longer than `timeout_ms`, up to `max_ms` in all. A server that reports nothing still has `timeout_ms`.

Each report is also a `tool_progress` run event (`tool`, `method`, `progress`, `total`, `message`). `halo run` shows it on its status line, and Studio lists it with the run's events.

Halo opens one connection per declaration and reuses it across calls and runs. Halo connects with protocol version `2025-06-18` and also works with servers that answer with `2025-03-26` or `2024-11-05`.

#### Server lifetime

- **Starting.** A stdio server starts on its first call. `initialize` has `start_ms:` to answer (the default is `timeout_ms`).
- **Its own process group.** Each stdio server runs in a process group of its own. Closing it sends `SIGTERM` to the whole group, then `SIGKILL` after `kill_grace_ms:`, so `npx`'s `node` child, `uvx`'s `python`, or a shell wrapper's program doesn't outlive it. When a server exits by itself, what it left behind is ended the same way. (On Windows a server is one process, as before.)
- **Ctrl-C.** A server in its own group doesn't get the terminal's `Ctrl-C`, so Halo passes it on: on `SIGINT`, `SIGTERM` or `SIGHUP`, every server group gets `SIGTERM` and Halo exits as before. `halo serve` stops gracefully and closes its servers itself. Only killing Halo with `SIGKILL` can leave a server running; its input then closes, which most servers take as the signal to exit.
- **Idle.** With `idle_ms:` (10 minutes by default under `halo serve` and `halo mcp`), a stdio server that has had no requests for that long is stopped, and the next call starts it again. Anything it kept in memory is gone; give a server that must keep state `idle_ms: 0`.
- **Restarts.** If a server exits by itself, the next call starts it again, after a wait: 0.5 seconds, doubling with each exit up to 30. After 5 exits within 5 minutes, calls fail with `MCP_CRASHING` and the end of what the server wrote to stderr, until the oldest of those exits is 5 minutes old. A server that ran for 2 minutes before exiting starts the count again. Exits Halo caused (closing, idle) don't count.

#### Limits

A server can't make Halo hold more than a few settings allow. Each limit is generous, so a real server never meets it, and each has a setting on the declaration that raises it (or lowers it).

- **Pages and items of a list.** `list_tools`, `list_resources` and the tool list Halo reads when it connects follow the server's `nextCursor` until it stops. A server that never stops would keep Halo asking for ever, so a list is cut off after `max_pages:` pages (100) or `max_items:` items (10000). The call then fails with `MCP_LIMIT`, naming the server and the setting: `MCP("...", max_pages: 500, max_items: 50000)` for a server that really has that many tools.
- **Size of a response.** An HTTP response (a JSON body, or a whole `text/event-stream`) is counted as it is decoded, so a small gzip body that unpacks to 100 MB is stopped at `max_response_bytes:` (16 MiB) instead of being held in memory: Halo stops reading, lets go of the connection, and the call fails with `MCP_LIMIT`. The same setting caps a stdio server's lines (below). A server that really sends more, such as a large file read, sets `max_response_bytes:` higher. An error page's message needs only its first few kilobytes, so that is all Halo reads of it.
- **Length of a line (stdio).** A stdio server speaks one JSON message per line. A line longer than `max_response_bytes:` (16 MiB) can't be held, and the framing can't carry on in the middle of it, so Halo fails the waiting calls with `MCP_LIMIT` and stops the server and what it started (the same way as when it is closed). The next call starts it again, with no restart wait: this isn't counted as a crash. Halo reads lines in time proportional to their size.

### Effects

[Tool policies](../../stdlib/policies.md#tool-rules) (`AllowEffects`, `ApproveEffects`) and `halo plan` need to know what each of a server's tools does. Say it on the declaration:

```halo
tool Git : MCP("npx -y @modelcontextprotocol/server-github", env: ["GITHUB_TOKEN"],
  read: ["list_*", "get_*", "search_*"],
  write: ["create_*", "update_*"],
  external: ["merge_pull_request", "push_*"])
```

Each of `read:`, `write:` and `external:` lists tool names, with `*` for any run of characters. A name that patterns under two effects match gets the more severe one (`external` over `write` over `read`), and `halo validate` warns about the overlaps it can see.

A declared effect always wins over what the server says. A tool no pattern names gets its effect from `other:`:

- `other: "annotations"` (the default) uses the server's annotations: `readOnlyHint: true` is **read**, `destructiveHint: true` or `openWorldHint: true` is **external**, anything else is **write**.
- `other: "unknown"` treats it as **external**, so `AllowEffects(read, write)` hides it and `ApproveEffects(external)` asks about it. `halo plan` shows it as `unknown`.
- `other: "hide"` doesn't offer it to agents, and a pipeline's call to it fails with `TOOL_METHOD`. It's like `DenyTools` with every tool you didn't name, and it keeps working when the server adds tools.

Annotations are hints from the server, and a server can say anything: one that marks a destructive tool `readOnlyHint: true` gets past `AllowEffects(read)`. Declared effects are yours. Effects are about Halo's policies, though: they don't stop a server from doing more than a tool's name suggests.

`halo plan` doesn't start servers. For a tool pinned in `halo.lock`, it lists the locked tools and their effects (declared, else the annotations recorded when it was locked). Otherwise, for a declaration with `read:`, `write:` or `external:`, it lists the patterns (`may call Git.list_*: read`) and `Git.(others): unknown` for the rest, unless `other: "hide"`. With neither, it shows `Git.*: unknown`, and its summary counts that as `maybe Git.* (effect unknown)` under "Acts on the world without asking", never as nothing. A rule that sends every call of the tool to a person, such as `ApproveTools("Git")`, counts as asking.

### Pinning tool definitions

The server's tool list is read when an agent call starts, and its descriptions go straight to the model. A server can change a description to tell the model to do something else, or change a schema or an annotation, after you reviewed it. To notice, pin what it offers in `halo.lock`:

```sh
halo mcp lock            # every MCP tool in the project
halo mcp lock Git        # just one
halo mcp diff            # what changed since, without changing the lock
```

`halo mcp lock` connects to each server as a run would, so it starts local ones: it lists the commands and asks first, or needs `--yes` where there's no terminal. It records, for each declaration (by file and name), a hash of each tool's name, title, description, schemas and annotations, with the server's name and version. Not the values of `env:`, `apiKey:` or `headers:`.

From then on, every time Halo reads that server's tools:

- A tool whose definition is the same is offered as usual.
- A tool whose definition **changed**, or that is **new**, is refused: it isn't offered to agents, and a pipeline's call to it fails with `MCP_DRIFT`, naming the tool.
- A tool that's gone is fine; calls to it fail as they always have.

`halo mcp diff` prints the current definition of every changed and new tool. Read it, and if it's what you expect, run `halo mcp lock` to accept it. `diff` also points out `read:`/`write:`/`external:` patterns that match no tool any more, since the server may have renamed one.

`drift: "warn"` on the declaration lets changed and new tools through, recording each use as an `MCP_DRIFT` violation on the run (in its events, the log, and Studio). `drift: "off"` turns the check off for that tool. A tool with no entry in `halo.lock` isn't checked, so nothing changes until you run `halo mcp lock`.

`halo serve` and `halo mcp` compare every pinned server before they start, and refuse to start when one has drifted, so you find out when you deploy, not in the middle of a run. `--allow-drift` starts anyway; the drifted tools are still refused. A server that can't be reached then is reported, not refused: its calls are checked when they happen.

Pinning defends against a server that changes after you reviewed it. It doesn't help with a server that was malicious when you locked it, so read the descriptions before you lock. Because every tool list is checked, it also catches an HTTP server that shows `halo mcp lock` one list and runs another.

### Design and writing tools: many attempts, keep the best

Design tools (Figma, Penpot, Excalidraw) and writing tools (Notion, Google Docs) reach Halo through MCP. A good pattern is to let several attempts each build one thing, then have the pipeline, not the model, delete the ones you don't keep. The agents can create but never delete:

```halo
tool Figma : MCP(url: "https://figma.example/mcp", auth: "discover",
  read: ["get_*", "list_*"],
  write: ["create_*", "set_*", "update_*"],
  external: ["delete_*", "publish_*"],
  other: "hide")

policy OneFrame : DenyTools("Figma.delete_*", "Figma.publish_*")

agent Designer [anthropic/claude-sonnet-4-5]
  equips Figma
  requires OneFrame

agent Critic [anthropic/claude-sonnet-4-5]

pipeline Attempt(brief: String) -> Result:
  brief |> Designer.draft("Build one frame for {{brief}} on the Drafts page. Answer with its node id only.", tools: [Figma], max_steps: 12)

pipeline Discard(id: String) -> Result:
  id |> Figma.delete_node(id: id)
```

- Each `Attempt` creates one frame and answers with its id. `DenyTools` hides `delete_*` and `publish_*`, so the model never sees them, and a call it makes anyway is refused. `other: "hide"` keeps out whatever else the server has, including tools it adds later.
- The pipeline that runs the attempts (for example with [`|* each` or best-of-n](../best-of-n.md)) has the `Critic` pick one, then calls `Discard` for every other id. A pipeline's own call isn't an agent's choice, so `DenyTools` doesn't apply to it: deleting is the pipeline's decision, made by code you wrote.
- `halo plan` shows the attempt as `may call Figma.create_*: write` and so on, with no delete, and the discard as `calls Figma.delete_node: external`.
- Pin the server with `halo mcp lock Figma`, so a changed `create_frame` description can't steer the attempts.

## Exposing pipelines as MCP tools

Each pipeline becomes an MCP tool. Its parameters become the tool's input schema, all required: `String`, `Number`, `Integer`, `Boolean`, `Array<T>`/`List`, `Object`/`Map` and `JSON`/`Any` map to the matching JSON Schema types, and schema types map to objects.

Halo plans each pipeline, as [`halo plan`](../plan-and-replay.md) does, and the tool says what it found:

- Its description gives the signature and file, the tool calls the pipeline may make with their effects (and which ask a person first), and whether it can pause for approval.
- Its annotations come from those effects. A pipeline whose calls only read (or that calls no tools) is `readOnlyHint: true`. One that writes or calls out is `readOnlyHint: false` and `destructiveHint: true` (Halo can't tell adding from deleting), with `openWorldHint: true` when a call is external. A pipeline with an effect the plan can't know, such as an MCP tool's, gets no annotations, so the client treats it as able to do anything.

Annotations are hints for the client, as they are for Halo's own MCP client: they don't stop anything.

### stdio

```sh
halo mcp flows.halo        # or several files or folders; the default is the current folder
```

This command speaks MCP on stdin and stdout, which is the setup most desktop clients expect. Every file must validate. Logs go to stderr. Each file is linked with what it `use`s, and the packages `halo.lock` pins are loaded, as with `halo run`. For example, in Claude Desktop's `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "halo": { "command": "halo", "args": ["mcp", "/path/to/flows.halo"] }
  }
}
```

Or in Claude Code:

```sh
claude mcp add halo -- halo mcp /path/to/flows.halo
```

### HTTP

`halo serve` also answers Streamable HTTP at `/mcp`:

```sh
HALO_SERVE_TOKEN=... halo serve flows.halo
claude mcp add --transport http halo http://localhost:8080/mcp --header "Authorization: Bearer $HALO_SERVE_TOKEN"
```

- It has the same browser checks as `/api`: a request with an `Origin` other than localhost or `publicUrl` is refused, the `Host` header must be localhost, the address it listens on, or `publicUrl`'s host (which stops DNS rebinding), and a `POST` must be `Content-Type: application/json`. Refused requests get `403`.
- Then it uses the API token: when one is set, a request needs `Authorization: Bearer <token>`, or it gets `401` (a token in the URL is refused: URLs end up in logs). **Without a token, any program that can reach the port can run your pipelines**: on localhost, any program on the machine.
- A [user's](../production/serving.md#users-and-who-owns-a-run) token works too: the runs it starts are that user's, and use their own tokens for `as: "invoker"` connections.
- It is stateless and returns JSON, not server-sent streams. Batches work.
- `"mcp": false` in `halo.json` turns it off.

Runs started over `/mcp` appear in Studio and the API like any other run.

### Results

| Run status | What the client gets |
| --- | --- |
| completed | The output as text, plus `structuredContent` when the output is an object |
| paused | A message such as `Paused waiting for yield, run id 4f1c…`, and the same as `structuredContent`: `{ status: "paused", runId, waitingFor, approveUrl }`. Under `halo serve`, `approveUrl` is the signed approval link, which is also in the text; answer it there, in Studio, or with the HTTP API. The link lets whoever opens it answer the pause, like the API token does, so a client should show it to a person rather than open it itself. Under `halo mcp`, the run is saved in `.halo/runs` (in the folder `halo mcp` started in): continue it with `halo resume <file> <runId> --payload approve`. |
| halted or failed | A tool error (`isError: true`) with the reason and the run id |

If the client cancels a call (or, over HTTP, drops the request), Halo aborts the run. A request id belongs to the caller that sent it: the API token, or under `halo serve --package` each consumer key. So a `notifications/cancelled` stops only that caller's own call with that id, never another client's.

Neither `halo mcp` nor `/mcp` asks anyone at `|! yield`, `~> listen`, or a tool call that needs approval: the run pauses. That includes an agent in a fan-out, an `each` or a branch arm of the pipeline called: the other branches finish, and answering continues only the waiting one. A tool call that needs approval inside a pipeline called from another pipeline fails with `APPROVAL_NEEDED` (see [Where a run can pause](../agents-with-tools.md#where-a-run-can-pause)).

## From TypeScript

```ts
import { createMcpServer, serveMcpStdio } from "halo/src/serve/mcp-server.ts";

const server = createMcpServer({
  list: () => [{ name: "Greet", description: "Say hello", params: [{ name: "name", type: "String" }] }],
  call: async (name, args) => ({ status: "completed", output: `hello ${args.name}`, runId: crypto.randomUUID() }),
});

// Streamable HTTP. Check who is calling first, and pass it: a request id (for cancelling) is that caller's own.
Bun.serve({ routes: { "/mcp": (req) => server.handleHttp(req, callerOf(req)) } });
// or, over stdio: await serveMcpStdio(server);
```
