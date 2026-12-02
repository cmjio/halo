# The live event stream: watching and steering runs over SSE and WebSocket

| | |
|---|---|
| Status | Draft proposal. Nothing here is built. |
| Date | 2 December 2026 |
| Builds on | `RuntimeEvent`, `HaloRuntime.emit` / `displayEvent` / `stream()` / `stop()` / `extendBudget()` / `resumePaused()` (`src/runtime/runtime.ts`), `SecretRegistry` and `maskDeep` (`src/runtime/secret-mask.ts`), `Guard.forLog` (`src/runtime/policies.ts`), `SqliteTelemetry` (`src/runtime/telemetry.ts`), `signBody` / `SIGNATURE_HEADER` (`src/runtime/signing.ts`), `halo serve`'s `onEvent`, `identify`, `mayAct`, `foreign`, `sign`, `resume`, `callback` and `RunCallback` (`src/serve/server.ts`), Studio's `RunView` polling (`studio/src/RunView.tsx`), [fan-out approvals](fanout-approvals.md) |

This lives outside `docs/` because everything under `docs/` is published to halolang.com.

## Summary

A run under `halo serve` can be seen only by polling. Studio fetches the whole of `GET /api/runs/<id>` every 1.5 seconds while a run works, and the run list every 3 seconds. Nothing outside Studio can watch a run, and only `notify.webhook` says anything unprompted: four end-of-run callbacks, retried from memory.

This proposal adds one event envelope, mapped from `RuntimeEvent`, CloudEvents-compatible, and the same on every transport:

- **SSE** for watching (`GET /api/runs/<id>/events`, `GET /api/events`), with `Last-Event-ID` resume from a durable per-run log.
- **WebSocket** for watching and steering on one connection: answer a pause, cancel, raise a budget, send input to a waiting run.
- **Webhooks-out** as the first egress sink: CloudEvents over HTTP, signed with `Halo-Signature`, retried from a durable outbox, with a dead-letter list.
- **A transport interface** (publish, subscribe, request, declared capabilities) that NATS, Redis or MQTT adapters can implement later, without this proposal designing them.

Three rules carry the design. Every event passes one choke point that masks secrets **before** anything stores, clips or sends it. What a client sees depends on a **detail level** (`summary` or `full`) and on who it is, using the ownership rules `halo serve` already has. And anything a client can do to a run is something it can already do through the REST API, with the same checks: the stream adds a channel, not a power.

## Non-goals

