---
title: Upgrading
---

# Upgrading

Upgrading Halo has two parts: the `halo` binary, and the projects written for an older one.

```bash
halo upgrade            # the binary (or brew upgrade halolang, a newer npm version, a newer image tag)
halo migrate            # in a project: what the new version changes for it
halo migrate --write    # apply what can be applied, and record the version
```

Most releases change nothing for an existing project, and `halo migrate` says so.

## The version a project is written for

A project records it in `halo.json`, as a range:

```json
{ "halo": "^1.4.0" }
```

`halo init` writes it, and `halo migrate --write` moves it forward. Halo uses it in two ways:

- **A project behind this Halo.** Every change to Halo that can alter what an existing project does comes with a migration, tagged with the version that made the change. `halo migrate` checks the ones newer than the project's version.
- **A project ahead of this Halo.** If `halo.json` asks for `^1.6.0` and the binary is 1.4.0, `halo migrate`, `halo validate` and `halo serve` say to run `halo upgrade`.

A project with no `"halo"` in `halo.json` (or no `halo.json`) is checked against every change Halo has made. That is safe: a migration looks for its cases in the files, so one that doesn't apply finds nothing.

For a [package](../tool-packages.md), `"halo"` is also the range of Halo versions it installs on.

## What `halo migrate` shows

```
$ halo migrate
.: written for Halo 1.2.0; this is Halo 1.4.0

! A model can no longer choose a POST tool's path (Halo 1.4.0)  yours to decide
    pipelines/pay.halo:3  tool Ledger is equipped by an agent and has no rule for path
    An agent that calls a POST tool reaches only the address the tool declares; ...

Run halo migrate --write to record "halo": "^1.4.0" in halo.json.
```

Each change is one of two kinds:

| Marked | Means |
|---|---|
| `--write applies this` | Halo can rewrite the project itself. `halo migrate --write` does it |
| `yours to decide` | The right answer depends on what you meant, so Halo lists each place with its file and line, and what the choices are. Nothing is rewritten |

Without `--write`, nothing is changed. With it, Halo applies the first kind, oldest change first, then writes the new range to `halo.json`, leaving the rest of the file as it was. If a change can't be applied (a package can't be downloaded, say), the version is not recorded, and running it again picks up where it stopped.

Once the version is recorded, older changes are not checked again, including the ones that were yours to decide. Read those before you run `--write`; `halo migrate --from 1.2.0` shows them again.

| Option | Does |
|---|---|
| `halo migrate [dir]` | Checks the project in `dir` (default: this folder): every `.halo` file outside dot-folders and `node_modules`, `halo.json` and `halo.lock` |
| `--write` | Applies what can be applied and records the version |
| `--from <version>` | Checks changes since this version, whatever `halo.json` says |
| `--check` | Exits 1 if the project is behind (for CI). `--write` then `--check` passes |
| `--trust` | With `--write`: allows packages that run their own code, as `halo install --trust` does |
| `--json` | The report as JSON |

`halo validate` (run on the project folder) and `halo serve` print one line when the project is behind or ahead. They never stop for it. When `halo run` stops on a validation error and the project is behind, it says to run `halo migrate` too.

## The changes

