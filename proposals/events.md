# The live event stream: watching and steering runs over SSE and WebSocket

| | |
|---|---|
| Status | Draft proposal, reviewed (security and distributed systems, 2 December 2026; see [Review: claims checked](#review-claims-checked)). Nothing here is built. |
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

Three rules carry the design. Every event is masked **before** anything stores, clips or sends it: at `emit` for what the runtime produces, and again at the server's `publish`, which every envelope passes, whoever made it. What a client sees depends on a **detail level** (`summary` or `full`) and on who it is, using the ownership rules `halo serve` already has. And anything a client can do to a run is something it can already do through the REST API, with the same checks: the stream adds a channel, not a power.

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
- **`id`** is `<runId>/<seq>.<writer>`: `<writer>` is 8 hex characters naming the log instance that wrote the event (section 3). Unique on its own, the same on every delivery and retry, so it is the idempotency key for every consumer (it replaces today's random `Halo-Delivery`). Without `<writer>`, a server that restored a stale `events.db` would give a new event the number an old one had, and a consumer deduplicating on `id` would drop the new one (threat row 28).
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
| `pause.answered` | `answered` (proposed `RuntimeEvent`, emitted by `resumePaused` / `cancelPaused` right after a successful claim, before the run continues; section 7) | `pauseId`, `by`, `via`, `outcome`: `approved` \| `declined` \| `answered` \| `cancelled` | `answer` |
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
| `agent.tool` | `agent_tool` | `agent`, `target`, `decision`, and when the runtime has them `effect`, `stage`, `branch?`, `scope?` (the fields learn-policy.md adds to `agent_tool`) | `args`, `detail` |
| `policy.would_refuse` | `would_refuse` (proposed by learn-policy.md, for `--observe` runs) | `agent`, `target`, `effect`, `stage`, `policy`, `rule` | `args` (through `forLog`) |
| `call.retried` / `call.corrected` / `model.escalated` | `retry` / `correction` / `escalate` | `target`, `attempt` or `from`/`to`, `delayMs?` | `error` |
| `shadow.completed` | `shadow` | `primary`, `shadow`, `latencyMs`, `failed` | `output`, `error` |
| `policy.violation` | `violation` | `policy`, `rule`, `phase` (not `corrected` / `escalated`: they are set on `meta.violations` after the event; `call.corrected` and `model.escalated` say it) | `message` |
| `scope.entered` | `scope` | `index`, `branch` | `scope` |
| `wallet.used` | `wallet` | `tool`, `method`, `refs`, `outcome`, hosts of `chain` | `chain` URLs, `detail` |
| `remote.called` | `remote` | `tool`, `method`, `host`, `outcome` | the rest of `RemoteAudit` |

Media appear as `MediaRef`s (hash, name, kind); bytes stay behind `GET /api/blobs/<sha256>` and its token.

**Deliberately not streamed:**

- `token`: today it is the finished answer again (`llm.completed` has it at `full`). `llm.delta` is reserved for when an adapter streams.
- `run` with status `paused`: a duplicate of `paused`, emitted after it by `runTop`.
- The `checkpoint` file path, run input arguments, `RecordedCall`s (unredacted by design), media bytes.
- Approval and connect links. They are bearer capabilities; `GET /api/runs/<id>` keeps returning them to the run's owner. A client answers through the API or the WebSocket with the pause id instead.

**Control frames** (not events, not logged, no `id`): `stream.ready` (the head cursor at subscribe time), `stream.gap` (events from `seq` a to b are no longer kept), `stream.reset` (the client's cursor names an event this server's log doesn't have: refetch the run), `stream.ticket` (a fresh resume ticket, on streams opened with one; section 5), `server.stopping`.

**Events the server makes.** `pause.answered` comes from the runtime, but some types can only come from the server: `run.failed` with `reason: "cut_short"` (a run a restart didn't continue), `run.budget` for a paused run, `run.paused`'s `current` (read from the snapshot), and other proposals' types (cards.md's `card.*`). They go through the same `publish` step as runtime events (section 6), so masking, the allowlist and the log apply to them too.

**Reserved for other proposals** (each must be added to the catalogue, with its `summary` allowlist, when it ships):

| Type | Proposal | `summary` data |
|---|---|---|
| `card.issued`, `card.stale`, `card.answered`, `card.cosigned`, `card.expired` | cards.md | card id, hash, tier, kind; never card content |
| `guard.drift`, `guard.approval` | guard.md | guard's own output only (`halo guard` has no runs, owner or `halo serve`); not on serve's stream |

### 3. Ids, ordering and the log

**The log.** The server's `onEvent` sink writes each envelope, after masking (section 6), at `full` detail, to `<stateDir>/events.db` (proposed): SQLite in WAL mode, `0600` through `privateFile`, a separate file from `telemetry.db` so it can keep its own retention and Studio's schema stays as it is. Lower detail levels are derived on read by dropping fields, never by re-reading run data.

```sql
CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, seq INTEGER NOT NULL,
  type TEXT NOT NULL, owner TEXT, time INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE (run_id, seq));
```

- **One writer per run.** Only the process that holds a run writes its events: the one running it, or the one that claimed its paused snapshot with `take` (an answer, a cancel, a paused budget). That holds today for running and claimed runs; this proposal adds `take` to the paused budget (section 7) so it holds for every write.
- **`seq`** is per run, from 1, kept in memory by the run's writer and read once from the table (`MAX(seq)`) when it starts holding the run. **Writes are off the `emit` path**: `onEvent` puts the envelope in the live ring and an in-memory queue and never throws; a flush every 50 ms (or 100 events) writes one `BEGIN IMMEDIATE` transaction with `busy_timeout = 5000`, and `stop()` flushes. A crash loses at most the last flush interval of events, never the run's state. Review measurement, two processes doing the first draft's one-row `COALESCE(MAX(seq), 0) + 1` transactions on one WAL file: without `busy_timeout`, 4960 of 6000 inserts failed with `SQLITE_BUSY` (in `emit`, that throws into the run); with it, all landed with correct `seq`, but single inserts blocked the event loop for up to 438 ms. Not safe on a network file system, as SQLite isn't.
- **Writer.** Each `events.db` holds a random `log_id`, made when the file is created and made again when the server starts from a copy restored from a state store. Each event stores the `log_id` it was written under (`<writer>` in its `id`).
- **Order**: within a run, `seq` order is emit order, which is a total order within one process (`emit` is synchronous). Branches of a fan-out interleave as they happened. Between runs there is only the log's `id` order, which means nothing across servers.
- **Cursors**: per-run streams use `<writer>.<seq>` (`Last-Event-ID: 3fa2c9e1.42`, or `?after=3fa2c9e1.42`; see Resume). The all-runs stream uses the log's `id` (`Last-Event-ID: g1873`), valid only against the same state folder.
- **Owner**: each row's `owner` is resolved when it is written: from `run` start, else `runOwner` (telemetry, run store, checkpoint), cached per run. A row whose owner can't be resolved (a run from before 1.12) is stored with `owner` NULL and shown to admins only, never matched by a non-admin filter. The stream routes' `runOwner` also reads `events.owner`, because `events.db` keeps runs longer than `telemetry.db` (200 runs and 7 days, against 100 runs).
- **Hot path**: an in-memory ring of the last 512 envelopes per active run, so live subscribers don't read SQLite. Each envelope is serialised once per detail level, not once per subscriber. Subscribers hold a cursor; a new event wakes them; each reads forward from its cursor (the ring, else the table). The log is the only queue, so memory doesn't grow with subscribers.
- **Retention**: runs running or paused are kept whole. Finished runs: the newest 200, and none older than 7 days (`stream.keep` in `halo.json`, proposed). At most 20,000 events per run are stored; after that, events still go live but aren't kept, and a replay over them gets `stream.gap`. One stored event is at most 64 KB (fields cut as in section 6), and one run at most 50 MB; `events.db` as a whole at most 1 GB (`stream.keep.bytes`), oldest finished runs dropped first. 20,000 events of 64 KB would be 1.28 GB for one run, which a client could make the server re-read on every reconnect. Replays read in batches of 500 events and yield between batches; a caller may start at most 6 replays per minute per run from a cursor older than its last one (`RATE_LIMITED`). An event a sink hasn't delivered or dead-lettered is not pruned (section 9).
- **Resume**: a client reconnects with `Last-Event-ID: <writer>.<seq>`. A cursor names an event, not just a number: if the log holds that event for the run, the server replays `seq > n`, then goes live with no gap and no duplicate, because replay and live read the same log. A cursor older than what is kept gets `stream.gap` and then everything kept. A cursor the log doesn't hold (a server whose `events.db` came from a state store up to 30 s stale, which may since have given the same `seq` to a different event) gets `stream.reset`.
- **Joining a snapshot**: `GET /api/runs/<id>` gains `eventCursor` (proposed): the run's head cursor (`<writer>.<seq>`) when the response was built. A client renders the snapshot and subscribes with `after=<eventCursor>`, so it neither misses nor double-counts.

### 4. Transports

**SSE** (`text/event-stream`, `Cache-Control: no-store`, `X-Accel-Buffering: no`; `server.timeout(req, 0)`, which is required: without it Bun cuts a stream that is quiet for 10 s, see the spike):

```
GET /api/runs/<runId>/events?after=<seq>&detail=summary|full&types=run.*,stage.*
GET /api/events?after=g<id>&detail=summary&types=run.*&pipeline=Triage
```

Each event is `id: <writer>.<seq>` (or `g<id>`), `event: <short type>`, `data: <envelope JSON>`, and `retry: 2000` once. A comment line (`: hb`) every 15 s, as [mcp.md](mcp.md#8-server-side-streaming-of-long-runs-and-pauses) planned for `/mcp`. A per-run stream ends after `run.completed`, `run.halted` or `run.failed`, and stays open through pauses. `types` takes exact names and `prefix.*`.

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
- **Slow consumers**: never dropped silently. A WebSocket whose `send()` returns `0` or whose buffered amount passes 1 MB, or an SSE stream whose `ReadableStream` hasn't drained for 30 s, is closed (WebSocket code 4008 `slow consumer`) with its last delivered cursor in the reason. The client reconnects from there and catches up from the log.
- On `stop()`, the server sends `server.stopping` and closes every stream, so clients reconnect (to the new process, on a deploy) with their cursor.

### 5. Auth

The stream reuses `identify`, `mayAct` and `foreign`. Nothing about who may see or do what is new.

- **Bearer token** (operator or user) in `Authorization`, as for every `/api` route. Studio, the SDK and the CLI use this; `fetch` can stream SSE with a header, so Studio needs no ticket.
- **Origin and Host**: `foreign(req, url)` runs before an SSE response and before `server.upgrade`. A browser always sends `Origin` on a WebSocket upgrade; one from another site is refused (cross-site WebSocket hijacking, verified in the spike). With no token and no users on loopback, where `identify` lets every request in, this is the only defence. For SSE, `foreign` plus the absence of CORS is enough, as for `/api` today. **For `/api/ws` it is not**: `foreign` accepts every loopback origin on any port, and CORS doesn't apply to WebSockets, so a page served from `localhost:3000` could open a socket to serve on `127.0.0.1:8080` and answer pauses as the operator. An upgrade therefore needs `Origin` absent (a non-browser client) or exactly this server's own origin (scheme, host and port of the request) or `publicUrl`'s; other loopback ports get 403 (threat row 19).
- **Package mode**: under `halo serve --package` the stream routes are the owner's only. `packageRequest` refuses a consumer key on them (403), and a ticket, which has no key, gets 401 there. Consumer streams are future work with their own tenancy tests.
- **CORS**: none, as today. `stream.origins` (proposed) may list exact origins that get `Access-Control-Allow-Origin` (never `*`, never credentials) on the two SSE routes only, for a dashboard on another origin using tickets. Off by default.
- **Per run**: `GET /api/runs/<id>/events` and every WebSocket command check `mayAct(caller, runOwner(id))`, answering 404 to a watcher who may not see it, as `GET /api/runs/<id>` does.
- **All runs**: `/api/events` and `subscribe {all: true}` filter each event by `haloowner`: an admin (and the operator) sees every run; a user only runs whose owner is them. `service` runs (webhooks, schedules, watches) are therefore admin-only, as in `/api/runs`.
- **Detail**: `full` needs a Bearer token and `mayAct`. Anyone else gets `summary`, whatever they ask for. A cards.md device session, which `identify` will accept as its user, counts as a ticket here: `summary`, plus `current` for a pause it may answer; a phone holds what a card shows, not prompts.

**Stream tickets** (proposed), for what can't send a header: `EventSource`, a browser WebSocket, a phone's web view, a card's deep link.

```
POST /api/stream-tickets   { "runId": "…" | null, "detail": "summary", "answer": "<pauseId>"? }
→ { "ticket": "…", "expiresAt": "…" }
```

- A ticket is `base64url(claims).HMAC(signingKey, "ticket:" + claims)`: the same key as approval links, under its own label, so neither signature can be replayed as the other.
- Claims: the minting caller's `owner` and `admin`, a scope (one run or all runs), the detail (no higher than the minter could have), an optional pause id it may answer, an expiry (60 s to start a stream; a stream once open lives on, until `streamUntil`, default 24 h), an answer expiry (`answerUntil`, default 24 h: a person needs longer than a minute to decide), and a nonce. Spent nonces are kept as files in `<stateDir>/tickets/spent/` (`O_EXCL`, swept after expiry; the store cards.md builds for its challenges), so a ticket opens one stream even across a restart or several servers on one folder. Its `answer` right is separate and is used up by the pause itself, since `take` lets a pause be answered once. Minting is limited to 30 tickets a minute per caller.
- **A ticket is an allowlist of rights**, not its minter's identity: subscribe within its scope, and answer its one pause. `cancel`, `budget`, `input`, another run, and `subscribe {all}` on a run-scoped ticket are refused (`NOT_YOURS`), even where `mayAct(minter, owner)` would allow them (threat row 20). A ticket answer is checked against the snapshot's current pause id with `load` before anything is claimed.
- **Reconnecting.** A spent ticket can't reopen a stream, and a 401 ends an `EventSource` for good (the HTML spec fails the connection on any status but 200), so `EventSource`'s own reconnect doesn't work with tickets, and a ticket holder has no token to mint another. Each stream opened with a ticket therefore sends `stream.ticket` every minute: a fresh one-use ticket with the same scope, rights and `streamUntil`. The client reconnects itself with it and `?after=<writer>.<seq>`. The SDK does this; a page using bare `EventSource` must too (threat row 37).
- In SSE, `?ticket=` in the URL. That is the one place a credential is in a URL, so it expires in a minute and works once. In WebSocket, the subprotocol, out of the URL. On `POST …/signal`, a `Halo-Ticket` header (a header a page can't send cross-site without CORS).
- A ticket with `answer` is the stream form of an approval link: it can watch that run and answer that one pause. Like a link, it can't answer a wallet pause (`walletPause`): those need the token.
- Tickets carry the owner they were minted for. Removing a user from `users` takes a restart (the list is read at start), which closes every stream. Every command re-checks `mayAct` against the run's owner, as the REST routes do, rather than trusting what the stream was opened with, and then the ticket's own rights. Expiry is checked with 5 s of leeway; tickets are verified only by servers sharing the folder (and so the machine's clock), but the signing key is the serve token, so servers on separate machines with one token accept each other's tickets and their clocks matter.

### 6. Redaction

The rule: **every envelope is masked before it is stored, clipped, filtered or sent**, at `emit` for what the runtime produces and again at the server's `publish` for everything (item 3). No transport, sink or detail level sees an unmasked event.

1. **One registry per process.** `RuntimeConfig.secrets?: SecretRegistry` (proposed). `halo serve` passes one shared registry to every runtime it makes (dry-run runtimes too), so a secret one file's tools read is masked in another file's events. It also adds its own: `HALO_SERVE_TOKEN`, each user's token, `notify.secret`, webhook, sink and Slack secrets, and the link-signing key. These are added past `envSecretWorthMasking` (they are secrets by definition, so a 6-character user token is masked too), and serve warns at start about any of them under 16 characters.
2. **Mask in `emit()`.** After `displayEvent`, `emit` replaces the event with `secrets.maskDeep(event)` (keys and values, every nested string) when the registry has entries, before `onEvent` and the listeners. This also masks telemetry, Studio, `halo run`'s tracer and `runtime.stream()`, which today show `stage.value` and `run.output` unmasked. `maskDeep` walks plain objects and arrays only, and a class instance or null-prototype object is passed through and then serialised whole (checked). So `emit` first normalises the event the way it will be serialised (`JSON.parse(JSON.stringify(e))`, which runs `toJSON` and turns instances into plain objects), then masks. Measured cost of the masking itself with 25 secrets: 27 ms for one 10 MB string, 65 ms for a 2 MB prompt plus a 20,000-row value, on the main thread, per event.
3. **Mask again at `publish`.** `emit` is not the only producer (section 2, Events the server makes): the server's `publish`, which every envelope passes before the log, the ring, a stream or a sink, masks with the same registry. Masking is idempotent, so runtime events cost a second pass and nothing else. The first draft's "one choke point" was `emit` alone, which would have let `run.paused`'s `current` (read from the snapshot) and server-made events through unmasked (threat row 21). The approval page and Slack notice, which also read the snapshot's message and `current`, should mask with the same registry in step 1.
4. **Mask before clipping, never after.** Because `emit` masks every string whole, every later cut (telemetry's 32,000 characters, the log's 64 KB) cuts text that is already masked. What must never happen is an optimisation that cuts first to save masking a huge value: that splits a secret and leaves its head unmasked, the wallet red team's attack A (text capped before it was masked). The one allowed shortcut, for strings over 1 MB: mask a window of `cap + longest secret` characters, then cut to `cap`, so a secret across the boundary is wholly inside the masked window.
5. **The agent's policies, too.** The enriched `paused` event's `request.args` goes through `guard.forLog(agent, args)` as the message already does. `stage.value` and `run.output` are not an agent's (they are the pipeline's) and stay at `full` only.
6. **Detail by allowlist.** `summary` data has only the fields in the catalogue's `summary` column, checked by a schema test: names, labels, counts, costs, durations, decisions, outcomes. No prompts, outputs, values, arguments or error text, except the pause's `message` and `request` (below).

Why a pause's message and arguments are in `summary`: whoever may answer a pause must see what they're approving. The approval link page shows the message and the run's current value to anyone with the link today. `run.paused` at `summary` gives less than that page (no `current`), and only to someone who may see the run.

What masking doesn't do (as `secret-mask.ts` says): it catches a known value echoed back, not a program that encodes it (base64, reversed, split). It doesn't know secrets the runtime never read: a password a user types into a run's input is ordinary data. That is what `summary` is for.

Masking is also an **equality oracle**. Anyone who can put text into a run that a stage echoes, and read its events, learns which of their guesses equal a registered secret: `password1 letmein99 hunter2222` came back as `password1 letmein99 [secret DB_PASS]` (checked). With one registry per process, that covers every served file's secrets and every user's token. Harmless for random tokens, not for a human-chosen password in `Env.DB_PASS`. Nothing here stops it; the start-up warning about short secrets and the docs ("masking is not a reason to accept weak secrets") are the mitigation (threat row 39).

### 7. Steering: answer, cancel, budget, input

Every command is a call the REST API already has, or one added here to both.

- **Answer.** On the stream, `pauseId` is required: a client answers the pause it showed, never a later one it hasn't seen (the guarantee signed links and Slack buttons already have). `POST /api/runs/<id>/signal` gains an optional `pauseId` (proposed) with the same meaning, so cards can be exact over REST too. A successful claim emits `pause.answered` with `by` (the caller's owner, `link`, or `slack:<user>`) and `via` (`api`, `stream`, `link`, `slack`, and from other proposals `card`, `expiry`), so watchers see who answered. A refused one (already answered, wrong pause) is a `CONFLICT` error to that client and no event.
- **Where `pause.answered` comes from.** The runtime emits it (`answered`, a new `RuntimeEvent`), in `resumePaused` and `cancelPaused` right after the claim passes and before `deliver` and `runTop`. If the server emitted it after `resumePaused` returned, watchers would see the paused stage's `stage.completed` and `run.started` first (What exists today). `by` and `via` come from a new `options.answeredBy` the server fills from the path that authenticated the answer, never from the payload; the server also overwrites the payload's own `by` and `via`, as Slack's path sets them today, so a caller can't put "answered by bob in Slack" into the run's data (threat row 26).
- **Stale answers.** `resumePaused` checks the event and `pauseId` against `load` first and only then `take`s, so an answer for an earlier pause no longer hides the current pause from a concurrent correct answer or cancel (threat row 25). The check after `take` stays, for the race.
- **Fan-out pauses.** As [fanout-approvals.md](fanout-approvals.md) built it, a run waiting on several branches asks about one at a time (the lowest index). Each answer gives `pause.answered`, then either the next `run.paused` (a new `pauseId`, `branches.asking` moved on) or the stage's progress. A client treats each `run.paused` as replacing the previous one for that run. Answering a branch by index stays in that proposal's Not yet; `branches.waiting` lists them so a client can show the queue.
- **Cancel a running run**: `rt.stop(runId, reason)`, as `POST …/stop` does: the stage in flight is aborted (every branch of a fan-out with it), the run fails with `stopped`, and with `@checkpoint` it can be resumed. `run.failed` says `reason: "stopped"`. **A cancel is sticky**: `executePipeline` saves a pause without looking at the abort signal, so a `stop` that lands while a run is saving its pause leaves it paused. If the run ends paused instead of stopped, the server follows with `cancelPaused` on that pause, and the `ack` waits for one or the other (threat row 24).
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

`events()` streams SSE over `fetch` with the header, reconnects with backoff (honouring `retry:`), resumes from the last cursor (or a `stream.ticket`), surfaces `stream.gap` and `stream.reset` as typed events, and ends after the run's last event. `HaloClient.socket()` gives the WebSocket form; `ticket()` mints one. `toHaloEvent` and the `HaloEvent` types come from the main package, for in-process use with `runtime.stream()`.

**CLI** (proposed):

- `halo attach <runId> --server <url>` (token from `HALO_SERVE_TOKEN`) follows a served run with `halo run`'s progress line and trace, and in a terminal asks the pause's question with the prompt `halo run` uses, answering with its `pauseId`. Ctrl-C detaches; `--cancel` on Ctrl-C cancels.
- `halo run <file> --server <url> --follow` starts the run there and attaches.
- `halo run --events ndjson` writes the envelopes of a local run to stdout, one per line, for piping into other tools.

**Studio.** One connection per browser, not per tab: a browser allows six HTTP/1.1 connections per origin, and two streams per tab would leave a third tab's API calls queued behind them. Tabs elect a leader through `BroadcastChannel`; the leader holds the one stream (the WebSocket once step 6 ships, a multiplexed `/api/events?runs=<id>,…&detail=full` before that) and relays events to the others (threat row 38). `RunView` loads `GET /api/runs/<id>` once, then streams `/api/runs/<id>/events?after=<eventCursor>&detail=full` with the token header, and adds each event to its trace. The trace builder (`studio/src/trace.ts`) reads telemetry rows, so the stream's events are turned into the same rows by a shared mapper. On `stream.gap` or `stream.reset` it reloads the snapshot. `App` subscribes to `/api/events?types=run.*` for the run list and keeps a 30 s poll as a backstop. If the stream answers 404 (an older server), Studio keeps polling as today.

### 9. Webhooks out

The first egress sink. It reads from the log, so it gets durability, ordering and stable ids for free.

```json
"stream": { "sinks": [ { "name": "app", "url": "https://app.example.com/halo/events", "secret": "Env.HALO_SINK_SECRET",
  "types": ["run.*", "pause.*"], "detail": "summary", "mode": "binary" } ] }
```

- **Format**: CloudEvents HTTP binding. `binary` mode: `ce-id`, `ce-type`, `ce-source`, `ce-subject`, `ce-time`, `ce-specversion`, the extensions as `ce-halorun` and so on, and the body is `data`. `structured` mode: `Content-Type: application/cloudevents+json` and the whole envelope. Plus `Halo-Signature`, `Halo-Event` (short type) and `Halo-Delivery` (the CloudEvents id). **`structured` is the default.** `signBody` signs the body only, and in `binary` mode the body is `data` alone: `ce-id`, `ce-type`, `ce-subject` and the extensions would be unsigned, so someone holding one captured delivery could replay its body within the 5-minute window under a new `ce-id` (past deduplication) or another `ce-type` or `ce-subject`. In `binary` mode `Halo-Signature` therefore carries `v2=`, an HMAC over `<t>.<ce-id>.<ce-type>.<ce-source>.<ce-subject>.<body>`, checked by a new `verifyEventSignature` beside `verifySignature` (threat row 32). Header values are percent-encoded as the CloudEvents HTTP binding says: `fetch` refuses a header with a non-ASCII character (checked: a `ce-source` of `/pipelines/审批` throws `Header 'ce-source' has invalid value` before anything is sent). A delivery that can't be built is dead-lettered at once, not retried for seven hours (threat row 36).
- **Outbox**: each sink keeps a cursor per run (`sink_cursors(sink, run_id, seq)`, the last delivered), plus a low-water log `id` below which every run is done, in `events.db`. A single log-`id` cursor can't describe "run A delivered to 50, run B stuck at 20" once delivery is concurrent across runs. Events are delivered in order **per run**, concurrently across runs (4 runs at a time per sink). A retry blocks only its own run's later events, and a run waiting for its next try doesn't hold one of the 4 slots: tries are scheduled (`next_try` per sink and run), and the slots go to runs with something to send. An event the sink hasn't delivered or dead-lettered isn't pruned by retention; events over a run's storage cap, which were never stored, reach the sink as one `com.halolang.stream.gap` event (threat row 35).
- **Retries**: on a 5xx, 408, 429 or no answer in 15 s, as `callback` does today, then at 2 s, 10 s, 1 min, 10 min, 1 h, 6 h, each ±20 % at random so a recovering endpoint isn't hit by every run at once. Other 4xx are not retried; a 3xx is a failure (below). After 5 consecutive failures across runs the sink is suspended and probed once a minute with its oldest due event; the first success makes every waiting run due at once (threat row 34). Each try is signed afresh, so a late one isn't stale. A replayed dead letter arrives after later events of its run; receivers order by `haloseq`.
- **Dead letter**: after the last try the event goes to a `dead_letters` table with the last error. `GET /api/sinks/<name>/dead` lists them and `POST /api/sinks/<name>/dead/replay` sends them again (admin only). The sink then moves on, so one bad event can't stall a run's stream forever.
- **Restart**: the cursor survives, so undelivered events are sent after a restart, which today's callbacks lose.
- **Idempotency**: receivers deduplicate on `ce-id`; it is the same on every try and every restart.
- The URL is the operator's, in `halo.json`; the API can't add sinks, so there is no SSRF through the API. Redirects and DNS could still point a delivery elsewhere: checked, Bun's `fetch` follows a 307 with the POST body and `Halo-Signature` to the new location, and a 302 as a GET. So deliveries use `redirect: "manual"` and count a 3xx as a failure, and a sink host that resolves to a private, loopback or link-local address is refused (`discoveryGuard`'s check) unless the sink says `"private": true`, so a sink domain that lapses or is re-pointed can't reach a metadata service (threat row 33).

`notify.webhook` keeps its documented `RunCallback` body. A later step can deliver it through the same outbox (same body, now durable), with `Halo-Delivery` becoming the stable id. That body holds the bearer `approveUrl` and unmasked `output`, so the outbox stores the event, not the body, and builds the body when it sends, masked, with the link added then: a link must not sit in `events.db` or the dead letters. The type names match the stream's, but a `RunCallback` `run.paused` is not a stream `run.paused`: receivers tell them apart by `Content-Type` (`application/cloudevents+json`) or the `ce-` headers.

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

- **Egress** (publish) needs nothing: a sink is fed from the log, in order per run, as webhooks are, at the sink's `detail` (default `summary`). An event over the transport's `maxBytes` has its largest `data` fields cut as in section 6 and carries `halotruncated: true`. `halo serve` warns at start about a sink on a transport without `per-subject` ordering, since `run.paused` before `stage.completed` would mislead a consumer.
- **Commands over a bus** (answer, cancel through `request`) need `request` and an authenticated principal per message. Not designed here; a bus is not a way around `mayAct`.
- **Ingress triggers** (a bus starting pipelines) need `ack`. When they come, they must be bounded like this: dedupe on the CloudEvents `source` + `id` through `startOnce`'s idempotency slot; `concurrency` per trigger (like schedules' `overlap`); a token-bucket `rate`; a daily spend cap per trigger on top of each agent's `MaxSpend`; owner `service`. And loop protection: a run started by an event records the event's causation depth, events it publishes carry `halodepth` + 1, and a trigger refuses depth over 8, so a pipeline that publishes to what it consumes stops instead of storming. `System.Publish` (`onSystemEvent`) is the obvious producer and gets the same depth. Everything in an incoming event is the publisher's word: `haloowner` is ignored (the run's owner is `service`), and `halodepth` is read as `max(received, 0)`. Depth can also be lost (a system that republishes without the extensions starts again at 0), so the per-trigger `rate` and spend cap, not depth, are the backstop (threat row 41).

The WebSocket and SSE servers are not transports in this sense: they are views onto the log, with Halo's auth.

### 11. Several servers

| Setup | Supported |
|---|---|
| One `halo serve` per state folder | Everything |
| A deploy overlap with a state store (old and new server briefly together) | Streams to the old server end with `server.stopping`; clients reconnect to the new one. Its `events.db` may be up to 30 s behind (`state.every`), and starts with a new `log_id`, so a cursor naming an event it doesn't hold gets `stream.reset`, and the client reloads the run. Events the old server logged in that window can be lost from the log (the run's state is not), and their `seq` numbers can be given again to new events; ids still differ by `<writer>`. The old server's last copy up on stop and the new server's copies overwrite each other in the store ("a copy for one server at a time"), which is why `events.db` is a cache of the run, not its record |
| Several servers on one machine sharing the state folder (the case `scheduler.lock` handles) | Each writes to the shared `events.db`; `seq` stays correct. A server tails the table (every 250 ms) for runs it isn't running, so a client sees a run wherever it runs. Answers and cancels of paused runs work anywhere; stop and live budget only where the run is running |
| Several machines, each its own folder | Each streams only its own runs. A run started on A isn't visible on B. Use sticky routing by run, or wait for a shared transport |
| `events.db` on a network file system | Not supported (SQLite locking) |

One-use tickets are spent in the state folder, so several servers on one folder honour each other's spent list. Servers on separate folders sharing one token would each accept a ticket once.

## Contract

What other proposals (cards, guard, learn-policy) and clients may rely on. Names marked proposed in the design are fixed here.

**Endpoints**

| Method and path | Auth | Purpose |
|---|---|---|
| `GET /api/runs/<id>/events` | token or ticket | SSE for one run; `after`, `detail`, `types`, `Last-Event-ID` |
| `GET /api/events` | token or ticket | SSE for every run the caller may see; `after=g<id>`, `types`, `pipeline`, `runs` (several runs at `full`, for Studio's one stream) |
| `GET /api/ws` | token or ticket | WebSocket, subprotocol `halo.v1` |
| `POST /api/stream-tickets` | token | Mint a ticket: `{runId?, detail?, answer?}`; rights are an allowlist, `answerUntil` defaults to 24 h |
| `POST /api/runs/<id>/signal` | token, or a ticket with `answer` in `Halo-Ticket` | Existing; gains `pauseId` (required with a ticket) |
| `POST /api/runs/<id>/cancel` | token | Cancel a paused run |
| `GET /api/runs/<id>` | token | Existing; gains `eventCursor` |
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
  wallet?: true;                         // answerable only with a token, never a ticket, link or Slack button
  choices: Array<"approve" | "reject" | "custom">;   // what the approval page offers
  branches?: { kind: "fanout" | "each" | "branch"; arm?: number; count?: number; asking?: number; waiting?: number[]; done?: number[] };
  pauses: number;                        // how many times this run has paused, this one included
  cost: number;                          // spent so far (meta.cost)
  current?: unknown;                     // full detail, or a ticket that may answer this pause: the value the approval page shows
}
```

The runtime's `paused` event gains `pauseId`, `message` and `branches`; `Pause` and `meta.paused` gain `request` (built in `ask` from `named`, with `args` through `forLog`), so `GET /api/runs/<id>`, the approval page and the event say the same thing. The runtime sets no deadline on a pause; `pause.answered` ends it (a person, a cancel with `outcome: "cancelled"`, or cards.md's `onExpire: "reject"` with `via: "expiry"`). `current` is read from the snapshot by the server and masked at `publish`.

**`pause.answered` data**: `{ pauseId, by, via, outcome }` at `summary` (`outcome` from the payload's `approved`: `approved`, `declined`, or `answered` for a yield or listen; `cancelled` for a cancel), plus `answer` at `full`. `by` and `via` are set by the server from the path that authenticated the answer, never read from the payload. `via` is one of `api`, `stream`, `link`, `slack`, `card`, `expiry`; a consumer must accept values it doesn't know. Emitted by the runtime right after the claim, so it comes before the resumed run's events. learn-policy can read approvals and declines from this and `agent.tool`.

**`policy.violation`** and **`agent.tool`** are where guard's decisions show; a new guard event is a new `RuntimeEvent` variant, which then can't compile until the catalogue maps it.

**Close codes**: 4001 unauthenticated, 4003 not allowed, 4008 slow consumer (reason: last delivered cursor), 4009 too many streams, 4010 server stopping; 1009 frame too large.

## Consistency with cards, guard and learn-policy

Checked against `design/cards` (`proposals/cards.md`, "Assumed from events.md" E1 to E6), `design/guard` (`proposals/guard.md` section 12) and `design/learn-policy` (`proposals/learn-policy.md` section 9), as of December 2026. "Fixed here" means this document changed; "theirs" means the other proposal should change when the integration pass runs.

| # | Their assumption | This proposal | Resolution |
|---|---|---|---|
| E1 | `GET /api/runs/:id/events`, SSE, CloudEvents-style `{id, type, source, time, subject, data}`, `Last-Event-ID` | The same route and envelope. `type` is `com.halolang.<short>` in the envelope and the short name on SSE's `event:` line; `id` is `<runId>/<seq>.<writer>`, and `Last-Event-ID` is `<writer>.<seq>` | Compatible. Theirs: match on the short name from `event:`, not on `type` |
| E2 | `paused` data has `pauseId`, `waitingFor`, `stage`, and for branch pauses `branch: { index, waiting, of }` | `run.paused` has `pauseId`, `waitingFor`, `stage: {index, label}`, and `branches: { kind, arm?, count?, asking?, waiting?, done? }` | Mismatch in names. This document owns the shape (it mirrors the snapshot's `branches`): theirs maps `branch.index` to `branches.asking`, `of` to `count`. The event is `run.paused`, not `paused` (the runtime's name) |
| E3 | An event when a pause ends, with `pauseId`, `by`, `via`; answers from `halo resume` too | `pause.answered`, emitted by the runtime after the claim (fixed here: the draft emitted it from the server, after `run.started`). `via` gains `card` and `expiry` (fixed here); `outcome` gains `cancelled` | Compatible. Not covered: `halo resume` in a terminal runs in its own process, which doesn't write the server's `events.db`, so the server sees only that the pause is gone. Theirs keeps its fallback for that case |
| E3b | Cards' `expires:` with `onExpire: "reject"` answers a pause; `keep` ends the card, not the pause | The draft's contract said "a pause does not expire" | Fixed here: the runtime still sets no deadline; an `onExpire: "reject"` answer is a `pause.answered` with `via: "expiry"`, `outcome: "declined"`, `by: "expiry"` |
| E4 | A per-user stream across runs, filtered by **who may act**, for the PWA's inbox | `/api/events` filters by **owner** (admins see all) | Mismatch: `cards.approvers` lets bob answer pauses of runs he doesn't own, and he would see none of them. Open decision 1 below |
| E5 | How a browser authenticates SSE, since `EventSource` can't send `Authorization`; fallback `fetch()` streaming with the device session | Bearer through `identify` (device sessions included, as cards.md's latest version has it) or tickets | Compatible. Fixed here: a device session is capped at `summary` like a ticket; `EventSource` with a ticket needs `stream.ticket` to reconnect |
| E6 | A WebSocket `answer` `{type, runId, pauseId, payload}` that accepts the card answer envelope and runs `answerCard()`'s checks | `answer {runId, pauseId, answer \| payload}`, checked like `/signal` | Partly. The message shape matches. Fixed here: every answer path (stream `answer`, `/signal` with `Halo-Ticket`) calls cards' `answerableVia(card, channel)` once cards ship, a ticket counting as channel `link` (a bearer, like a link). Accepting a device-signed card proof over the socket is cards' to add; until then cards answer over HTTPS, as they plan |
| C1 | New types `card.issued`, `card.stale`, `card.answered`, `card.cosigned`, `card.expired`, data without card content | Not in the draft's catalogue, and not `RuntimeEvent`s | Fixed here: reserved in the catalogue, produced through the server's `publish` (masking, allowlist, log). Each `summary` allowlist is cards' to define |
| C2 | Slack can answer a wallet pause today (cards: read, not run) | The draft said it can't | Fixed here (What exists today, row 10, step 0) |
| G1 | Guard emits `agent_tool` and `violation` with `runId` = a guard session and `pipeline` = `guard:<config-id>` | The stream is `halo serve`'s; guard runs in `halo guard`, with no runs, owner or `events.db` | Compatible by separation: guard's events never reach serve's stream, its owner filter, or its sinks. Guard may use `toHaloEvent` for its own output, with `source: /guard/<config-id>` and `subject: sessions/<id>`; `halorun` and `haloowner` then mean nothing and are left out |
| G2 | Two new kinds, `guard_drift` and `guard_approval` | No such types | Fixed here: reserved as `guard.drift` and `guard.approval`. If they become `RuntimeEvent` variants, the exhaustive switch makes the catalogue map them (or list them as not streamed) |
| G3 | Guard approval answers use `decision: "allow" \| "deny"` and `via: "elicitation" \| "terminal" \| "card" \| "link"` | `pause.answered` uses `outcome: approved \| declined …` and `via: api \| stream \| link \| slack \| card \| expiry` | Different vocabularies for different things (guard approvals aren't run pauses). If guard ever emits `pause.answered`-shaped events, it maps `allow` to `approved` and `deny` to `declined`; `elicitation` and `terminal` join the `via` list then |
| G4 | "An events bus must not require values beyond what `forLog` returns" | `agent.tool` `args` at `full` only, and through `forLog` already | Compatible |
| L1 | `agent_tool` gains `effect`, `stage`, `branch`, `scope` | `agent.tool` `summary` had `agent`, `target`, `decision` | Fixed here: the four join `summary` when present (they are names, not values) |
| L2 | A new `would_refuse` event | Not in the catalogue | Fixed here: `policy.would_refuse`. Open between guard and learn-policy (not this document's to settle): guard records `decision: "observed"` with `would: …`, learn-policy `decision: "would_refuse"`; the stream follows whichever the runtime emits |
| L3 | learn-policy reads approvals and declines | `pause.answered.outcome` and `agent.tool.decision` | Compatible; learn-policy reads recordings, not the stream, for its evidence |

## Threat model

Each row is a test, written to succeed as an attack against the first build of its step, then to fail.

| | Attack | Stopped by | What's left | Test |
|---|---|---|---|---|
| 1 | A page on another site opens a WebSocket to `127.0.0.1` serve with no token (cross-site WebSocket hijacking) and answers pauses | `foreign()` before `server.upgrade`: browsers always send `Origin` | A local non-browser process, as for `/api` today | Upgrade with `Origin: https://evil.example` answers 403 and no socket opens; with no token configured too |
| 2 | DNS rebinding to read the SSE stream | The `Host` allowlist in `foreign()` | | `Host: evil.example` on both SSE routes and `/api/ws` gives 403 |
| 3 | The token leaks through a URL in a proxy log | Streams take the token only in a header; tickets in URLs expire in 60 s and open one stream; WebSocket tickets go in the subprotocol | A ticket in an access log for its minute, usable once | `?token=` is ignored (401); a ticket's second use is 401; an expired one is 401 |
| 4 | User A watches B's run, or sees it in the all-runs stream | `mayAct` per run (404); `haloowner` filter per event | Admins see everything, by design | Two users, two runs: A's per-run stream of B's run is 404; A's `/api/events` carries no B event, replay included |
| 5 | A tool echoes a secret and it reaches a watcher, the log, or a sink | `maskDeep` in `emit()` and again at `publish`, with one registry per process, before storage and clipping | Encoded or transformed values; values never registered | A canary `Env.X` echoed by a fake provider into every field of every event type; its bytes appear nowhere in SSE bytes, WebSocket frames, `events.db`, `telemetry.db`, sink bodies or dead letters |
| 6 | A secret split by the 64 KB cut leaves its head unmasked (wallet attack A) | `emit` masks every string whole before anything cuts; the over-1 MB shortcut masks `cap + longest secret` first | | A canary placed across the boundary at every offset from `cap - len` to `cap` never appears, in whole or as its first `len - 1` characters |
| 7 | File A's secret appears in file B's events (one runtime per file) | The shared `SecretRegistry` | | Serve two files; A's tool reads `Env.K`; B's stage value contains K's value; B's events show `[secret K]` |
| 8 | A ticket holder (a card, a phone) reads prompts and outputs | Tickets are `summary` unless minted `full` by a token that may; `summary` is an allowlist | A pause's `message`, `request.args` and `current`, which the approval link shows today | Schema test: every `summary` event has only allowlisted keys; a ticket asking for `full` from a `summary` minter gets `summary` |
| 9 | A stale client answers a later pause it never showed | `pauseId` required on the stream; optional on REST | REST callers that omit it, as today | Answer with the previous `pauseId` after a fan-out moved on: `CONFLICT`, run unchanged |
| 10 | A ticket, a stream `answer` or a Slack button answers a wallet pause | `walletPause` check on every answer path, `slackAction` included (it is missing there today) | | A ticket with `answer` on a `wallet:` pause gets 403; a signed Slack click on one leaves the run paused (fails today) |
| 11 | A ticket is replayed as an approval signature, or the reverse | Domain-separated HMAC labels (`ticket:`, `approve:`, `connect:`) | Compromise of the signing key (as for links) | Each signature presented as the others is refused |
| 12 | A cancel and an answer race | `runStore.take` is atomic | | Concurrent cancel and answer, 100 times, across two runtimes on one `FileRunStore`: exactly one wins each time |
| 13 | A slow or stalled reader exhausts memory, or silently misses events | Cursors over one log; close with 4008 and the last delivered cursor; `send()` results checked | | A client that never reads: the server's memory stays flat, the socket closes with 4008, and a reconnect from the reason's `seq` has every event |
| 14 | Connection or frame flooding | 20 streams per caller, 500 per server, 64 KB frames, 10 commands/s | A token holder can still use their share | The 21st stream gets 429/4009; a 70 KB frame closes with 1009 |
| 15 | Someone forges or replays a webhook to the app | `Halo-Signature` with a timestamp; stable `ce-id` for dedupe | The receiver must check both | `verifySignature` round trip; a retried delivery has the same `ce-id` and a fresh signature |
| 16 | A webhook endpoint that fails forever stalls a run's events | Dead letter after the last try; per-run, not global, blocking | | A sink answering 500: after the schedule, the event is dead-lettered and the run's next event is delivered |
| 17 | A bus event storm, or a pipeline triggering itself | Dedupe, concurrency, rate, spend cap, causation depth (section 10) | Designed only; nothing starts runs from a bus yet | When ingress ships: a self-publishing pipeline stops at depth 8 |
| 18 | Someone on the machine reads `events.db` | `privateFile` (`0600`) in a `0700` state folder, as telemetry | Anyone who can read the state folder can already read paused runs; with a state store, `events.db` is copied there like `telemetry.db`, so the store's access control matters as much | File modes after first write |
| 19 | A page on another loopback port (a dev server, a local web app) opens `/api/ws` on a serve with no token and answers or cancels as the operator. `foreign` accepts every loopback origin, and WebSockets have no CORS (checked: `Origin: http://localhost:3000` passes `foreign` today) | Upgrades need `Origin` absent or exactly the server's own origin or `publicUrl`'s (section 5) | A local non-browser process | Upgrade with `Origin: http://localhost:3000` to a server on another port: 403, no socket; same-origin upgrade: 101 |
| 20 | A ticket holder (a card, a kiosk, a phone) uses its socket to `cancel`, raise a `budget`, send `input`, or subscribe to another of the minter's runs, because commands check `mayAct` against the owner the ticket carries | A ticket is an allowlist of rights: its scope and its one pause | | A ticket for run A: `subscribe` B, `cancel` A, `budget` A, `input` A, `answer` another pause of A: each refused, A unchanged |
| 21 | A secret reaches a watcher through an event the server built: `run.paused`'s `current` read from the snapshot, an `answer`, `run.failed` `cut_short`, a `card.*` | Masking at `publish` as well as `emit` | The approval page and Slack until step 1 masks them too | The canary in a paused run's `current` and in an answer's payload: absent from SSE, WebSocket, `events.db`, sink bodies |
| 22 | A secret inside a class instance or null-prototype object (a tool returning `new URL("https://u:SECRET@h")`) passes `maskDeep` and is serialised whole (checked with a class and `Object.create(null)`) | `emit` normalises through JSON before masking | | A tool returns a `URL` with the canary as password, and a null-prototype object holding it: masked in every event |
| 23 | Raising a paused run's budget races an answer: `/budget` loads, the answer `take`s and the run goes on, `/budget` saves the old pause back, and a second answer runs the pause again (double tool calls). Reproduced at the store level | The paused budget goes through `take` (section 7); one writer per run | | Interleave budget and answer through a store hook, 100 times; also budget against cancel: the pause is claimed once, never resurrected |
| 24 | A cancel is lost: `stop` lands while the run saves its pause, the run ends paused, the client was told it stopped | Sticky cancel: a run that pauses after `stop` is cancelled with `cancelPaused` | | Fire `cancel` from a hook between snapshot save and the `paused` event: the run ends `run.failed` `cancelled`, no pause left |
| 25 | A stale answer (an old `pauseId`, or a ticket for an answered pause, repeated) takes and puts back the snapshot, so a concurrent correct answer or cancel fails | Event and `pauseId` checked against `load` before `take`; ticket answers pre-checked | A narrower window | 100 × (stale answer ‖ correct answer): the correct one always wins; 1000 stale answers in a loop don't make a correct answer fail |
| 26 | A caller forges who answered: payload `{approved: true, by: "user:bob", via: "slack"}`; watchers, cards' "answered by" and the run's data believe it | `by` and `via` from the authenticating path, passed in options; payload fields overwritten | | `/signal` with forged `by`/`via`: `pause.answered` and `context.data.yield` say the real caller and `api` |
| 27 | Watchers see `stage.completed` and `run.started` for a resumed run before `pause.answered`, and draw the wrong state | The runtime emits `answered` right after the claim | | Answer a `yield`: events in order `pause.answered`, `stage.completed`, `run.started` |
| 28 | After a restore from a stale state-store copy, a new event gets an old event's `seq`: a sink deduplicating on `id` drops it, and a client's cursor silently skips the new ones | `<writer>` in the id; a cursor must name an event the log holds | | Restore a copy 3 events behind, resume the paused run: no `id` repeats; an old cursor gets `stream.reset`; the sink receives every new event |
| 29 | A non-admin sees another user's events whose owner wasn't known when written (a resumed yield's `stage.completed` comes before `run start`; a run pruned from telemetry) | Owner resolved per run at write time; NULL owner is admin-only | | Restart, resume user B's paused run: A's `/api/events`, live and replayed, has none of it; B's own replay of a run telemetry pruned still works |
| 30 | Writing the log inside `emit` fails or stalls runs: `SQLITE_BUSY` from another process throws into the run; `busy_timeout` blocks the event loop (measured: 83 % of inserts busy without it, 438 ms stalls with it) | One writer per run; queue and batched flush off the `emit` path; `onEvent` never throws | At most one flush interval lost in a crash | Two servers on one folder, 20 runs each with fan-outs: no run errors, every event stored once, event-loop stalls under 20 ms |
| 31 | A caller makes the server re-read a huge log: reconnect with `after=0` in a loop on a 20,000-event run (1.28 GB at 64 KB each), 20 streams at once; or fills the disk | 50 MB per run, 1 GB per log, batched replays, 6 old-cursor replays per minute per run | | 100 reconnects from 0 in a minute: refused after 6 with `RATE_LIMITED`; server memory flat; `events.db` stops at its cap |
| 32 | Someone with one captured `binary`-mode delivery replays the body with a new `ce-id` (past dedupe) or another `ce-type` / `ce-subject`: `signBody` covers only the body | `structured` by default; `v2` signature over the `ce-` fields in `binary` | | Change `ce-id`, then `ce-type`, of a captured binary delivery: `verifyEventSignature` refuses both |
| 33 | A sink redirects deliveries (checked: Bun follows a 307 with body and signature, a 302 as GET), or its name is re-pointed at a private address (cloud metadata) | `redirect: "manual"`; private, loopback and link-local addresses refused unless `"private": true` | An operator who marks a sink private | A sink answering 307 to `127.0.0.1`: a failure, nothing reaches the target; a sink host resolving to `169.254.169.254`: refused |
| 34 | A sink that is down holds every slot with runs waiting for retries, so other runs' events wait hours; when it comes back, every run retries at once | Tries scheduled, not slept in a slot; ±20 % jitter; suspend after 5 failures, probe each minute | | Sink down 10 minutes, 50 runs: tries during the outage bounded; every backlog delivered within a minute of recovery |
| 35 | Undelivered events are lost: one cursor can't describe concurrent per-run progress, retention prunes what a sink hasn't sent, events past a run's cap were never stored | Per-run sink cursors; pruning skips undelivered; a `stream.gap` event to sinks | | Restart with run A delivered to 50 and B stuck at 20: B continues at 21; prune a finished run with undelivered events: they are still delivered |
| 36 | A pipeline or user name with a non-ASCII character makes every `binary` delivery throw before sending (checked), retried for seven hours, then dead | Percent-encoded `ce-` headers; build failures dead-lettered at once | | Pipeline `审批` delivers in `binary` mode |
| 37 | A ticket stream can't resume: the ticket is spent, `EventSource` gives up on 401, the holder has no token; events are missed silently | `stream.ticket` resume tickets, `?after=` | | Cut a ticket stream mid-run: the SDK reconnects with the resume ticket and has every event once |
| 38 | Studio in three tabs holds six HTTP/1.1 connections with streams; its API calls hang | One stream per browser, a leader tab relaying through `BroadcastChannel` | Other apps on the same origin | Four tabs in a headless browser: one stream open, API calls answer |
| 39 | Masking as an oracle: a user who can make a stage echo their input learns which guesses equal a registered secret, from any served file (checked) | Nothing fully; a start-up warning for secrets under 16 characters; docs | Weak secrets | The warning names a short registered secret; docs say so |
| 40 | A short user token is never registered (`envSecretWorthMasking` wants 8+ characters; checked with 6) and shows up in events | Serve registers its own tokens past the heuristic | | A 6-character user token in a stage value reads `[secret …]` |
| 41 | When ingress ships: a publisher sets `halodepth: -100` or `haloowner: "user:admin"` to defeat loop protection or borrow an owner | Owner always `service`; depth `max(received, 0)`; rate and spend caps as the backstop | Depth lost through republishers | When ingress ships: forged depth and owner ignored; a loop through a stripping republisher stops at the rate cap |
| 42 | A phone's device session (cards.md) reads prompts and outputs at `full` | Device sessions capped at `summary` (plus `current` for a pause they may answer) | | When cards ship: a device session asking for `full` gets `summary` |

**Considered and ruled out** (no row needed):

- **SSE framing injection.** Model or tool text can't add `event:` or `data:` lines: the envelope is one `JSON.stringify`, which escapes CR and LF (checked with `"a\r\nevent: run.completed\n…"`), and `event:` and `id:` are built from the fixed type list and numbers.
- **Guessing event or run ids.** Run ids are random UUIDs, and nothing is authorised by knowing one: every route checks the caller. A non-existent run and someone else's both answer 404.
- **A ticket replayed on another run, or as a link.** The HMAC covers the claims, scope included, under its own label (row 11); row 20's test includes the other-run case.
- **Cross-tenant data through `g<id>` cursors.** Gaps in a user's filtered `g` ids show how busy the server is, not what others ran. Accepted.

## Rollout

Each step ships alone and is useful alone. Sizes are lines of source, not tests; the review raised the draft's total of about 2,770 to about 4,200, mostly in steps 3, 5, 7 and 8, whose first estimates left out the write queue, owner resolution, caps, ticket rights and resume tickets, sink scheduling and the signature change. Tests will be about as large again.

0. **Fixes worth shipping without streams** (about 120). The paused `/budget` through `take`; `resumePaused` checks the event and `pauseId` before `take`; `slackAction` refuses wallet pauses and `announcePause` leaves their buttons out; the server sets `by` and `via` in answer payloads; serve's `onEvent` catches what `telemetry.handler` throws, and `telemetry.db` gets `busy_timeout`. Overlaps cards.md's step 0 (`pauseId` on `/signal`, the Slack wallet test): land them once, in whichever comes first. Tests: rows 10 (Slack), 23, 25, 26.
1. **Mask at emit** (about 200). `RuntimeConfig.secrets`, JSON normalisation and `maskDeep` in `emit()`, one registry in `halo serve` with its own tokens added past the heuristic, the short-secret warning; the approval page and Slack notice mask the snapshot's message and `current` with it. Telemetry, Studio and `halo run` stop showing echoed secrets in stage values and outputs. A visible change: such a value now reads `[secret NAME]` in Studio and in `runtime.stream()` events. What a run returns (`RunResult.output`, the API's `output`) is not masked, as today; only events are. Tests: rows 5 (telemetry and tracer only), 7, 22, 39, 40.
2. **Envelope and enriched pauses** (about 350). `toHaloEvent` with the exhaustive switch, the catalogue, detail levels, mask-then-clip; the pipeline for events that don't carry one; `paused` with `pauseId`, `message`, `branches`; `Pause.request` and `meta.paused.request`; `run.started.resumed`; exported for `runtime.stream()` users; `halo run --events ndjson`. Tests: row 6, row 8's schema test, the exhaustiveness check, a fan-out pause's events.
3. **The log and SSE** (about 800). `events.db` with one writer per run, the write queue and batched flush, `log_id` and writer ids, owner resolution, retention and byte caps, replay batching and limits, `eventCursor` on `GET /api/runs/<id>`, both SSE routes with the token (and `runs=` on `/api/events` for Studio), `Last-Event-ID`, heartbeats, `server.timeout(req, 0)`, the slow-consumer rule, `server.stopping`, publish-time masking, the 250 ms tail for several servers on one folder. Tests: rows 2, 3 (`?token=` refused), 4, 13 and 14 (streams), 18, 21, 28 to 31; replay-then-live has no gap or duplicate under a run emitting while the client reconnects. (The draft listed rows 1 and 3's ticket cases here; they need steps 6 and 5.)
4. **Studio on the stream** (about 350). `RunView` and the run list on one stream per browser with a leader tab, polling as the fallback. Tests: the shared event-to-row mapper gives the rows `toTelemetryRow` gives, for a recorded run; row 38; Studio's build.
5. **Commands and tickets** (about 550). `pauseId` on `/signal` (if step 0 or cards didn't), the runtime's `answered` and `pause.answered`, `/cancel` with `cancelPaused` and `discardSnapshots`, sticky cancel, `run.budget` for paused runs, `/api/stream-tickets` with rights, answer expiry, the folder's spent list, resume tickets. Tests: rows 3, 9 to 12, 20, 24, 25, 27, 37.
6. **WebSocket** (about 350). `/api/ws` with the exact-origin rule, the messages, limits, close codes, `input`. Tests: rows 1 and 19 for upgrades, 20 on a socket, 13 and 14 for sockets; `input` refused for an approval.
7. **Clients** (about 650). `halo/client` (SSE parser, reconnect with backoff and resume tickets, WebSocket, tickets), `halo attach` with terminal prompts, `halo run --server --follow`. Tests: the client against a real `startServer` on a random port, through a forced disconnect; `halo attach` answering a pause in a pseudo-terminal.
8. **Webhooks out** (about 650). Sinks, per-run cursors, scheduled tries with jitter and suspension, dead letters and their routes, `structured` and `binary` with the `v2` signature and encoded headers, manual redirects and the address check. Tests: rows 15, 16, 32 to 36; delivery after a restart; per-run order with one run's sink failing. This needs only step 3, so it can move up to follow it if outside consumers matter more than Studio.
9. **The transport interface** (about 150). Types, an in-memory transport for tests, sinks able to target one, `maxBytes` cutting. Tests: the in-memory transport receives a run's events in order.

Each step adds its `halo.json` keys (`stream.keep`, `stream.origins`, `stream.sinks`) to config validation, and its routes to `docs/guide/production/serving.md`, when it ships.

**Is each step really independent?** Mostly. Step 0 and step 1 stand alone. Step 2 needs 1 only for its masking tests. Steps 4, 5 and 8 each need 3 and nothing else; 6 needs 5's commands; 7 needs 3, and 5 for answering. Two couplings the draft didn't show: Studio (4) needs the connection-sharing decision before it ships, or three tabs can hang it; and cards.md's step 0 and this step 0 touch the same lines.

**Riskiest assumption: that the log can be written on the event path.** The draft wrote each event to SQLite inside `emit`, synchronously, from every process sharing a folder. Measured, that either throws into runs (`SQLITE_BUSY` on 83 % of contended inserts) or stalls the whole server (438 ms with `busy_timeout`), and its per-insert `MAX(seq)` is what makes contention matter. The design now rests on "one writer per run" instead, which holds only if every write to a run's events happens in the process holding it. **De-risk in half a day, before step 3:** a throwaway script with two `startServer`s on one state folder, 20 runs each with a fan-out pause, answers and paused budgets sent to the server that isn't running the run, a queue-and-flush writer. Pass if no run errors, no `seq` repeats, the event loop never stalls more than 20 ms, and emit-to-subscriber p99 stays under 100 ms. If a write path turns up that isn't the holder's, it goes through `take` or the design goes back to per-insert allocation with the queue. Second riskiest, cheaper to check: masking every event at `emit` (measured 27 to 65 ms for multi-megabyte values) on the repository's largest-context example, before step 1.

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
- **Who sees a pause they may answer but don't own?** cards.md's `cards.approvers` lets bob answer `Deploy` pauses in alice's runs and in `service` runs; this proposal's owner filter shows him none of them, so the PWA inbox (E4) would be empty. Recommendation: one hook, `mayAnswer(caller, run)` (owner, admin, or an approver of the pipeline), used by every answer path; an approver who isn't the owner or an admin sees only `run.paused` and `pause.answered` at `summary` for those runs, on `/api/events` and a per-run stream limited to those two types, and nothing else of the run.
- **How long may a ticket's answer right last?** A minute is too short for a person; links have no expiry at all today. Recommendation: `answerUntil` 24 h by default, at most 7 days, always ended by the pause ending.
- **Ship `binary` mode in step 8?** It needs the `v2` signature and header encoding to be safe. Recommendation: `structured` only in step 8; `binary` when a consumer asks, with both.
- Settled in review: tickets are single-use across servers on one folder from the start (a spent list in the folder, the store cards.md builds), because a restart within the minute would otherwise let a ticket be replayed.
- **Should the log keep `full` or `summary`?** Keeping `full` lets a token holder replay prompts and outputs, and means `events.db` holds what telemetry holds today. Recommendation: `full`, masked, `0600`, with `stream.keep.detail: "summary"` (proposed) for operators who want the log to hold less.
- **Should an API caller be able to register a sink?** Useful for SaaS integrations, but it is SSRF and per-owner filtering on the egress path. Recommendation: no, until sinks have owners and use `discoveryGuard`'s private-address checks.

## Not yet

- **Token streaming.** `llm.delta` needs adapters that stream and a decision on how output policies (`Block`, `Redact` over the whole answer) apply to partial text. Probably: deltas only for agents with no output rules, at `full` only.
- **Answering a fan-out branch by index**, and batch answers (from [fanout-approvals.md](fanout-approvals.md)).
- **NATS, Redis, MQTT transports, and ingress triggers.** Only the interface and the bounds are here.
- **A shared log across machines.** Several servers on separate folders see only their own runs.
- **Cloud sandboxes of a cancelled paused run.** `suspendRemoteSessions` leaves E2B and Daytona sandboxes up during a pause; a cancel from another process can't reach them, and they run until their own timeout.
- **Revoking a ticket** before `streamUntil` or `answerUntil`. Expiry is the only limit; the blunt revocation is changing the signing key (the serve token, or `serve-secret`), which also ends every approval link.
- **The `/mcp` endpoint's own streaming** ([mcp.md section 8](mcp.md#8-server-side-streaming-of-long-runs-and-pauses)) could reuse the log's `seq` for its `Last-Event-ID`; left to that proposal.
- **`halo chat`**, which needs only `input` from this proposal and a pipeline shape for chats.

## Review: claims checked

A security and distributed-systems review (2 December 2026) re-read every statement about current behaviour against `origin/main` (1.13.0-next.1) and ran throwaway scripts in `/tmp` (Bun 1.4.5, port 7711, nothing committed). Corrections are already in the text above.

| Claim | Checked in | Verdict |
|---|---|---|
| `RuntimeEvent` has the 21 variants listed | `runtime.ts`, the union after `FileRunStore` | Correct |
| `emit` applies display names, then `onEvent`, then listeners, synchronously | `HaloRuntime.emit`, `displayEvent` | Correct (names only when the program has any). Added: no `try`, so an `onEvent` exception reaches the run |
| `stream()` is the only streaming API, ends with `done` or `error` | `HaloRuntime.stream` | Correct |
| `token` is emitted once, after the call, and duplicates `llm.output`; adapters don't stream | the agent call path (`emit` of `token` / `llm`), `adapter.ts` `stream` | Correct |
| `run start` on every `runTop` entry, nothing marks a resume | `runTop` and its seven callers | Correct. Added: a resumed yield's `stage` `end` comes before it |
| `paused` emitted after the snapshot is saved, without id, message or branches | `executePipeline` | Correct |
| Approval message `forLog`'d and clipped to 2000; `named.args` raw to `onInterrupt`; `Pause` keeps three fields | `approval`, `class Pause` | Correct |
| `envSecrets` masks tool results and errors, LLM HTTP errors, `RemoteAudit` | `unechoed`, the LLM error path, `remote` audit | Correct for those cells; the "not applied to" cells were sampled, not traced one by one |
| `forLog` covers `llm.output`, `token`, `agent_tool.args`, `shadow.output` | the agent call path | Correct for `llm` and `token`; others not traced |
| `RecordedCall`s unredacted, never events; `WalletEvent` holds no value | `RuntimeConfig.recorder` doc, `tools.ts` `WalletEvent` | Correct (`chain` URLs may carry query strings: `full` only, as designed) |
| One runtime per served file, plus dry-run runtimes; one `SecretRegistry` each | `startServer` file loop, `runtimeFor`, `envSecrets` | Correct |
| Telemetry keeps 7 of 21 variants, cuts at 32,000, masks nothing, keeps 100 runs, global ids | `telemetry.ts` | Correct (the cut applies once a row's payload passes 64,000) |
| No SSE or WebSocket in serve; only the MCP client parses SSE | grep | Correct |
| `onEvent`: telemetry, forward, `announcePause`, mirror | `startServer` | Correct |
| `identify`: header only; no token and no users means operator, on loopback | `identify`, the start-up refusal | Correct (loopback is enforced at start; package mode gates `/api` first) |
| Owners, `runOwner` + `mayAct` (404 / 403), `listRuns` by owner | `startOnce`, the run-route guard | Correct |
| `foreign`: Host allowlist, loopback or `publicUrl` origins, no CORS | `foreign` | Correct but incomplete: any loopback **port** passes (checked live); amended |
| Link HMAC and labels; connect links with expiry and spent list | `sign`, `signConnect`, `usedFile` | Correct |
| A wallet pause can't be answered by a Slack button | `slackAction`, `announcePause` | **Wrong**: no `walletPause` check on the Slack path (read, not run); corrected |
| `/stop` only for running runs (409 for paused); `/budget` running or paused; `/signal` has no `pauseId` | control and signal routes | Correct. Added: an empty `/signal` approves; paused `/budget` is outside `take` (race reproduced) |
| `RunCallback`: headers, random `Halo-Delivery`, 2 s / 10 s / 60 s from memory, no dead letter | `callback`, `serving.md` | Correct. Added: `approveUrl` and unmasked `output` in the body; redirects followed |
| `scheduler.lock`, `take` by rename, `resume` pulls from the store, mirror for one server, Fly `--ha=false` | `startServer`, `FileRunStore.take`, `resume`, `state-mirror.ts`, `deploy/cli.ts` | Correct. Added: the mirror copies every `*.db` |
| Studio's polling intervals and token storage | `RunView.tsx`, `App.tsx`, `api.ts` | Correct |
| No `halo attach`, `--follow`, `halo chat`, or HTTP client export | `package.json` exports, `cli.ts` | Correct |
| `discardSnapshots` doesn't exist | grep | Correct |
| Cloud sandboxes stay up through a pause | `suspendRemoteSessions` comment | Not traced; unverified |
| Spike: a quiet SSE stream survives the 10 s `idleTimeout` without `server.timeout(req, 0)` | re-run, three stream kinds | **Wrong**: cut when it is the only request; corrected |
| Spike: WebSocket origin refusal, ticket subprotocol, 1009 on 70 KB, silent drops under backpressure | not re-run | Unverified here; consistent with Bun's documented `send()` results |
| Catalogue: `policy.violation` carries `corrected` / `escalated` | `meta.violations` updates | **Wrong**: set after the event; corrected |
| Every event type carries a pipeline | the union | **Wrong** for 5 variants; amended |
| `maskDeep`: event values are plain JSON | `maskDeep`, a script | Unverifiable in general, and instances pass unmasked (checked); design changed to normalise first |
| Serve adds its tokens to the registry | `SecretRegistry.add` | Would silently skip short ones (checked); amended |
| Sinks: "no SSRF through them" | a script | **Wrong** in part: redirects are followed with body and signature; corrected |
| `seq` by `MAX(seq) + 1` per insert is correct across processes | a two-process script | Correct numbering, but 83 % `SQLITE_BUSY` without `busy_timeout`, 438 ms stalls with it; design changed |
