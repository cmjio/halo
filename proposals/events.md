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
- Clustering `halo serve`. Several replicas get what the shared state folder already gives them, and no more (see [Several servers](#10-several-servers)).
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
