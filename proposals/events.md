# The live event stream: watching and steering runs over SSE and WebSocket

| | |
|---|---|
| Status | Draft proposal. Nothing here is built. |
| Date | 2 December 2026 |
| Builds on | `RuntimeEvent`, `HaloRuntime.emit` / `displayEvent` / `stream()` / `stop()` / `extendBudget()` / `resumePaused()` (`src/runtime/runtime.ts`), `SecretRegistry` and `maskDeep` (`src/runtime/secret-mask.ts`), `Guard.forLog` (`src/runtime/policies.ts`), `SqliteTelemetry` (`src/runtime/telemetry.ts`), `signBody` / `SIGNATURE_HEADER` (`src/runtime/signing.ts`), `halo serve`'s `onEvent`, `identify`, `mayAct`, `foreign`, `sign`, `resume`, `callback` and `RunCallback` (`src/serve/server.ts`), Studio's `RunView` polling (`studio/src/RunView.tsx`), [fan-out approvals](fanout-approvals.md) |

This lives outside `docs/` because everything under `docs/` is published to halolang.com.

## Summary

A run under `halo serve` can be seen only by polling. Studio fetches the whole of `GET /api/runs/<id>` every 1.5 seconds while a run works, and the run list every 3 seconds. Nothing outside Studio can watch a run. Only two things say anything unprompted: Slack pause notices, and `notify.webhook`'s four end-of-run callbacks, retried from memory.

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
- `emit` has no `try`: an exception in `onEvent` (serve's `telemetry.handler` is a synchronous `bun:sqlite` insert, with no `busy_timeout` set) propagates into the run at whatever point emitted it.
- On resuming a `yield` or `listen`, `resumePaused` emits the paused stage's `stage` `end` **before** `runTop` emits `run start`. The server learns that a claim succeeded only when `resumePaused` returns, after both. `resumePaused` checks the event and `pauseId` only **after** `take`, and on a mismatch saves the snapshot back: in between, the run looks unpaused, so a stale answer can make a concurrent correct answer or cancel fail with `RUN_NOT_FOUND`.
- `violation`'s `corrected` and `escalated` are set later on `ctx.meta.violations`, not on the emitted copy, so the event never carries them. `retry`, `shadow`, `checkpoint`, `budget` and `violation` have no `pipeline` field; `toHaloEvent` needs the run's pipeline from elsewhere for `source`.
- `paused` is emitted after the snapshot is saved (`executePipeline`), so a client that sees it can answer at once. It does not carry the pause id, the message, or the fan-out branches. Those are in the snapshot (`meta.paused.{id,message,key}`, `branches.{asking,count,waiting,done}`), which `announcePause` reloads to build Slack and log messages.
- An approval's `message` is built from `guard.forLog(agent, args)`, clipped to 2000 characters. Its structured `named` fields (`target`, `args`, `policy`, `agent`) go to `onInterrupt` only; `args` there is **not** passed through `forLog`. The `Pause` class keeps `waitingFor`, `message` and `key`; nothing structured survives to the snapshot.

**What is masked, and where.** There is no masking at `emit()`. Two separate mechanisms apply earlier:

| Mechanism | Applied to | Not applied to |
|---|---|---|
| `envSecrets` (`SecretRegistry`, per runtime): every `Env.X` value a tool declaration resolved, provider API keys, sandbox `secrets:` | Tool results and errors (`unechoed`, around every provider call), LLM HTTP errors, `RemoteAudit` entries | `stage.value`, `run.output`, `run.error` for other failures, `llm.prompt`/`system`, `violation.message`, anything a pipeline or model produced itself |
| `guard.forLog(agent, …)`: the agent's `Redact` and `Block` rules | `llm.output`, `token.text`, `agent_tool.args`, a tool's `output` when an agent chose the call, `shadow.output`, the approval message | `stage.value`, `run.output`, a tool's `output` when the pipeline called it, anything of an agent with no such rules |

`llm.prompt` and `system` are what the model was sent, after `checkInput` applied the agent's `Redact` rules. `RecordedCall` entries (the replay recorder) are documented as unredacted and never become events. `SecretRegistry.add` keeps only values `envSecretWorthMasking` accepts: 8 characters or more, and not a plain URL, host name, path, number or lowercase word unless the variable's name says secret. Serve accepts a user token of any length, so a 6-character one would not be masked (checked in a throwaway script). `maskDeep` copies plain objects and arrays only: a class instance (a `URL` with a password in it, say) or a null-prototype object passes through unmasked, and `JSON.stringify` then writes it out (checked). Wallet events never hold a value (`WalletEvent`). Each runtime has its own `SecretRegistry`, and `halo serve` creates one runtime per served file, so one file's secrets are not masked in another's events.

**Telemetry.** `SqliteTelemetry` (`.halo/telemetry.db`, `0600`) stores rows for 7 of the 21 variants (`toTelemetryRow`): run, stage, llm, tool, paused, tool_progress, budget. `agent_tool`, `violation`, `retry`, `scope`, `branch`, `loop`, `wallet`, `remote` and the rest are dropped. A payload field over 32,000 characters of JSON is cut to `{truncated, length, preview}`; nothing is masked first. It keeps the newest 100 finished runs. Rows have a global autoincrement `id`.

**`halo serve`.** There is no SSE or WebSocket endpoint: `Bun.serve` has no `websocket` handler, and the only `text/event-stream` code is the MCP client parsing a server's responses (`src/runtime/mcp.ts`).

- `onEvent` writes telemetry, forwards to `options.runtime.onEvent`, calls `announcePause` on `paused`, and nudges the state mirror.
- Auth: `identify` takes `Authorization: Bearer` only, never `?token=`, because URLs end up in logs. With no token and no users, on loopback, every request is the operator. Callers are `operator`, `user:<name>` (with `admin`), and runs are owned by those or `service` / `consumer:<name>`. `runOwner` + `mayAct` gate every `/api/runs/<id>/…` route (404 on GET, 403 otherwise). `telemetry.listRuns` filters by owner for non-admins.
- `foreign` refuses a `Host` outside the allowlist (DNS rebinding) and an `Origin` other than loopback or `publicUrl`. There are no CORS headers anywhere. "Loopback" means `http(s)://localhost`, `127.0.0.1` or `[::1]` on **any port**: checked against a real `startServer`, `Origin: http://localhost:3000` and `http://127.0.0.1:8080` get 200 on `GET /api/runs`, while `https://evil.example` and `null` get 403. For `/api` that is safe only because of CORS: another local page (a dev server, a local web app) can't read a response, or send a JSON POST past the preflight nobody answers. A WebSocket upgrade has no CORS, so the same rule would let any local page in (threat row 19).
- Under `halo serve --package`, `packageRequest` answers `/api/*` before `identify`, and refuses a consumer key on anything but the hosted pipelines (403).
- Signed capabilities: approval links are `HMAC(signingKey, "approve:<runId>:<pauseId>")`, connect links use a separate `connect:` label, an expiry and a spent list. A wallet pause is refused on the link's page and its POST (`walletPause`, `WALLET_LINK`), but **not** on a Slack button: `slackAction` goes from the signature check to `resume` without calling `walletPause`, and `announcePause` puts Approve / Reject on every pause with an id. `docs/stdlib/wallet.md` says otherwise. (Read, not run; cards.md found the same and its step 0 tests it.) The signing key is the serve token itself when there is one, else `<stateDir>/serve-secret`; a link's MAC is cut to 32 hex characters.
- Steering: `POST /api/runs/<id>/stop` (only a running run; a paused one gets 409 "reject it to end it"), `/budget` (running or paused), `/resume`, `/rewind`, `/signal` (body `{event, payload, answer, wait}`: **no `pauseId`**, so it answers whatever pause is current; an empty body approves, `APPROVED`). Links and Slack pass the pause id. Slack writes `by` and `via: "slack"` into the answer's payload; an API caller's payload can carry its own `by` and `via`, and nothing strips them. `/budget` on a paused run does `runStore.load`, adds to `meta.budgetAdded`, then `runStore.save`, outside `take`: an answer can claim and continue the run in between, and the save then writes the paused snapshot back. Reproduced with two `FileRunStore`s on one folder in a throwaway script: the same pause could be claimed a second time (threat row 23).
- `notify.webhook` sends `RunCallback` (`run.completed|halted|failed|paused`) with `Halo-Event`, `Halo-Delivery` (a fresh `randomUUID` per event) and `Halo-Signature` (`signBody`: HMAC over `<t>.<body>`, nothing else). A `run.paused` callback carries the bearer `approveUrl`; `output` and `error` come from `RunResult`, unmasked. Deliveries use `fetch`'s default `redirect: "follow"`. Retries at 2 s, 10 s, 60 s, from memory: lost on restart, no dead letter (documented in `docs/guide/production/serving.md`).
- Several servers: one scheduler per state folder (`scheduler.lock`), paused runs claimed atomically (`FileRunStore.take` renames the file), and `resume` pulls a paused run from the state store if another server paused it during a deploy. The state mirror is "a copy for one server at a time", and copies every `*.db` in the folder at most every `state.every` (30 s), so an `events.db` there would go to the store too. `halo deploy` for Fly uses `--ha=false`.

**Studio** (`studio/src`): `RunView` polls `GET /api/runs/<id>` (all telemetry rows each time) every 1.5 s while running, 3 s while waiting, 10 s if unfinished; `App` polls `/api/runs?limit=200` every 3 s and `/api/pipelines` every 30 s. The token lives in `sessionStorage` and goes in the `Authorization` header. `halo serve` has no TLS of its own, so a browser reaches it over HTTP/1.1, where it allows six connections per origin, across all of that origin's tabs.

**CLI and SDK.** There is no `halo attach`, `--follow`, or `halo chat`, and no HTTP client for `halo serve` in the package. `halo run` runs in-process (its `tracer` and `Progress` read `RuntimeEvent`s); `halo resume <file> <runId>` continues a paused run from the local run store.

**Spike** (Bun 1.4.5, throwaway script on port 7711, not committed):

- A `text/event-stream` response that wrote one event, then nothing for 12 s, **was** cut by `Bun.serve`'s default 10 s `idleTimeout` (`ECONNRESET`; Bun logs "timed out a request after 10 seconds") when it was the only request in flight, on a fresh connection or a reused one. With `server.timeout(req, 0)` it survived. (Corrected in review: the first draft said it survived either way. Re-run on Bun 1.4.5 with a `ReadableStream`, a direct stream and an async generator; probed while other requests were open, none was cut, which is probably how the first spike missed it.) So `server.timeout(req, 0)` is required on every stream: a 15 s heartbeat alone is longer than the 10 s timeout. Proxies are another matter, so heartbeats stay.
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
| `run.paused` | `paused` (enriched, [contract](#contract)) | the pause, its request, its branches | `current` (also sent to a ticket that may answer the pause) |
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
- Claims: the minting caller's `owner` and `admin`, a scope (one run or all runs), the detail (no higher than the minter could have), an optional pause id it may answer, an expiry (60 s to start a stream; a stream once open lives on), and a nonce. Spent nonces are kept in memory until expiry: a ticket opens one stream. Its `answer` right is separate and is used up by the pause itself, since `take` lets a pause be answered once.
- In SSE, `?ticket=` in the URL. That is the one place a credential is in a URL, so it expires in a minute and works once. In WebSocket, the subprotocol, out of the URL. On `POST …/signal`, a `Halo-Ticket` header (a header a page can't send cross-site without CORS).
- A ticket with `answer` is the stream form of an approval link: it can watch that run and answer that one pause. Like a link, it can't answer a wallet pause (`walletPause`): those need the token.
- Tickets carry the owner they were minted for. Removing a user from `users` takes a restart (the list is read at start), which closes every stream. Every command re-checks `mayAct` against the run's owner, as the REST routes do, rather than trusting what the stream was opened with.

### 6. Redaction

The rule: **every envelope is masked at one choke point, before it is stored, clipped, filtered or sent.** No transport, sink or detail level sees an unmasked event.

1. **One registry per process.** `RuntimeConfig.secrets?: SecretRegistry` (proposed). `halo serve` passes one shared registry to every runtime it makes (dry-run runtimes too), so a secret one file's tools read is masked in another file's events. It also adds its own: `HALO_SERVE_TOKEN`, each user's token, `notify.secret`, webhook and Slack secrets, and the link-signing key.
2. **Mask in `emit()`.** After `displayEvent`, `emit` replaces the event with `secrets.maskDeep(event)` (keys and values, every nested string) when the registry has entries, before `onEvent` and the listeners. This also masks telemetry, Studio, `halo run`'s tracer and `runtime.stream()`, which today show `stage.value` and `run.output` unmasked. `maskDeep` walks plain objects and arrays only; event values are plain JSON today, and the canary test (threat row 5) is what catches a class instance slipping through later.
3. **Mask before clipping, never after.** Because `emit` masks every string whole, every later cut (telemetry's 32,000 characters, the log's 64 KB) cuts text that is already masked. What must never happen is an optimisation that cuts first to save masking a huge value: that splits a secret and leaves its head unmasked, the wallet red team's attack A (text capped before it was masked). The one allowed shortcut, for strings over 1 MB: mask a window of `cap + longest secret` characters, then cut to `cap`, so a secret across the boundary is wholly inside the masked window.
4. **The agent's policies, too.** The enriched `paused` event's `request.args` goes through `guard.forLog(agent, args)` as the message already does. `stage.value` and `run.output` are not an agent's (they are the pipeline's) and stay at `full` only.
5. **Detail by allowlist.** `summary` data has only the fields in the catalogue's `summary` column, checked by a schema test: names, labels, counts, costs, durations, decisions, outcomes. No prompts, outputs, values, arguments or error text, except the pause's `message` and `request` (below).

Why a pause's message and arguments are in `summary`: whoever may answer a pause must see what they're approving. The approval link page shows the message and the run's current value to anyone with the link today. `run.paused` at `summary` gives less than that page (no `current`), and only to someone who may see the run.

What masking doesn't do (as `secret-mask.ts` says): it catches a known value echoed back, not a program that encodes it (base64, reversed, split). It doesn't know secrets the runtime never read: a password a user types into a run's input is ordinary data. That is what `summary` is for.

### 7. Steering: answer, cancel, budget, input

Every command is a call the REST API already has, or one added here to both.

- **Answer.** On the stream, `pauseId` is required: a client answers the pause it showed, never a later one it hasn't seen (the guarantee signed links and Slack buttons already have). `POST /api/runs/<id>/signal` gains an optional `pauseId` (proposed) with the same meaning, so cards can be exact over REST too. A successful claim emits `pause.answered` with `by` (the caller's owner, `link`, or `slack:<user>`) and `via` (`api`, `stream`, `link`, `slack`), so watchers see who answered. A refused one (already answered, wrong pause) is a `CONFLICT` error to that client and no event.
- **Fan-out pauses.** As [fanout-approvals.md](fanout-approvals.md) built it, a run waiting on several branches asks about one at a time (the lowest index). Each answer gives `pause.answered`, then either the next `run.paused` (a new `pauseId`, `branches.asking` moved on) or the stage's progress. A client treats each `run.paused` as replacing the previous one for that run. Answering a branch by index stays in that proposal's Not yet; `branches.waiting` lists them so a client can show the queue.
- **Cancel a running run**: `rt.stop(runId, reason)`, as `POST …/stop` does: the stage in flight is aborted (every branch of a fan-out with it), the run fails with `stopped`, and with `@checkpoint` it can be resumed. `run.failed` says `reason: "stopped"`.
- **Cancel a paused run** (new: today `/stop` answers 409 "reject it to end it", and rejecting an approval only tells the model no). `POST /api/runs/<id>/cancel` and the `cancel` message call `runtime.cancelPaused(runId, reason)` (proposed): `runStore.take` claims the snapshot, so a cancel and an answer race exactly as two answers do today and one wins; `runStore.finished`; the run's paused Docker snapshots (`snap.sandboxes`, pinned by `suspendRemoteSessions`) are removed through a new `discardSnapshots` (proposed; there is no such function today); `run` error with `stopped: true` is emitted, so telemetry and Studio show it ended; `run.failed` with `reason: "cancelled"`. Finished branches of a fan-out pause are dropped with the snapshot. The `@checkpoint` file stays, as after a stop, so `/resume` can start again from the last checkpoint.
- **Budget**: `extendBudget` for a running run, the snapshot's `budgetAdded` for a paused one. Unlike `/budget` today (load, then save, outside `take`; see What exists today), the paused case claims the snapshot with `take`, adds, and saves it back, so it can't write back a pause that an answer has already claimed. Both emit `run.budget` (the paused case emits nothing today; the server adds it).
- **Input** (for `halo chat`): a run waiting at `|! yield` (`waitingFor: "yield"`) or `~> listen(T)` (`waitingFor: T`) takes `{text}` as `answerToEvent(text)` or `{payload}` as is, by `resumePaused` with that event and the pause id. It is refused for approvals and connections, so typed chat can't approve a tool call by saying "yes". A chat is then: start a `@thread` pipeline that yields for each turn, follow it, and send `input` on each `run.paused`.

Only the process running a run can stop it or raise a live budget, as today (`runningIn`); another server answers 409 `CONFLICT` "not running on this server". Answers and cancels of paused runs work on any server sharing the run store, because `take` is atomic across processes.

### 8. Clients

**SDK.** `halo/client` (proposed export path), with no `node:*` imports so it runs in browsers, React Native and Workers:

```ts
const halo = new HaloClient({ url: "https://halo.example.com", token: process.env.HALO_SERVE_TOKEN });
const { runId } = await halo.start("Triage", { ticket: 42 });
for await (const e of halo.events(runId, { detail: "summary" })) {
  if (e.type === "run.paused") await halo.answer(runId, e.data.pauseId, "approve");
}
```

`events()` streams SSE over `fetch` with the header, reconnects with backoff (honouring `retry:`), resumes from the last `seq`, surfaces `stream.gap` and `stream.reset` as typed events, and ends after the run's last event. `HaloClient.socket()` gives the WebSocket form; `ticket()` mints one. `toHaloEvent` and the `HaloEvent` types come from the main package, for in-process use with `runtime.stream()`.

**CLI** (proposed):

- `halo attach <runId> --server <url>` (token from `HALO_SERVE_TOKEN`) follows a served run with `halo run`'s progress line and trace, and in a terminal asks the pause's question with the prompt `halo run` uses, answering with its `pauseId`. Ctrl-C detaches; `--cancel` on Ctrl-C cancels.
- `halo run <file> --server <url> --follow` starts the run there and attaches.
- `halo run --events ndjson` writes the envelopes of a local run to stdout, one per line, for piping into other tools.

**Studio.** `RunView` loads `GET /api/runs/<id>` once, then streams `/api/runs/<id>/events?after=<eventSeq>&detail=full` with the token header, and adds each event to its trace. The trace builder (`studio/src/trace.ts`) reads telemetry rows, so the stream's events are turned into the same rows by a shared mapper. On `stream.gap` or `stream.reset` it reloads the snapshot. `App` subscribes to `/api/events?types=run.*` for the run list and keeps a 30 s poll as a backstop. If the stream answers 404 (an older server), Studio keeps polling as today.

### 9. Webhooks out

The first egress sink. It reads from the log, so it gets durability, ordering and stable ids for free.

```json
"stream": { "sinks": [ { "name": "app", "url": "https://app.example.com/halo/events", "secret": "Env.HALO_SINK_SECRET",
  "types": ["run.*", "pause.*"], "detail": "summary", "mode": "binary" } ] }
```

- **Format**: CloudEvents HTTP binding. `binary` mode: `ce-id`, `ce-type`, `ce-source`, `ce-subject`, `ce-time`, `ce-specversion`, the extensions as `ce-halorun` and so on, and the body is `data`. `structured` mode: `Content-Type: application/cloudevents+json` and the whole envelope. Plus `Halo-Signature` (`signBody`, unchanged), `Halo-Event` (short type) and `Halo-Delivery` (the CloudEvents id).
- **Outbox**: each sink keeps a cursor (the log `id` it has delivered up to) in `events.db`. Events are delivered in order **per run**, concurrently across runs (4 runs at a time per sink). A retry blocks only its own run's later events.
- **Retries**: on a 5xx, 408, 429 or no answer in 15 s, as `callback` does today, then at 2 s, 10 s, 1 min, 10 min, 1 h, 6 h. Other 4xx are not retried. Each try is signed afresh, so a late one isn't stale.
- **Dead letter**: after the last try the event goes to a `dead_letters` table with the last error. `GET /api/sinks/<name>/dead` lists them and `POST /api/sinks/<name>/dead/replay` sends them again (admin only). The sink then moves on, so one bad event can't stall a run's stream forever.
- **Restart**: the cursor survives, so undelivered events are sent after a restart, which today's callbacks lose.
- **Idempotency**: receivers deduplicate on `ce-id`; it is the same on every try and every restart.
- The URL is the operator's, in `halo.json`; the API can't add sinks, so there is no SSRF through them.

`notify.webhook` keeps its documented `RunCallback` body. A later step can deliver it through the same outbox (same body, now durable), with `Halo-Delivery` becoming the stable id.

### 10. The transport interface, and bounding triggers

A future NATS, Redis Streams or MQTT adapter implements this (proposed), and Halo uses it only for what its capabilities allow:

```ts
interface EventTransport {
  readonly name: string;
  readonly capabilities: {
    durable: boolean;                                  // survives the broker restarting
    ordered: "none" | "per-subject" | "total";
    ack: boolean;                                      // a consumer acknowledges, else redelivery
    replay: boolean;                                   // a subscriber can start from a past position
    request: boolean;                                  // request/reply
    maxBytes: number;                                  // the largest message it carries
  };
  publish(event: HaloEvent): Promise<void>;
  subscribe?(filter: { types?: string[]; subjects?: string[]; after?: string },
    handler: (event: HaloEvent, ack: () => Promise<void>) => Promise<void>): Promise<{ close(): Promise<void> }>;
  request?(subject: string, body: unknown, options: { timeoutMs: number }): Promise<unknown>;
  close(): Promise<void>;
}
```

- **Egress** (publish) needs nothing: a sink is fed from the log, in order per run, as webhooks are. `halo serve` warns at start about a sink on a transport without `per-subject` ordering, since `run.paused` before `stage.completed` would mislead a consumer.
- **Commands over a bus** (answer, cancel through `request`) need `request` and an authenticated principal per message. Not designed here; a bus is not a way around `mayAct`.
- **Ingress triggers** (a bus starting pipelines) need `ack`. When they come, they must be bounded like this: dedupe on the CloudEvents `source` + `id` through `startOnce`'s idempotency slot; `concurrency` per trigger (like schedules' `overlap`); a token-bucket `rate`; a daily spend cap per trigger on top of each agent's `MaxSpend`; owner `service`. And loop protection: a run started by an event records the event's causation depth, events it publishes carry `halodepth` + 1, and a trigger refuses depth over 8, so a pipeline that publishes to what it consumes stops instead of storming. `System.Publish` (`onSystemEvent`) is the obvious producer and gets the same depth.

The WebSocket and SSE servers are not transports in this sense: they are views onto the log, with Halo's auth.

### 11. Several servers

| Setup | Supported |
|---|---|
| One `halo serve` per state folder | Everything |
| A deploy overlap with a state store (old and new server briefly together) | Streams to the old server end with `server.stopping`; clients reconnect to the new one. Its `events.db` may be up to 30 s behind (`state.every`), so a cursor ahead of it gets `stream.reset`, and the client reloads the run. Events the old server logged in that window can be lost from the log (the run's state is not) |
| Several servers on one machine sharing the state folder (the case `scheduler.lock` handles) | Each writes to the shared `events.db`; `seq` stays correct. A server tails the table (every 250 ms) for runs it isn't running, so a client sees a run wherever it runs. Answers and cancels of paused runs work anywhere; stop and live budget only where the run is running |
| Several machines, each its own folder | Each streams only its own runs. A run started on A isn't visible on B. Use sticky routing by run, or wait for a shared transport |
| `events.db` on a network file system | Not supported (SQLite locking) |

One-use tickets are spent per process, so with several servers a ticket could open one stream on each within its minute. That is accepted; tickets are short and scoped.

## Contract

What other proposals (cards, guard, learn-policy) and clients may rely on. Names marked proposed in the design are fixed here.

**Endpoints**

| Method and path | Auth | Purpose |
|---|---|---|
| `GET /api/runs/<id>/events` | token or ticket | SSE for one run; `after`, `detail`, `types`, `Last-Event-ID` |
| `GET /api/events` | token or ticket | SSE for every run the caller may see; `after=g<id>`, `types`, `pipeline` |
| `GET /api/ws` | token or ticket | WebSocket, subprotocol `halo.v1` |
| `POST /api/stream-tickets` | token | Mint a ticket: `{runId?, detail?, answer?}` |
| `POST /api/runs/<id>/signal` | token, or a ticket with `answer` in `Halo-Ticket` | Existing; gains `pauseId` (required with a ticket) |
| `POST /api/runs/<id>/cancel` | token | Cancel a paused run |
| `GET /api/runs/<id>` | token | Existing; gains `eventSeq` |
| `GET /api/sinks/<name>/dead`, `POST …/dead/replay` | admin token | Dead letters |

**`run.paused` data** (what a decision card renders):

```ts
{
  pauseId: string;                       // answer with this; a new id for every pause
  waitingFor: string;                    // "approval" | "yield" | "connect:<Name>" | a listen target
  kind: "approval" | "input" | "connect" | "listen";
  message?: string;                      // the question, as the approval page shows it (forLog'd, masked, max 2000)
  stage: { index: number; label: string };
  request?: { agent: string; target: string; policy: string; args: unknown };   // approval of a tool call; args forLog'd + masked, max 4 KB
  wallet?: true;                         // answerable only with a token, never a ticket or link
  choices: Array<"approve" | "reject" | "custom">;   // what the approval page offers
  branches?: { kind: "fanout" | "each" | "branch"; arm?: number; count?: number; asking?: number; waiting?: number[]; done?: number[] };
  pauses: number;                        // how many times this run has paused, this one included
  cost: number;                          // spent so far (meta.cost)
  current?: unknown;                     // full detail, or a ticket that may answer this pause: the value the approval page shows
}
```

The runtime's `paused` event gains `pauseId`, `message` and `branches`; `Pause` and `meta.paused` gain `request` (built in `ask` from `named`, with `args` through `forLog`), so `GET /api/runs/<id>`, the approval page and the event say the same thing. A pause does not expire; `run.failed` with `reason: "cancelled"` or the next `pause.answered` ends it.

**`pause.answered` data**: `{ pauseId, by, via, outcome }` at `summary` (`outcome` from the payload's `approved`: `approved`, `declined`, or `answered` for a yield or listen), plus `answer` at `full`. learn-policy can read approvals and declines from this and `agent.tool`.

**`policy.violation`** and **`agent.tool`** are where guard's decisions show; a new guard event is a new `RuntimeEvent` variant, which then can't compile until the catalogue maps it.

**Close codes**: 4001 unauthenticated, 4003 not allowed, 4008 slow consumer (reason: last `seq`), 4009 too many streams, 4010 server stopping; 1009 frame too large.

## Threat model

Each row is a test, written to succeed as an attack against the first build of its step, then to fail.

| | Attack | Stopped by | What's left | Test |
|---|---|---|---|---|
| 1 | A page on another site opens a WebSocket to `127.0.0.1` serve with no token (cross-site WebSocket hijacking) and answers pauses | `foreign()` before `server.upgrade`: browsers always send `Origin` | A local non-browser process, as for `/api` today | Upgrade with `Origin: https://evil.example` answers 403 and no socket opens; with no token configured too |
| 2 | DNS rebinding to read the SSE stream | The `Host` allowlist in `foreign()` | | `Host: evil.example` on both SSE routes and `/api/ws` gives 403 |
| 3 | The token leaks through a URL in a proxy log | Streams take the token only in a header; tickets in URLs expire in 60 s and open one stream; WebSocket tickets go in the subprotocol | A ticket in an access log for its minute, usable once | `?token=` is ignored (401); a ticket's second use is 401; an expired one is 401 |
| 4 | User A watches B's run, or sees it in the all-runs stream | `mayAct` per run (404); `haloowner` filter per event | Admins see everything, by design | Two users, two runs: A's per-run stream of B's run is 404; A's `/api/events` carries no B event, replay included |
| 5 | A tool echoes a secret and it reaches a watcher, the log, or a sink | `maskDeep` in `emit()` with one registry per process, before storage and clipping | Encoded or transformed values; values never registered | A canary `Env.X` echoed by a fake provider into every field of every event type; its bytes appear nowhere in SSE bytes, WebSocket frames, `events.db`, `telemetry.db`, sink bodies or dead letters |
| 6 | A secret split by the 64 KB cut leaves its head unmasked (wallet attack A) | `emit` masks every string whole before anything cuts; the over-1 MB shortcut masks `cap + longest secret` first | | A canary placed across the boundary at every offset from `cap - len` to `cap` never appears, in whole or as its first `len - 1` characters |
| 7 | File A's secret appears in file B's events (one runtime per file) | The shared `SecretRegistry` | | Serve two files; A's tool reads `Env.K`; B's stage value contains K's value; B's events show `[secret K]` |
| 8 | A ticket holder (a card, a phone) reads prompts and outputs | Tickets are `summary` unless minted `full` by a token that may; `summary` is an allowlist | A pause's `message`, `request.args` and `current`, which the approval link shows today | Schema test: every `summary` event has only allowlisted keys; a ticket asking for `full` from a `summary` minter gets `summary` |
| 9 | A stale client answers a later pause it never showed | `pauseId` required on the stream; optional on REST | REST callers that omit it, as today | Answer with the previous `pauseId` after a fan-out moved on: `CONFLICT`, run unchanged |
| 10 | A ticket answers a wallet pause | `walletPause` check on every answer path | | A ticket with `answer` on a `wallet:` pause gets 403 |
| 11 | A ticket is replayed as an approval signature, or the reverse | Domain-separated HMAC labels (`ticket:`, `approve:`, `connect:`) | Compromise of the signing key (as for links) | Each signature presented as the others is refused |
| 12 | A cancel and an answer race | `runStore.take` is atomic | | Concurrent cancel and answer, 100 times, across two runtimes on one `FileRunStore`: exactly one wins each time |
| 13 | A slow or stalled reader exhausts memory, or silently misses events | Cursors over one log; close with 4008 and the last `seq`; `send()` results checked | | A client that never reads: the server's memory stays flat, the socket closes with 4008, and a reconnect from the reason's `seq` has every event |
| 14 | Connection or frame flooding | 20 streams per caller, 500 per server, 64 KB frames, 10 commands/s | A token holder can still use their share | The 21st stream gets 429/4009; a 70 KB frame closes with 1009 |
| 15 | Someone forges or replays a webhook to the app | `Halo-Signature` with a timestamp; stable `ce-id` for dedupe | The receiver must check both | `verifySignature` round trip; a retried delivery has the same `ce-id` and a fresh signature |
| 16 | A webhook endpoint that fails forever stalls a run's events | Dead letter after the last try; per-run, not global, blocking | | A sink answering 500: after the schedule, the event is dead-lettered and the run's next event is delivered |
| 17 | A bus event storm, or a pipeline triggering itself | Dedupe, concurrency, rate, spend cap, causation depth (section 10) | Designed only; nothing starts runs from a bus yet | When ingress ships: a self-publishing pipeline stops at depth 8 |
| 18 | Someone on the machine reads `events.db` | `privateFile` (`0600`) in a `0700` state folder, as telemetry | Anyone who can read the state folder can already read paused runs | File modes after first write |

## Rollout

Each step ships alone and is useful alone.

1. **Mask at emit** (about 150 lines). `RuntimeConfig.secrets`, `maskDeep` in `emit()`, one registry in `halo serve` with its own tokens added. Telemetry, Studio and `halo run` stop showing echoed secrets in stage values and outputs. A visible change: such a value now reads `[secret NAME]` in Studio and in `runtime.stream()` events. What a run returns (`RunResult.output`, the API's `output`) is not masked, as today; only events are. Tests: rows 5 (telemetry and tracer only), 7.
2. **Envelope and enriched pauses** (about 300). `toHaloEvent` with the exhaustive switch, the catalogue, detail levels, mask-then-clip; `paused` with `pauseId`, `message`, `branches`; `Pause.request` and `meta.paused.request`; `run.started.resumed`; exported for `runtime.stream()` users; `halo run --events ndjson`. Tests: row 6, row 8's schema test, the exhaustiveness check, a fan-out pause's events.
3. **The log and SSE** (about 450). `events.db`, `seq`, retention, `eventSeq` on `GET /api/runs/<id>`, both SSE routes with the token, `Last-Event-ID`, heartbeats, the slow-consumer rule, `server.stopping`. Tests: rows 1 to 4, 13, 14 (streams), 18; replay-then-live has no gap or duplicate under a run emitting while the client reconnects.
4. **Studio on the stream** (about 250). `RunView` and the run list, with polling as the fallback. Tests: the shared event-to-row mapper gives the rows `toTelemetryRow` gives, for a recorded run; Studio's build.
5. **Commands and tickets** (about 350). `pauseId` on `/signal`, `pause.answered`, `/cancel` with `cancelPaused` and `discardSnapshots`, `run.budget` for paused runs, `/api/stream-tickets`. Tests: rows 3, 9 to 12.
6. **WebSocket** (about 300). `/api/ws`, the messages, limits, close codes, `input`. Tests: row 1 for upgrades, 13 and 14 for sockets; `input` refused for an approval.
7. **Clients** (about 450). `halo/client`, `halo attach`, `halo run --server --follow`. Tests: the client against a real `startServer` on a random port, through a forced disconnect; `halo attach` answering a pause in a pseudo-terminal.
8. **Webhooks out** (about 400). Sinks, outbox cursors, retries, dead letters, both CloudEvents modes. Tests: rows 15, 16; delivery after a restart; per-run order with one run's sink failing.
9. **The transport interface** (about 120). Types, an in-memory transport for tests, sinks able to target one. Tests: the in-memory transport receives a run's events in order.

Each step adds its `halo.json` keys (`stream.keep`, `stream.origins`, `stream.sinks`) to config validation, and its routes to `docs/guide/production/serving.md`, when it ships.

## Testing plan

- **Offline throughout**: every test uses mocks (`--mock`, `mockAll`) and `startServer` on port 0, like the existing serve tests. No network beyond loopback.
- **Exhaustiveness**: a type-level test that `toHaloEvent`'s switch covers every `RuntimeEvent["type"]`, and a runtime test that runs a pipeline exercising each variant (stage, llm, tool, progress, agent tool calls in all five decisions, retry, shadow, halt, branch, loop, correction, escalate, pause, wallet with a fake browser, remote with a fake SSH, checkpoint, budget, scope, violation) and checks each produced a mapped event or was listed as not streamed.
- **The canary suite** (rows 5 to 7) is one parameterised test: the canary is echoed by a tool, returned by a model mock, put in a stage value, a pipeline output, an error, a progress message and a policy message, and searched for in every byte any sink receives. It runs at both detail levels and both transports.
- **Ordering and resume**: a property test that disconnects a client at random points of a run with a fan-out and checks the events it ends up with equal the log, once each, in `seq` order.
- **Concurrency**: cancel against answer, two answers against each other, and two servers sharing a state folder, each test repeated to shake out races.
- **Backpressure**: a raw socket client that stops reading; memory measured before and after.
- **Not run by default**: a soak test with 500 streams and a long run, kept out of `bun test` like other slow tests.

## Open questions

- **Should `events.db` replace `telemetry.db`?** The log has every event, masked, with cursors. Studio's trace could be built from it, and telemetry derived or dropped. Recommendation: not in this work. Ship the stream beside telemetry, then measure, then decide; the shared mapper in step 4 is the bridge.
- **Should `summary` include the pause's `current` value for everyone who may see the run?** The approval page shows it to whoever holds the link. Recommendation: only to those who may answer (full detail, or a ticket with `answer`); watchers get the message and request.
- **`run.failed` with a `reason`, or `run.stopped` and `run.cancelled` as their own types?** Separate types are easier to filter. Recommendation: keep `run.failed` + `reason`, because `notify.webhook` already sends `run.failed` for stopped runs and receivers handle it.
- **Reverse-DNS types.** CloudEvents says `type` should be prefixed with a reverse-DNS name. Recommendation: `com.halolang.` in CloudEvents form, short names everywhere else, as designed. The alternative, short names in CloudEvents too, saves bytes but breaks the convention brokers expect.
- **Should tickets be single-use across servers?** It needs shared state (the spent list in the state folder, like `connect/used.json`). Recommendation: per process now; move it to the folder if several servers on one folder becomes common.
- **Should the log keep `full` or `summary`?** Keeping `full` lets a token holder replay prompts and outputs, and means `events.db` holds what telemetry holds today. Recommendation: `full`, masked, `0600`, with `stream.keep.detail: "summary"` (proposed) for operators who want the log to hold less.
- **Should an API caller be able to register a sink?** Useful for SaaS integrations, but it is SSRF and per-owner filtering on the egress path. Recommendation: no, until sinks have owners and use `discoveryGuard`'s private-address checks.

## Not yet

- **Token streaming.** `llm.delta` needs adapters that stream and a decision on how output policies (`Block`, `Redact` over the whole answer) apply to partial text. Probably: deltas only for agents with no output rules, at `full` only.
- **Answering a fan-out branch by index**, and batch answers (from [fanout-approvals.md](fanout-approvals.md)).
- **NATS, Redis, MQTT transports, and ingress triggers.** Only the interface and the bounds are here.
- **A shared log across machines.** Several servers on separate folders see only their own runs.
- **Cloud sandboxes of a cancelled paused run.** `suspendRemoteSessions` leaves E2B and Daytona sandboxes up during a pause; a cancel from another process can't reach them, and they run until their own timeout.
- **Revoking a ticket** before its minute is up. Short expiry is the only revocation.
- **The `/mcp` endpoint's own streaming** ([mcp.md section 8](mcp.md#8-server-side-streaming-of-long-runs-and-pauses)) could reuse the log's `seq` for its `Last-Event-ID`; left to that proposal.
- **`halo chat`**, which needs only `input` from this proposal and a pipeline shape for chats.