| Since | Change | Applied by `--write` |
|---|---|---|
| 1.0.0 | `halo.lock` in the 0.x format (`tools`) becomes `dependencies` in `halo.json` and a version 2 `halo.lock`. `halo install` does the same | Yes |
| 1.4.0 | A model can no longer set a `POST` tool's `path` unless the tool is declared `& Unlocked("path")` (see [Rules on a tool's arguments](../../stdlib/tools.md#rules-on-a-tool-s-arguments)). Listed for each `POST` tool an agent equips that has no rule for `path` | No |
| 1.6.0 | `Chrome.screenshot()` without a `path:` returns `{ image }`, an [image value](../files.md), instead of `{ mimeType, base64 }`. Listed for each line that reads `.base64` or `mimeType` in a file that declares a `Chrome` tool | No |
| 1.7.0 | A `Bash` command no longer inherits Halo's whole environment, so an agent with a shell can't print your API keys. It sees `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TMPDIR`, `TZ` and `TERM`, plus what the declaration passes on with `env:` (see [`Bash`](../../stdlib/tools.md#bash)). Listed for each `Bash` tool with no `env:`, with the `$VARIABLES` its commands name | No |
| 1.9.0 | A misspelled policy rule, `Block`/`Redact` category, directive, `Vault` setting or `loop` option, or a policy tool name one letter off a declared tool, is an error instead of a warning. Before, the misspelled name did nothing: `maxspend(0.25)` ran with no spend cap. `--write` renames each to the name it was close to (`maxspend` → `MaxSpend`, `@retyr` → `@retry`), which turns that rule on, so check it's what you want | Yes |
| 1.9.0 | A rule nothing can check (`Require(Approver)`, `Block(Competitors)`, `Enforce(XML)`) is an error. It never ran before. Remove it, or use a rule that is enforced; for a person's approval, `\|! yield` | No |
| 1.9.0 | A `loop`'s condition is written in parentheses like a gate's: `loop(Coder, (context.data.tests.exitCode != 0))`. The quoted form still works and behaves the same; `--write` rewrites it | Yes |
| 1.9.0 | A `=>` after a gate's condition (`\|? (cond) =>`) did nothing and is now a warning. `--write` removes it | Yes |
| 1.9.0 | `Result<T>` is checked as `T` (it was ignored, so `-> Result<Reply>` checked nothing). A run whose output doesn't match now fails. Listed for each `Result<…>` type | No |
| 1.10.0 | Trust for packages that run their own code is kept in `~/.config/halo/trust.json`, keyed by the project's folder, not in the project's `.halo/trust.json` (which a repo could ship, and which is now ignored). Run `halo install --trust` once in the project. Listed: the old file, and each package in `halo.lock` that runs code (see [Packages](../tool-packages.md)) | No |
| 1.10.0 | `MaxSpend` uses exact prices and refuses a call to a model it can't price. Add such models to `"prices"` in `halo.json` (USD per million tokens). Reported costs change too: `claude-haiku-4-5` is counted at its real $1/$5. Listed for each agent under `MaxSpend` whose model has no price (see [Policies](../../stdlib/policies.md)) | No |
| 1.10.0 | A model can no longer set `query:` on a `GET`, `REST` or `POST` tool unless it is declared `& Unlocked("query")`, and a key in `query:` that a `Locked`, `Fixed` or `Match` rule names is refused for any call. Listed for each such tool an agent equips | No |
| 1.10.0 | A `Bash` placeholder inside a string a second shell reads (`bash -c '…'`, `sh -c "…"`, `eval`, an `ssh` command) is refused, and so is a value starting with `-` where a command would read it as an option, unless `--` comes first (see [`Bash`](../../stdlib/tools.md#bash)). Listed for each command `halo validate` warns about | No |
| 1.10.0 | A `Workspace` can't read or write inside a `.git` folder unless it is declared `git: true`, and `glob`, `search` and `Git.grep` leave out `.env`, key and credential files unless the tool is declared `secrets: true`. `search` takes `pattern:` only. Listed: Workspaces rooted in `.git` | No |
| 1.10.0 | `halo serve` doesn't take the API token from `?token=` or a webhook secret from `?secret=` (unless the webhook sets `"secretInQuery": true`): send `Authorization: Bearer` and `x-halo-secret`. Its state folder is made readable only by you. Listed for each webhook with a secret | No |
| 1.12.0 | A value a tool read from `Env.NAME` is shown as `[secret NAME]` wherever a tool result or error repeats it, so a service that echoes a key can't leak it (see [Built-in Tools](../../stdlib/tools.md)). Values under 8 characters, numbers, booleans, words like `us-east-1`, host names, paths and plain URLs are left alone unless the variable's name says it's a secret. A pipeline that compares a tool's result with such a value now sees the mask. `Redact(APIKey)` also finds more kinds of secret, including `Bearer` tokens and passwords in URLs (see [Policies](../../stdlib/policies.md)). Listed: `Env` variables read by tools whose names don't say they're secrets | No |
| 1.12.0 | A stdio `MCP` server without `cwd:` starts in a private empty folder, so it can't load the project's `.env`. Relative paths in its command (`./server.ts`, `server.ts`, `.`) are made absolute against the project first, so most servers work as before. One that must start in the project (`python -m`, `uv run`, a `node_modules/.bin` program) needs `cwd: "."` (see [MCP](../integrations/mcp.md#where-a-stdio-server-runs)). Listed for each `MCP` tool with a command and no `cwd:` | No |
| 1.12.0 | An `MCP` setting Halo doesn't read (`timeout: 5`, `oauth: true`), or a second positional argument, is an error. Before, it did nothing. Listed for each one, with the setting it was close to | No |
| 1.12.0 | `Remote` over SSH sets `StrictHostKeyChecking yes` (`accept-new` with `accept_new_hosts: true`), `ForwardAgent no`, `ForwardX11 no`, `ClearAllForwardings yes`, `ControlMaster no` and `PermitLocalCommand no` on every call, whatever `~/.ssh/config` says, and gives ssh a small environment, so `SendEnv` can't send your API keys. Host aliases still work. A host that worked only with `StrictHostKeyChecking no` fails until its key is in `known_hosts` or pinned with `hostKey:`; a remote command that used your forwarded agent needs a deploy key on the host. A command that exits 255 returns `exitCode: 255` instead of failing as "couldn't reach", a connection that drops mid-command is no longer retried, and `write` renames a new file over the old one (a symlink there is replaced). Listed for each SSH `Remote` tool (see [A machine over SSH](../../stdlib/remote.md#a-machine-over-ssh)) | No |
| 1.12.0 | `Remote` `upload` refuses a credential file (`.env`, a private key, `.npmrc`, `credentials.json`…), or a symlink to one, and `download` won't write one here, unless the declaration names it with `allowFiles: ["deploy/.env"]` (for a sandbox, `files:` naming it exactly works too). Listed for each `upload`/`download` in a pipeline that names such a file | No |
| 1.12.0 | A `Bash` placeholder in an ssh option that runs a command (`-o ProxyCommand=…`, `LocalCommand`, `KnownHostsCommand`, a whole `-o {{x}}`, `-J`, `-F`, `scp -S`), in a remote path (`scp host:{{f}}`, `rsync host:{{f}}`), at the start of an `scp` path, in `rsync -e`/`--rsync-path`, or in what `sftp` reads on stdin is refused. Write the option out or use a `Host` alias in `~/.ssh/config`, use a fixed remote path, and write `./{{f}}` for a local scp file (see [`Bash`](../../stdlib/tools.md#bash)). Listed for each command `halo validate` warns about | No |
| 1.12.0 | An `Email` tool with `via: "gmail"` or `"outlook"` that signs in with `clientId:` gets its tokens from the [OAuth broker](../integrations/oauth.md). Its settings work as before. A refresh token the provider rotates is now kept outside the project (`~/.config/halo/credentials.json`, or the Keychain on macOS) and spent next time, instead of the one in `Env`. A new value in `Env` wins over it. On a Mac where nothing can answer a Keychain prompt (CI), set `HALO_CREDENTIALS_STORE=file`. Listed for each such `Email` tool | No |
| 1.12.0 | `halo serve` records who started each run: the operator (the serve token, through the API, Studio or `/mcp`), a [user](serving.md#users-and-who-owns-a-run), the service (a webhook, schedule or watch) or a package's consumer. A schedule's or a watch's run is now the service's, as a webhook's is, so when one pauses for an OAuth connection Studio offers no `/connect` link: connect the account on the host with `halo auth login <Connection>`, then resume the run. With the new `"users"`, each user sees and acts on only their own runs (an admin on all), every request needs a token, and Slack buttons act only for users whose `"slack"` id is set. Listed for each schedule and watch | No |
| 1.12.1 | A `Bash` command gets a private, empty `HOME`, removed afterwards, as `Code` does, so a model choosing its command can't read your OAuth tokens or rewrite package trust through `~/.config/halo`. A command that needs your own (git with your `~/.gitconfig`, `gh`, `aws`, ssh with your keys) needs `env: ["HOME"]` (see [`Bash`](../../stdlib/tools.md#bash)). Listed for each `Bash` tool without `HOME` in `env:` whose commands use `~` or `$HOME` | No |
| 1.12.1 | A `/connect` link in a Slack announcement asks for `HALO_SERVE_TOKEN` before it signs in, since everyone in the channel can open it. Studio's links are unchanged. A credentials or trust file that can't be read is an error instead of empty, so a save can't wipe it. Under `halo serve`, MCP discovery connects to the address it checked, not a second lookup. `audience:` and `resource:` go on every token request | No |
| 1.13.0 | Halo takes every `HALO_KEY_` variable out of its environment when it starts, for the [Key tool](../../stdlib/keys.md), as it does `HALO_WALLET_` ones. `Env.HALO_KEY_X` in a declaration, or `HALO_KEY_X` in a `Bash` `env:` or `Remote` `secrets:` list, is an error. Rename the variable, or move the key into a `Key`. Listed for each place a `.halo` file or `halo.json` names one | No |
| 1.13.0 | Under `halo serve` and `halo mcp`, a stdio `MCP` server that has had no requests for 10 minutes is stopped, and the next call starts a new one, so state it kept in memory is gone: `idle_ms: 0` keeps it running (`halo run` never stops one). A server that exits by itself is started again after a wait (0.5s, doubling up to 30s); after 5 exits in 5 minutes, calls fail with `MCP_CRASHING`. Each server runs in its own process group, so closing it, or `Ctrl-C`, also ends what it started, such as `npx`'s `node` child (see [Server lifetime](../integrations/mcp.md#server-lifetime)). Listed for each `MCP` tool with a command and no `idle_ms:` | No |
| 1.13.0 | `VectorStore.upsert` with a `key:` replaces the entry that has that key in the namespace; before, `upsert` only ever added (it was another name for `log`) and stored `key:` as metadata. Without `key:` it still adds, entries saved before have no key to match, and on Postgres (`url:`) it still adds. Rename the argument (`source:`, `ref:`) or call `log` if you relied on duplicates (see [Stores](../../stdlib/stores.md#vectorstore)). Listed for each `upsert` call that passes `key:` | No |
| 1.13.0 | An agent called as a branch of a top-level `\|* { }` or `\|* each`, or as a top-level branch arm, whose policy asks for approval (`ApproveTools`, `ApproveEffects`) pauses the run instead of failing with `APPROVAL_NEEDED` when nothing can ask at once (`halo serve`, `halo mcp`, `halo run` without a terminal). The other branches finish first, and answering continues only the waiting branch (see [Where a run can pause](../agents-with-tools.md#where-a-run-can-pause)). `halo validate` now warns where a pipeline called from another has an agent that asks for approval, which still can't pause, so `--strict` fails there. Under `halo serve`, `POST /api/runs/<id>/signal` answers a fan-out's or `each`'s branch only with that pause's `pauseId` (from `GET /api/runs/<id>`), so an answer can't land on the next branch. Listed for each such agent in a branch, and each warning | No |
| 1.13.0 | `within` is a keyword, for [scopes](../architecture/scopes.md) (`\|> Call() within Scope`). It still works as a method name, a named argument, an `as` name and in context paths, but not as the name of an agent, tool, policy, pipeline, parameter, `each` variable or imported name: a file that used it that way doesn't parse. Rename it. Listed for each line of such a file that uses `within` | No |
| 1.13.0 | Under `halo serve`, `POST /api/runs/<id>/signal` with no answer (an empty body, `{}`, `null`, `{"answer": ""}`) no longer approves a tool call (`waitingFor: "approval"`): it is refused with `400` and the call doesn't run. Send `{"answer": "approve"}` or `{"payload": {"approved": true}}`, or a refusal such as `{"answer": "reject"}`. An approval link's form refuses an empty typed answer too. A `yield` or `listen` still takes an empty answer as approve. Listed for each agent whose policy asks for approval | No |
| 1.13.0 | Under `halo serve`, an answer that is an object (a word like `approve` becomes one) gets `by` and `via` from the server, replacing any the answer carried: through `/signal`, `by` is the user whose token was sent (or `"operator"`) and `via` is `"api"`; through an approval link, `via` is `"approval-link"` and `by` is removed; Slack's are as before. A pipeline that read `by` or `via` from an answer, or passes the whole answer on, sees these. Listed for each line of a `.halo` file that reads `.by` or `.via` | No |
| 1.13.0 | A sandbox's `from:` copy no longer follows a symlink to a file it doesn't copy in itself: one outside the `from:` folder or the project (by `..` or an absolute path), a credential file, `.git/config` or a file git ignores. Such a symlink is left out and `info()` lists it as `skipped`; one that leads to a file that is copied in still comes in as that file. Without git, such symlinks are now copied, where before every symlink was left out. `apply` no longer writes or deletes through a symlink in the project: a change to one is listed as `outside`. Copy the file into the project if the sandbox needs it (see [A project in, its changes out](../../stdlib/remote.md#a-project-in-its-changes-out)). Listed for each symlink in a sandbox's `from:` | No |
| 1.13.0 | A tool's `MCP` server is held to limits: a `tools/list` or `resources/list` stops after 100 pages or 10,000 items (`max_pages:`, `max_items:`), an HTTP response is cut off at 16 MiB once decoded, and a stdio server that writes a line over 16 MiB is stopped (`max_response_bytes:`). Before, Halo read whatever a server sent. The call fails with `MCP_LIMIT`, naming the server and the setting that raises it (see [Limits](../integrations/mcp.md#limits)). Listed for each `MCP` tool that sets none of the three | No |
| 1.13.0 | The question for a tool call that needs approval (`ApproveTools`, `ApproveEffects`) shows every character of the arguments; before, it cut them at 2000, so what was past that was approved unread. A call with more than 20,000 characters of arguments is now refused (the tool doesn't run, the model is told `arguments too long to review`) instead of asked about: an agent that writes a whole large file in one call needs to write it in parts. A bidi or zero-width character in the arguments is shown as `⟨U+202E⟩`. Other long text Halo shows is cut with `[... N more characters cut, M in all]` (see [Approvals](../agents-with-tools.md#approvals)). Listed for each agent whose policies ask for approval | No |
| 1.13.0 | `halo serve` doesn't follow a redirect from `notify.webhook`, `notify.slack` or a [`Handoff`](../../stdlib/tools.md#handoff) URL: a `3xx` answer is a failed delivery (logged, and not retried), because following it re-sent the body and `Halo-Signature` (or the Slack announcement with its approval link) to wherever it pointed. Use the address your app answers at (`https://` rather than `http://`, the trailing slash it wants). A watch's `url` still follows up to 5 redirects, but its `headers` go only to the origin written in `halo.json` (see [Run callbacks](serving.md#run-callbacks)). Listed for each of those URLs and each watch with headers | No |
| 1.13.0 | The approval and Connect pages are sent with a Content-Security-Policy (`default-src 'none'` with their own pictures, sound and video, and `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `nosniff`; Studio's page at `/` gets the same except the script policy. A page that shows them in an iframe stops working: link to them. The approval page shows a file's address as a link only if it is `http(s)` or one of Halo's own file paths, marks text an agent wrote inside a question as `written by the agent`, and shows bidi and zero-width characters in names as `⟨U+202E⟩`, also in Slack announcements and in file names Halo prints (see [Human approval](serving.md#human-approval)). Listed: `publicUrl` and `notify` in `halo.json` | No |