- Token-by-token model output. No adapter streams today (see below); the envelope reserves a type for it.
- Designing NATS, Redis, MQTT or Kafka transports, or starting pipelines from a bus. Only the interface and the limits a bus trigger must respect.
- Clients registering their own webhook URLs through the API. Sinks are configured by the operator in `halo.json`.
- Clustering `halo serve`. Several replicas get what the shared state folder already gives them, and no more (see [Several servers](#11-several-servers)).
- Replacing telemetry. Studio's trace keeps reading `telemetry.db` rows; the stream tells it when to update.
- `halo chat` itself. This proposal gives it the input message it needs.

## What exists today

Verified by reading the code on `origin/main` (1.13.0-next.1).

**Runtime events.** `RuntimeEvent` (`src/runtime/runtime.ts`) has 21 variants: `run` (status `start`, `completed`, `halted`, `paused`, `error`, with `owner` on start and `stopped` on a stopped run), `stage` (`start`/`end`, with the stage's `value` on end), `llm` (agent, model, `system`, `prompt`, `output`, cost, tokens), `tool` (`output`, `sent` media), `tool_progress`, `agent_tool` (`args`, `decision`), `retry`, `shadow`, `halt`, `branch`, `loop`, `correction`, `escalate`, `token`, `paused` (`index`, `waitingFor` only), `wallet`, `remote`, `checkpoint` (a file `path`), `budget`, `scope`, `violation`.

- `emit()` rewrites naming fields to display names (`displayEvent`), then calls `config.onEvent` and every in-process listener, synchronously. Within one process, emit order is a total order.
- `stream()` is an in-process `AsyncGenerator` over one run's events, ending with `done` or `error`. It is the only streaming API.
- `token` is emitted once per model call, after it finishes, with the whole answer. Adapters set `stream: false` or pass a request's flag through; nothing emits partial text. So `token` duplicates `llm.output` today.
- `run start` is emitted every time `runTop` is entered: on the first start, and again on every resume and every `continueRun`. Nothing marks it as a resume.
- `paused` is emitted after the snapshot is saved (`executePipeline`), so a client that sees it can answer at once. It does not carry the pause id, the message, or the fan-out branches. Those are in the snapshot (`meta.paused.{id,message,key}`, `branches.{asking,count,waiting,done}`), which `announcePause` reloads to build Slack and log messages.
- An approval's `message` is built from `guard.forLog(agent, args)`, clipped to 2000 characters. Its structured `named` fields (`target`, `args`, `policy`, `agent`) go to `onInterrupt` only; `args` there is **not** passed through `forLog`. The `Pause` class keeps `waitingFor`, `message` and `key`; nothing structured survives to the snapshot.

**What is masked, and where.** There is no masking at `emit()`. Two separate mechanisms apply earlier:

| Mechanism | Applied to | Not applied to |
|---|---|---|
| `envSecrets` (`SecretRegistry`, per runtime): every `Env.X` value a tool declaration resolved, provider API keys, sandbox `secrets:` | Tool results and errors (`unechoed`, around every provider call), LLM HTTP errors, `RemoteAudit` entries | `stage.value`, `run.output`, `run.error` for other failures, `llm.prompt`/`system`, `violation.message`, anything a pipeline or model produced itself |
| `guard.forLog(agent, …)`: the agent's `Redact` and `Block` rules | `llm.output`, `token.text`, `agent_tool.args`, a tool's `output` when an agent chose the call, `shadow.output`, the approval message | `stage.value`, `run.output`, a tool's `output` when the pipeline called it, anything of an agent with no such rules |

`llm.prompt` and `system` are what the model was sent, after `checkInput` applied the agent's `Redact` rules. `RecordedCall` entries (the replay recorder) are documented as unredacted and never become events. Wallet events never hold a value (`WalletEvent`). Each runtime has its own `SecretRegistry`, and `halo serve` creates one runtime per served file, so one file's secrets are not masked in another's events.

**Telemetry.** `SqliteTelemetry` (`.halo/telemetry.db`, `0600`) stores rows for 7 of the 21 variants (`toTelemetryRow`): run, stage, llm, tool, paused, tool_progress, budget. `agent_tool`, `violation`, `retry`, `scope`, `branch`, `loop`, `wallet`, `remote` and the rest are dropped. A payload field over 32,000 characters of JSON is cut to `{truncated, length, preview}`; nothing is masked first. It keeps the newest 100 finished runs. Rows have a global autoincrement `id`.

**`halo serve`.** There is no SSE or WebSocket endpoint: `Bun.serve` has no `websocket` handler, and the only `text/event-stream` code is the MCP client parsing a server's responses (`src/runtime/mcp.ts`).

- `onEvent` writes telemetry, forwards to `options.runtime.onEvent`, calls `announcePause` on `paused`, and nudges the state mirror.
- Auth: `identify` takes `Authorization: Bearer` only, never `?token=`, because URLs end up in logs. With no token and no users, on loopback, every request is the operator. Callers are `operator`, `user:<name>` (with `admin`), and runs are owned by those or `service` / `consumer:<name>`. `runOwner` + `mayAct` gate every `/api/runs/<id>/…` route (404 on GET, 403 otherwise). `telemetry.listRuns` filters by owner for non-admins.
- `foreign` refuses a `Host` outside the allowlist (DNS rebinding) and an `Origin` other than loopback or `publicUrl`. There are no CORS headers anywhere.
- Signed capabilities: approval links are `HMAC(signingKey, "approve:<runId>:<pauseId>")`, connect links use a separate `connect:` label, an expiry and a spent list. A wallet pause can't be answered by a link or a Slack button, only with a token (`walletPause`, `WALLET_LINK`).
- Steering: `POST /api/runs/<id>/stop` (only a running run; a paused one gets 409 "reject it to end it"), `/budget` (running or paused), `/resume`, `/rewind`, `/signal` (body `{event, payload, answer, wait}`: **no `pauseId`**, so it answers whatever pause is current). Links and Slack pass the pause id.
- `notify.webhook` sends `RunCallback` (`run.completed|halted|failed|paused`) with `Halo-Event`, `Halo-Delivery` (a fresh `randomUUID` per event) and `Halo-Signature`. Retries at 2 s, 10 s, 60 s, from memory: lost on restart, no dead letter (documented in `docs/guide/production/serving.md`).
- Several servers: one scheduler per state folder (`scheduler.lock`), paused runs claimed atomically (`FileRunStore.take` renames the file), and `resume` pulls a paused run from the state store if another server paused it during a deploy. The state mirror is "a copy for one server at a time". `halo deploy` for Fly uses `--ha=false`.

**Studio** (`studio/src`): `RunView` polls `GET /api/runs/<id>` (all telemetry rows each time) every 1.5 s while running, 3 s while waiting, 10 s if unfinished; `App` polls `/api/runs?limit=200` every 3 s and `/api/pipelines` every 30 s. The token lives in `sessionStorage` and goes in the `Authorization` header.

**CLI and SDK.** There is no `halo attach`, `--follow`, or `halo chat`, and no HTTP client for `halo serve` in the package. `halo run` runs in-process (its `tracer` and `Progress` read `RuntimeEvent`s); `halo resume <file> <runId>` continues a paused run from the local run store.

**Spike** (Bun 1.4.5, throwaway script on port 7711, not committed):

- A `text/event-stream` response that wrote one event, then nothing for 12 s, was **not** cut by `Bun.serve`'s default 10 s `idleTimeout`, with or without `server.timeout(req, 0)`. Proxies are another matter, so heartbeats stay.
- `Last-Event-ID` arrives as an ordinary request header on a `fetch`-driven SSE request.
- A WebSocket upgrade with `Origin: https://evil.example` was refused with 403 before `server.upgrade`; nothing was opened.
- `new WebSocket(url, ["halo.v1", "halo.ticket.abc"])` delivered both values in `Sec-WebSocket-Protocol`; the server answered `halo.v1` and the client saw `protocol === "halo.v1"`. A ticket can travel there instead of the URL.
- `maxPayloadLength: 65536` closed the connection with 1009 when the client sent 70 KB.
- With `backpressureLimit: 256 KB` and `closeOnBackpressureLimit: false`, flooding a client that never read gave 90 sends accepted, 17 returning `-1` (queued under backpressure) and 3893 returning `0`: **silently dropped**. A slow-consumer policy has to check `send()`'s result; Bun's defaults lose events without saying so.

## Design

### 1. The envelope

One shape, `HaloEvent` (proposed), made by one pure function, `toHaloEvent(e: RuntimeEvent, detail)` (proposed, exported from the package so in-process users of `runtime.stream()` get the same shape). Every transport carries it; the CloudEvents form is a fixed mapping of it.

```json
{
  "specversion": "1.0",
  "id": "6f9696ef-2c1e-4a53-9a43-0b0f6c1d2e3f/42",
  "source": "/pipelines/Triage",
  "subject": "runs/6f9696ef-2c1e-4a53-9a43-0b0f6c1d2e3f",
  "type": "com.halolang.run.paused",
  "time": "2026-12-02T10:04:11.204Z",
  "datacontenttype": "application/json",
  "halorun": "6f9696ef-2c1e-4a53-9a43-0b0f6c1d2e3f",
  "haloseq": 42,
  "haloowner": "user:alice",
  "halodetail": "summary",
  "data": { "pauseId": "…", "waitingFor": "approval", "…": "…" }
}
```

- **`type`** is `com.halolang.` plus a short name (`run.paused`). The short name is what SSE's `event:` line, WebSocket frames, filters and the docs use. The four end-of-run names match `RunCallback.type` today, so `run.completed` means the same thing everywhere.
- **`id`** is `<runId>/<seq>`: unique on its own, the same on every delivery and retry, so it is the idempotency key for every consumer (it replaces today's random `Halo-Delivery`).
- **`source`** is the pipeline (display name), **`subject`** the run, so a bus can route by either.
- **Extensions** (CloudEvents names are lowercase alphanumerics): `halorun`, `haloseq` (per-run sequence, below), `haloowner` (the run's `meta.owner`: `operator`, `user:<name>`, `service`, `consumer:<name>`; the tenant, for packages), `halodetail`, and `halodryrun` when true.
- **`data`** is an allowlist per type (the catalogue). A field not listed for a level is not sent at that level. No envelope field is ever taken from run data except `data`.

### 2. The catalogue

`toHaloEvent` is an exhaustive `switch` on `RuntimeEvent["type"]` with a `never` check, so a new runtime event doesn't compile until it is mapped or listed as not streamed. Every type also carries `pipeline` in `source` and the run in `subject`.

| Type | From | `summary` data | `full` adds |
|---|---|---|---|
| `run.started` | `run` start | `owner?`, `resumed?` (proposed flag: true when `runTop` is entered for a restored run) | |
| `run.completed` / `run.halted` | `run` end | `cost`, `durationMs` | `output` |
| `run.failed` | `run` error, or the server | `reason`: `error` \| `stopped` \| `cancelled` \| `cut_short`, `cost` | `error` |
| `run.paused` | `paused` (enriched, [contract](#contract)) | the pause, its request, its branches | `current` |
| `pause.answered` | the server, on a successful claim | `pauseId`, `by`, `via`, `outcome`: `approved` \| `declined` \| `answered` | `answer` |
| `run.budget` | `budget` | `added`, `budgetAdded`, `spent` | |
| `run.checkpointed` | `checkpoint` | nothing (the file path is not sent) | |
| `stage.started` | `stage` start | `index`, `kind`, `label` | |
| `stage.completed` | `stage` end | `index`, `kind`, `label`, `durationMs` | `value` |
| `gate.closed` | `halt` | `index`, `condition` | |
| `branch.chosen` | `branch` | `index`, `arm`, `condition?` | |
| `loop.repeated` | `loop` | `index`, `to`, `iteration`, `condition` | |
| `llm.completed` | `llm` | `agent`, `model`, `latencyMs`, `cost`, `tokens`, `mocked`, `priced?` | `system`, `prompt`, `output`, `media` (refs) |
| `tool.completed` | `tool` | `tool`, `method`, `latencyMs`, `mocked`, `sent` (refs) | `output` |
| `tool.progress` | `tool_progress` | `tool`, `method`, `progress`, `total?` | `message` |
| `agent.tool` | `agent_tool` | `agent`, `target`, `decision` | `args`, `detail` |
| `call.retried` / `call.corrected` / `model.escalated` | `retry` / `correction` / `escalate` | `target`, `attempt` or `from`/`to`, `delayMs?` | `error` |
| `shadow.completed` | `shadow` | `primary`, `shadow`, `latencyMs`, `failed` | `output`, `error` |
| `policy.violation` | `violation` | `policy`, `rule`, `phase`, `corrected?`, `escalated?` | `message` |
| `scope.entered` | `scope` | `index`, `branch` | `scope` |
| `wallet.used` | `wallet` | `tool`, `method`, `refs`, `outcome`, hosts of `chain` | `chain` URLs, `detail` |
| `remote.called` | `remote` | `tool`, `method`, `host`, `outcome` | the rest of `RemoteAudit` |

Media appear as `MediaRef`s (hash, name, kind); bytes stay behind `GET /api/blobs/<sha256>` and its token.

**Deliberately not streamed:**

- `token`: today it is the finished answer again (`llm.completed` has it at `full`). `llm.delta` is reserved for when an adapter streams.
- `run` with status `paused`: a duplicate of `paused`, emitted after it by `runTop`.
- The `checkpoint` file path, run input arguments, `RecordedCall`s (unredacted by design), media bytes.
- Approval and connect links. They are bearer capabilities; `GET /api/runs/<id>` keeps returning them to the run's owner. A client answers through the API or the WebSocket with the pause id instead.

**Control frames** (not events, not logged, no `id`): `stream.ready` (the head `seq` at subscribe time), `stream.gap` (events from `seq` a to b are no longer kept), `stream.reset` (the client's cursor is ahead of this server's log: refetch the run), `server.stopping`.

### 3. Ids, ordering and the log

**The log.** The server's `onEvent` sink writes each envelope, after masking (section 6), at `full` detail, to `<stateDir>/events.db` (proposed): SQLite in WAL mode, `0600` through `privateFile`, a separate file from `telemetry.db` so it can keep its own retention and Studio's schema stays as it is. Lower detail levels are derived on read by dropping fields, never by re-reading run data.

```sql
CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, seq INTEGER NOT NULL,
  type TEXT NOT NULL, owner TEXT, time INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE (run_id, seq));
```

- **`seq`** is per run, from 1, allocated in the same transaction as the insert (`COALESCE(MAX(seq), 0) + 1` for the run). SQLite's locking makes that correct for several processes on one machine sharing the folder; it is not safe on a network file system, as SQLite isn't.
- **Order**: within a run, `seq` order is emit order, which is a total order within one process (`emit` is synchronous). Branches of a fan-out interleave as they happened. Between runs there is only the log's `id` order, which means nothing across servers.
- **Cursors**: per-run streams use `seq` (`Last-Event-ID: 42`, or `?after=42`). The all-runs stream uses the log's `id` (`Last-Event-ID: g1873`), valid only against the same state folder.
- **Hot path**: an in-memory ring of the last 512 envelopes per active run, so live subscribers don't read SQLite. Subscribers hold a cursor; a new event wakes them; each reads forward from its cursor (the ring, else the table). The log is the only queue, so memory doesn't grow with subscribers.
- **Retention**: runs running or paused are kept whole. Finished runs: the newest 200, and none older than 7 days (`stream.keep` in `halo.json`, proposed). At most 20,000 events per run are stored; after that, events still go live but aren't kept, and a replay over them gets `stream.gap`. One stored event is at most 64 KB (fields cut as in section 6).
- **Resume**: a client reconnects with `Last-Event-ID`. The server replays `seq > n`, then goes live with no gap and no duplicate, because replay and live read the same log. A cursor older than what is kept gets `stream.gap` and then everything kept. A cursor beyond the log's head (a server whose `events.db` came from a state store up to 30 s stale) gets `stream.reset`.
- **Joining a snapshot**: `GET /api/runs/<id>` gains `eventSeq` (proposed): the run's head `seq` when the response was built. A client renders the snapshot and subscribes with `after=eventSeq`, so it neither misses nor double-counts.

### 4. Transports

**SSE** (`text/event-stream`, `Cache-Control: no-store`, `X-Accel-Buffering: no`; `server.timeout(req, 0)`):

```
GET /api/runs/<runId>/events?after=<seq>&detail=summary|full&types=run.*,stage.*
GET /api/events?after=g<id>&detail=summary&types=run.*&pipeline=Triage
```

Each event is `id: <seq>` (or `g<id>`), `event: <short type>`, `data: <envelope JSON>`, and `retry: 2000` once. A comment line (`: hb`) every 15 s, as [mcp.md](mcp.md#8-server-side-streaming-of-long-runs-and-pauses) planned for `/mcp`. A per-run stream ends after `run.completed`, `run.halted` or `run.failed`, and stays open through pauses. `types` takes exact names and `prefix.*`.

**WebSocket** (`GET /api/ws`, subprotocol `halo.v1`; a ticket may come as a second subprotocol `halo.ticket.<ticket>`). JSON text frames only. Client to server, each with a client-chosen `id` the reply echoes:

| Message | Fields | Same checks as |
|---|---|---|
| `subscribe` | `runId` or `all: true`, `after?`, `detail?`, `types?` | `GET …/events` |
| `unsubscribe` | `sub` | |
| `answer` | `runId`, `pauseId` (required), `answer` (word or JSON) or `payload` | `POST …/signal` with `pauseId` |
| `cancel` | `runId`, `reason?` | `POST …/stop`, or `…/cancel` for a paused run (section 7) |
| `budget` | `runId`, `add` | `POST …/budget` |
| `input` | `runId`, `pauseId`, `text` or `payload` | `answer`, for a run waiting at `\|! yield` or `~> listen` only |
| `ping` | | |

Server to client: `event` (`sub`, envelope), the control frames, `ack` (`id`, result such as `{status: "running"}`), `error` (`id`, `code`, `message`, using the REST status's meaning: `NOT_FOUND`, `NOT_YOURS`, `CONFLICT`, `BAD_REQUEST`, `RATE_LIMITED`), `pong`.

**Limits** (all proposed defaults, in `stream` in `halo.json`):

- Inbound frames at most 64 KB (`maxPayloadLength`; 1009 on breach, as the spike showed). An `answer` payload counts against it.
- 20 open streams per caller and 500 per server; a 21st is refused with 429.
- 16 subscriptions per WebSocket. 10 commands per second per connection.
- **Slow consumers**: never dropped silently. A WebSocket whose `send()` returns `0` or whose buffered amount passes 1 MB, or an SSE stream whose `ReadableStream` hasn't drained for 30 s, is closed (WebSocket code 4008 `slow consumer`) with its last delivered `seq` in the reason. The client reconnects from there and catches up from the log.
- On `stop()`, the server sends `server.stopping` and closes every stream, so clients reconnect (to the new process, on a deploy) with their cursor.

### 5. Auth

The stream reuses `identify`, `mayAct` and `foreign`. Nothing about who may see or do what is new.

- **Bearer token** (operator or user) in `Authorization`, as for every `/api` route. Studio, the SDK and the CLI use this; `fetch` can stream SSE with a header, so Studio needs no ticket.
- **Origin and Host**: `foreign(req, url)` runs before an SSE response and before `server.upgrade`. A browser always sends `Origin` on a WebSocket upgrade; one from another site is refused (cross-site WebSocket hijacking, verified in the spike). With no token and no users on loopback, where `identify` lets every request in, this is the only defence, as it is for `/api` today.
- **CORS**: none, as today. `stream.origins` (proposed) may list exact origins that get `Access-Control-Allow-Origin` (never `*`, never credentials) on the two SSE routes only, for a dashboard on another origin using tickets. Off by default.
- **Per run**: `GET /api/runs/<id>/events` and every WebSocket command check `mayAct(caller, runOwner(id))`, answering 404 to a watcher who may not see it, as `GET /api/runs/<id>` does.
- **All runs**: `/api/events` and `subscribe {all: true}` filter each event by `haloowner`: an admin (and the operator) sees every run; a user only runs whose owner is them. `service` runs (webhooks, schedules, watches) are therefore admin-only, as in `/api/runs`.
- **Detail**: `full` needs a Bearer token and `mayAct`. Anyone else gets `summary`, whatever they ask for.

**Stream tickets** (proposed), for what can't send a header: `EventSource`, a browser WebSocket, a phone's web view, a card's deep link.

```
POST /api/stream-tickets   { "runId": "…" | null, "detail": "summary", "answer": "<pauseId>"? }
→ { "ticket": "…", "expiresAt": "…" }
```

- A ticket is `base64url(claims).HMAC(signingKey, "ticket:" + claims)`: the same key as approval links, under its own label, so neither signature can be replayed as the other.
- Claims: the minting caller's `owner` and `admin`, a scope (one run or all runs), the detail (no higher than the minter could have), an optional pause id it may answer, an expiry (60 s to start a stream; a stream once open lives on), and a nonce. Spent nonces are kept in memory until expiry: a ticket opens one stream.
- In SSE, `?ticket=` in the URL. That is the one place a credential is in a URL, so it expires in a minute and works once. In WebSocket, the subprotocol, out of the URL.
- A ticket with `answer` is the stream form of an approval link: it can watch that run and answer that one pause. Like a link, it can't answer a wallet pause (`walletPause`): those need the token.
- Tickets carry the owner they were minted for. Removing a user from `users` doesn't revoke an open stream; restarting the server does. Streams re-check `mayAct` on each command, so commands stop at once.

### 6. Redaction

The rule: **every envelope is masked at one choke point, before it is stored, clipped, filtered or sent.** No transport, sink or detail level sees an unmasked event.

1. **One registry per process.** `RuntimeConfig.secrets?: SecretRegistry` (proposed). `halo serve` passes one shared registry to every runtime it makes (dry-run runtimes too), so a secret one file's tools read is masked in another file's events. It also adds its own: `HALO_SERVE_TOKEN`, each user's token, `notify.secret`, webhook and Slack secrets, and the link-signing key.
2. **Mask in `emit()`.** After `displayEvent`, `emit` replaces the event with `secrets.maskDeep(event)` (keys and values, every nested string) when the registry has entries, before `onEvent` and the listeners. This also masks telemetry, Studio, `halo run`'s tracer and `runtime.stream()`, which today show `stage.value` and `run.output` unmasked.
3. **Mask before clipping, never after.** A 64 KB cut first would split a secret and leave its head unmasked: the wallet red team's attack A, where text was capped before it was masked. For a large string, mask a window of `cap + longest secret` characters, then cut to `cap`, so a secret across the boundary is wholly inside the masked window. Strings under the window are masked whole.
4. **The agent's policies, too.** The enriched `paused` event's `request.args` goes through `guard.forLog(agent, args)` as the message already does. `stage.value` and `run.output` are not an agent's (they are the pipeline's) and stay at `full` only.
5. **Detail by allowlist.** `summary` data has only the fields in the catalogue's `summary` column, checked by a schema test: names, labels, counts, costs, durations, decisions, outcomes. No prompts, outputs, values, arguments or error text, except the pause's `message` and `request` (below).

Why a pause's message and arguments are in `summary`: whoever may answer a pause must see what they're approving. The approval link page shows the message and the run's current value to anyone with the link today. `run.paused` at `summary` gives less than that page (no `current`), and only to someone who may see the run.

What masking doesn't do (as `secret-mask.ts` says): it catches a known value echoed back, not a program that encodes it (base64, reversed, split). It doesn't know secrets the runtime never read: a password a user types into a run's input is ordinary data. That is what `summary` is for.
