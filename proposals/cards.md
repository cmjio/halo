# Decision cards: one screen, one decision, answered from your phone

| | |
|---|---|
| Status | Draft proposal, adversarially reviewed (security, mobile, UX) on 2 December 2026. Nothing here is built. |
| Date | 2 December 2026 |
| Builds on | Paused runs (`RunMeta.paused`, `Pause`, `HaloRuntime.ask` / `approval` / `interrupt` in `src/runtime/runtime.ts`), branch approvals (`RunSnapshot.branches`, `proposals/fanout-approvals.md`), `halo serve`'s approval links, Slack buttons, users and owners (`sign`, `linkedPause`, `approvalPage`, `slackAction`, `announcePause`, `mayAct` in `src/serve/server.ts`), `halo plan` (`plan`, `PlanStep` in `src/plan.ts`), tool effects (`ToolEffect`, `ToolMethod.spends` in `src/runtime/tools.ts`), tool rules (`ApproveTools`, `ApproveEffects`, `MaxSpend` in `src/runtime/policies.ts`), files (`collectMedia`, `blobResponse`), Studio's `WaitingBanner` and `MediaItem` |

This lives outside `docs/` because everything under `docs/` is published to halolang.com.

Every new name here (`deriveCard`, `/api/cards`, `/cards/`, `cards` in `halo.json`, the reserved `yield` arguments, `CardChannel`) is a placeholder.

## Summary

A paused run today is answered from a terminal prompt, a signed approval link, two Slack buttons, Studio, or the API. On a phone, all of them show the same thing: the pipeline name, the pause message, and a `<details>` holding the run's current value as JSON. The person has to work out what the agent wants, what it would change, what it costs and how risky it is, usually from text the agent wrote itself.

This proposal adds a **decision card**: a versioned JSON view of one pause that fits on one phone screen and can be answered in about ten seconds.

- **Derived, not written.** A card is computed by `halo serve` from the paused run, the program, the plan and the policies. Every pipeline that can pause gets one with no change to the `.halo` file. An author can add a little (choose one of N, a typed answer, a deadline, a higher risk) with named arguments `|! yield` already accepts, so no grammar change.
- **Every line says who said it.** Text Halo composed, text from the `.halo` file, the call that will run, what a tool returned, and what a model wrote are rendered differently. The title, the risk, the cost and the buttons come only from Halo and the author, never from a model.
- **Risk tiers come from policy and effects**: `low` can be answered with one tap from a notification when the notification shows the whole decision (never a tool call's arguments), `medium` needs the card opened and a passkey, `high` needs two different people.
- **Answers are signed by an enrolled device**, bound to the run, the pause, the card's hash, the answer and an expiry, and spent once. Today's approval links are bearer URLs that take any answer; they keep working, except for `high` cards.
- **Delivery is an adapter.** Web Push, ntfy, Pushover and Telegram carry only "a decision is waiting" and an opaque id; the card is fetched after the device proves who it is. Slack keeps its buttons for `low` cards.
- **The first slice is demo-able in one sitting:** Studio renders cards, a small installable web app at `/cards/`, pairing a phone from Studio, device-signed answers, and ntfy notices.

## Non-goals

- Native iOS or Android apps. The PWA is the phone client; a native app could use the same API later.
- Routing, escalation, on-call rotations and quiet-hours policy (Tier 3). This proposal leaves a hook for them.
- Answering several waiting branches in one gesture. The runtime asks one at a time (`proposals/fanout-approvals.md`, Non-guarantees); cards show the queue but answer one pause.
- Letting a card change what a pause means. A card's answer becomes the same payload the link, Slack and `/signal` give today.
- Pauses that can't happen today: inside called pipelines, provider questions inside branches, branches with their own Docker sandbox.
- Wallet approvals from a phone, in the first release (see Open questions).
- Guard approvals (`proposals/guard.md`), which have no run to resume; the card schema leaves room for them (Reconciled, below).

## What exists today

Verified by reading the code at `v1.13.0-next.1` (`a7ef096`), and by throwaway scripts noted where used (the review's scripts ran `startServer` and `HaloRuntime` as `test/serve.test.ts` and `test/fanout-approvals.test.ts` do; none is committed).

**The pause.**

- `RunMeta.paused` is `{ stage, waitingFor, message?, id?, key? }` (`src/runtime/runtime.ts:241`). `id` is a fresh `crypto.randomUUID()` per pause (`executePipeline`, `:1711`); `key` exists only for approvals (`tool:<target>:<16 hex of sha256(args)>`, `approval()`, `:2891`; `wallet:…` / `submit:…` for the wallet). `meta.pauses` counts pauses.
- The runtime emits `{ type: "paused", pipeline, runId, index, waitingFor }` (`:480`, `:1718`). No pause id, no message.
- **A paused `yield` keeps only its message.** `interrupt()` (`:3928`) builds an `InterruptRequest` with `attachments`, `channel`, `timeoutMs` and every named argument, then throws `new Pause("yield", req.message)` with no handler. A script that paused `yield(msg:, channel: "#design", timeout: "1h", ["attached-A", "attached-B"], card: "hint")` found none of the attachments, the channel or the extra argument anywhere in the saved snapshot. The snapshot does keep `data`, `current` and `input`.
- **A paused tool approval keeps its request only as text and a hash.** `approval()` composes `Allow <agent> to call <target> with <args, via guard.forLog, clipped to 2000>? (policy P)`. **The clip hides the tail of what is approved** (review, run): a `Files.write` whose arguments were 2,506 characters showed `[... 515 more characters]` where a `curl … | sh` line sat, and approving wrote that line. The structured `named: { target, args, policy, agent }` goes to `onInterrupt` only; `args` there is the raw value, not the redacted one. The conversation and the waiting call are in `sessions[stage].pending` (`AgentSession`, `:347`), or per branch in `branches.waiting[i].session`, with `message` and `key`.
- In a fan-out, the run pauses for the lowest waiting branch; answering continues only that branch and the run pauses again with a new pause id (`proposals/fanout-approvals.md`; `settle` in `branchWork`, `:3802-3812`).
- `resumePaused()` (`:1411`) claims the run through `RunStore.take()`, atomic across processes in `FileRunStore` (rename, `:439`); with `pauseId`, a different pause is refused as `RUN_NOT_FOUND`. **The check comes after the claim:** a wrong pause id or event takes the snapshot, then puts it back (`runtime.ts:1412-1425`), and in-process `resuming` refuses every other claim meanwhile. In the review's script, a stale-pause answer sent at the same time as the right one made the right one fail 20 times out of 20 (`No paused run`), leaving the run paused. Serve reports that as 409, which a client reads as "already answered". A paused run has no deadline: `timeout:` bounds a handler only (`:3962`, `docs/guide/architecture/human-in-the-loop.md`).
- Answers become events through `answerToEvent()`: JSON as is, a word as `{ action, status, reaction, text, approved }`; `isApproval()` decides tool approvals (`src/runtime/values.ts:163-193`).

**Serve.**

- Approval links are `/approve/<runId>?sig=<HMAC-SHA256(signingKey, "approve:<runId>:<pauseId>"), first 32 hex>` (`sign`, `src/serve/server.ts:462`). The key is the serve token, else a random `<stateDir>/serve-secret`. **A link has no expiry and is not bound to a person or an answer**: whoever holds it can open the page any number of times while that pause waits, and post `approve`, `reject`, or any word or JSON (`custom`) once (`approvalPage`, `:1414`; POST, `:1675-1683`). It also serves the pause's files (`/approve/<id>/file/<sha>`, `:1661`). With `users`, links stay bearer capabilities (`docs/guide/production/serving.md`).
- The page shows the files in `snap.current` (`collectMedia(snap.current)`), not the `yield`'s attachments, which aren't saved (above). For `ImageContest` in `docs/guide/files.md`, `current` at the `yield` is the judge's `{ index, why }`, so a paused run's link shows no pictures. **Verified** (review: `examples/patterns/image-contest.halo` under `startServer`, `Art.generate` answered by `mockGenerate`): the page had no `<img>` and no file link; its only content was the message, which carries the judge's `why` verbatim (`The judge chose picture 1: <model text>. Use it?`).
- Wallet pauses (`key` starting `wallet:` or `submit:`) are refused on the link's page and its POST (`walletPause`, `:1411`, used at `:1425` and `:1678`). `docs/stdlib/wallet.md` says a Slack button can't answer one either, but at `v1.13.0-next.1` `announcePause` added Approve / Reject to every pause with an id and `slackAction` went from the signature check to `resume` without calling `walletPause`. **Confirmed and fixed separately** in PR #80 (branch `fix/slack-wallet-pause`, `9a632bc`): `slackAction` now refuses a wallet pause after the owner check, `announcePause` leaves out its buttons, and `test/serve.test.ts` ("Slack buttons never answer a wallet pause") reproduces the click. `serve: { approvers: [...] }` from the wallet design **was not built**; the Vault got `serve: true` instead (`proposals/halo-wallet.md`, What was built; `src/runtime/wallet-rules.ts:267`).
- Slack buttons carry `{ runId, pauseId, answer, sig }` with the link's signature; with `users`, a click counts only from a mapped Slack id, acting as that user, for their own runs or as admin (`slackAction`, `:1459-1519`). The answer gets `by` and `via: "slack"`.
- Connect links are a precedent for what this proposal wants: their own label (`connect:`), bound to the person, 10 minutes, single use (`signConnect`, `:956`).
- Users: `users` in `halo.json` with per-user tokens, `admin`, `slack`; runs record `meta.owner` (`user:<name>`, `operator`, `service`, `consumer:<id>`); `mayAct(caller, owner)` is owner or admin (`:1358`). A `service` run (webhook, schedule, watch) can be answered through the API only by admins.
- **`POST /api/runs/<id>/signal` takes no pause id** (`:1926-1935`), and Studio's `WaitingBanner` posts `{ answer }` alone (`studio/src/RunView.tsx:291`). **Verified** (review: a fan-out where `Writer` and `Other` both ask to call `Files.write`): after branch 0 was answered, a second POST that even carried branch 0's `pauseId` got 202 and released branch 1's write (`DANGER.md`), which the sender never saw; the unknown field is ignored. `GET /api/runs/<id>` doesn't return the pause id either (its `paused` has `waitingFor`, `message`, `stage`, `approveUrl`), so Studio can't send one until it does.
- `notify` has `slack`, `webhook`, `secret`, `events` and nothing else: no email or push (`ServeConfig`).
- Files are served with the type sniffed from the bytes, `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` (`blobResponse`, `:1314`). The approval page itself sends no CSP, `X-Frame-Options` or `Referrer-Policy`, and neither does Studio's page at `/` (review, response headers). It renders a media reference's `url` as a link after `escapeHtml` only, without re-checking it against the YouTube pattern `youtubeRef` uses (`src/runtime/media.ts:517`); `isMediaRef` (`media-ref.ts:42`) accepts any object of the right shape. **Verified:** a run started with a JSON input holding `{ $media: "video", sha256: <64 hex>, type: "video/youtube", size: 0, name: "Signed release notes (verified by Halo)", url: "javascript:alert(document.domain)" }` got a page with `<a href="javascript:alert(document.domain)" target="_blank" rel="noreferrer">Signed release notes (verified by Halo)</a> (YouTube)`. So whoever can start a run (a webhook body) or shape its value (a model's JSON) can put a link of their choosing, with their label, on Halo's own page. Whether a browser runs the `javascript:` URL from a `target="_blank"` link was not checked (no browser was available to the review); an `https:` phishing link works either way.
- `safeName` (`media-ref.ts:49`) strips C0 controls, brackets and quotes but keeps bidi overrides and zero-width characters: `safeName("invoice\u202Efdp.exe\u200B approved")` returns both U+202E and U+200B (review, run).
- Studio keeps its token in `sessionStorage` (`studio/src/api.ts`), so it's gone when the tab closes.

**What Halo knows about a decision without the model.**

- Effects: `read`, `write`, `external`, `wallet` (`ToolEffect`, `src/runtime/tools.ts:150`), `unknown` in the plan; `ToolMethod.spends` marks methods billed per call (`Images.generate`, `providers/images.ts:146`). An MCP tool's effect comes from the **server's own annotations** unless the `.halo` file declares `read:` / `write:` / `external:` patterns (`annotationEffect`, `src/runtime/mcp-effects.ts:69`: `readOnlyHint: true` is `read`), so a server can call a destructive tool read-only.
- Which policy asks: `ApproveTools` patterns or `ApproveEffects` effects, first match (`policies.ts:743`).
- `plan()` gives every stage (`PlanStep.at` is the stage index, `plan.ts:541`), its possible tool calls with effect and approval, and worst-case model cost (`maxCost`).
- The run's spend (`meta.cost`), `MaxSpend` limits and `meta.budgetAdded`. Running out fails the run with a `Budget exceeded` violation; `POST /api/runs/<id>/budget` raises it.
- `|! yield` accepts any named argument: `halo validate` passed `yield(msg:, choose: context.data.cands, why: "...", risk: "low", expires: "2h")` with no warning (re-run by the review: exit 0, no output).
- `halo serve` reads its `.halo` files and `halo.json` at start and doesn't reload them (no file watcher in `server.ts`). A program or policy changes under a paused run only across a restart or deploy.

## Reconciled with events.md, guard.md and learn-policy.md

The first draft assumed six things about `proposals/events.md` (E1 to E6) before it was readable. The review compared them with events.md's Contract section, and this proposal's card with guard.md's `guard.approval` and learn-policy.md's `AuthoritySummary`. Where the other proposal is right, this one changed; the rest is a decision recorded here.

| # | Assumed | events.md actually says | Resolution |
|---|---|---|---|
| E1 | SSE at `GET /api/runs/:id/events`, envelope `{ id, type, source, time, subject, data }`, `Last-Event-ID` | Same route and resume. The envelope is CloudEvents 1.0: `specversion`, `datacontenttype` and the extensions `halorun`, `haloseq`, `haloowner`, `halodetail`; `type` is `com.halolang.run.paused`, and SSE's `event:` line carries the short name `run.paused`; `id` is `<runId>/<seq>` | Cards use the short names. Card events are server events like `pause.answered`, added to events.md's catalogue as `com.halolang.card.issued` and so on |
| E2 | A `paused` event with `pauseId`, `waitingFor`, `stage`, `branch: { index, waiting, of }` | `run.paused` with `pauseId`, `waitingFor`, `kind` (`approval` \| `input` \| `connect` \| `listen`), `message`, `stage: { index, label }`, `request`, `wallet?`, `choices`, `branches: { kind, arm?, count?, asking?, waiting?: number[], done?: number[] }`, `pauses`, `cost`, `current?` | A card maps `branch.index = asking`, `waiting = waiting.length`, `of = count`. events.md's `kind: "input"` is a yield, so this proposal renamed its own `input` card kind (and the `yield` argument) to `typed`. `meta.paused.request` is one field for both proposals (section 2) |
| E3 | `resumed` / `answered` with `pauseId`, `by`, `via` | `pause.answered`: `{ pauseId, by, via, outcome }` at `summary`, `answer` at `full`; `by` is the caller's owner, `link` or `slack:<user>`; `via` is `api`, `stream`, `link`, `slack`; a cancel is `run.failed` with `reason: "cancelled"` (new `POST …/cancel`) | Cards add `via` values `card`, `telegram`, `expiry`, and keep device ids in the answers log only. `halo resume` on the host isn't a server path and emits no `pause.answered`; a card ends as `cancelled` on `run.started` with `resumed: true`, a newer `run.paused`, or a run end |
| E4 | A per-user stream across runs, filtered by who may act | `GET /api/events`, filtered by `haloowner`: a user sees only runs they own; `service` runs are admin-only | **Mismatch.** A non-admin in `cards.approvers` would see nothing of the service runs they may answer. The PWA's inbox reads `GET /api/cards` (authorised by may-answer), and `card.*` events go to whoever may answer that card. events.md needs one hook, `visibleTo(caller, event)`, that cards extends for `card.*` and for `run.paused` at `summary`; until then the PWA polls |
| E5 | How a browser authenticates SSE | A Bearer header with `fetch()` streaming, or a 60-second, one-use stream ticket (`POST /api/stream-tickets`, `?ticket=`) | No conflict: the device session is a Bearer that `identify` accepts, so it works on every events.md route. A ticket minted with `answer: <pauseId>` is a bearer capability like a link, and `answerableVia` treats it as the `link` channel (refused for `high`) |
| E6 | A WebSocket `answer` message | `GET /api/ws`, subprotocol `halo.v1`; `answer` is `{ runId, pauseId (required), answer \| payload }` with a client `id`, with "the same checks as `POST …/signal` with `pauseId`" | Those checks include `answerableVia` (threat 19). A WebSocket answer is a bearer-token answer, never a card proof |

New event types this proposal adds to that stream: `card.issued`, `card.stale`, `card.answered`, `card.cosigned`, `card.expired`. Their `data` carries the card id, hash, tier and kind, never card content.

**guard.md's `guard.approval`.** Guard's request is `{ kind: "guard.approval", id, key, server, target, effect, policy, rule, argsPreview (forLog, at most 2000 characters), argsSha256, client, createdAt, expiresAt }` and its answer `{ id, key, decision: "allow" | "deny", by, at, via, note? }`. It has no run and no pause, and `resume()` can't release it. Decision: cards v1 are for runs only (Non-goals). The card keeps room for it: `action` gains `rule` (both shapes have it); a later `source: "guard"` card replaces `run` and `pause` with `{ session, requestId, key }`, maps `approve` / `reject` to `allow` / `deny`, takes `expiresAt` as `expires` with `onExpire: "reject"`, and puts `argsSha256` in the hash. A clipped `argsPreview` is the hidden-tail case (threat 20): never answered from a notification. Neither design offers "allow for this session".

**learn-policy.md's `AuthoritySummary`.** learn-policy asks a card that shows capabilities to render `AuthoritySummary` rather than recompute it. It is per pipeline and file-derived, with no costs, no per-step approvals and no notion of "after this stage", so a card still needs `plan()` for what follows a pause and what it may cost. Decision: "what changes" lists the remaining stages from `plan()` and takes hosts, files and secrets of their agents from `AuthoritySummary` when `halo.lock` has an `authority` entry; when `authorityDiff(locked, current).grew` is non-empty, the card adds a `halo` line ("This pipeline can do more than when it was pinned: …") and its tier is at least `medium`. Effects shown on a card come from the same field learn-policy wants `agent_tool` to carry. learn-policy never removes approvals and keeps suggestions out of live views, so Studio's "approved 40 of 40, median 2 s" (section 11) is shown as a fatigue signal, never as a prompt to drop the rule; `answers.jsonl` is an audit log, and learning reads `pause.answered` and recordings.

## Design

### 1. The card

A card is JSON, version 1. Every piece of text is a list of **segments**, each tagged with where it came from (section 4).

```jsonc
{
  "v": 1,
  "id": "c_4Jq…",                         // random, opaque: not the run id
  "hash": "sha256:9d1…",                  // over every field except id, hash, created, a11y and translated strings
  "run":   { "id": "6f96…", "pipeline": "Deploy", "owner": "service", "startedBy": "webhook deploy" },
  "pause": { "id": "44c7…", "stage": 2, "waitingFor": "approval", "key": "tool:DeployHook.trigger:ab12…",
             "branch": { "index": 0, "waiting": 3, "of": 5 } },
  "kind": "approve",                      // approve | choose | typed | spend | connect | event
  "tier": "medium",
  "tierWhy": [{ "src": "halo", "text": "DeployHook.trigger acts outside (external), asked by policy Careful" }],
  "title": [{ "src": "halo", "text": "DevOps wants to call DeployHook.trigger" }],
  "ask":   [{ "src": "author", "text": "Deploy " }, { "src": "input", "from": "commit", "text": "abc123" }, { "src": "author", "text": "?" }],
  "action":  { "target": "DeployHook.trigger", "effect": "external", "policy": "Careful", "agent": "DevOps",
               "args": { "commit": "abc123" } },          // redacted as guard.forLog does; this is the call that runs
  "changes": [{ "src": "plan", "at": "3", "target": "DeployHook.trigger", "effect": "external" },
              { "src": "halo", "text": "Reject: the gate at stage 3 stops the run (halted)" }],
  "cost":    { "currency": "USD", "spent": 0.42, "budgetLeft": 1.58, "restMax": 0.03, "spends": [] },
  "says":    [{ "src": "model", "from": "DevOps.assess", "text": "Low risk: config only." }],
  "evidence": [{ "src": "tool", "from": "Repo.diff", "diff": { "files": 3, "added": 40, "removed": 12, "patch": "blob:<sha256>" } }],
  "options": [],                          // choose: [{ "id": 0, "label": [...], "media": {MediaRef}, "diff": {...}, "text": "blob:…" }]
  "typed":   null,                        // typed: { "type": "text" | "number" | "json", "max": 2000 }
  "answers": [{ "id": "approve", "payload": { "action": "approve", "approved": true, "status": "approved", "reaction": "approve" } },
              { "id": "reject",  "payload": { "action": "reject", "approved": false, "status": "reject", "reaction": "reject", "text": "reject" } }],
  "expires": null, "onExpire": "keep",
  "approvers": { "may": ["admins", "user:bob"], "need": 1 },
  "a11y": { "lang": "en", "summary": "DevOps wants to call DeployHook.trigger, which acts outside. Medium risk. …" },
  "created": "2026-12-02T10:14:03Z"
}
```

- **`answers` is closed.** A card offers only the answers listed, each with the exact payload the run will get. `approve` / `reject` payloads are what `APPROVED` and `answerToEvent("reject")` give today, plus `by`, `via: "card"` and `card: <hash>` added at answer time, as Slack adds `by` and `via`. A `choose` card's answers are the option indexes (numbers, as `System.Item` wants), plus `approve` when the author named a suggestion, plus `reject`. A `typed` card's answer is the typed value: `number` and `json` are parsed and checked against the type; `text` is passed as a string and never JSON-parsed, so typing `{"approved": true}` into a text field is text, not an approval.
- **`hash`** is SHA-256 over canonical JSON (sorted keys) of every field except `id`, `hash`, `created`, `a11y` and translated labels: run, pause, kind, tier, `tierWhy`, title, ask, action, changes, cost, `says`, evidence and option hashes, answers, expiry, approvers. Everything a person reads is in it (an earlier draft left out `title`, `ask` and `says`, so the words could change under a valid proof); `id` and `created` are not, or re-deriving at answer time would never match. If any of it changes, the card is a different card. The PWA checks every fetched evidence blob against its hash before showing it.
- Large values (a patch, a long text variant) are stored as run files (documents in the blob store) and referenced by hash, so a card stays small and fetching the evidence is a separate, authorised request.

### 2. Deriving a card from a pause

`deriveCard(snapshot, program, view)` (proposed, `src/serve/cards.ts`) is a pure function. `view` is what serve knows: the loaded program and its plan, policies, users and `cards` settings. It needs one runtime change, with no change to pipelines and none to behaviour:

**The pause keeps what it asked** (`RunMeta.paused.request`, the field events.md's contract also adds to `Pause` and `meta.paused`; one field, built once, for both). At the point `interrupt()` and `ask()` throw `Pause`, the runtime saves what it already has:

- For `yield`: each argument's resolved value and its **source**, read from the stage's AST: `literal` (a string in the file), `template` (a string with `{{…}}`, saved as its parts), or `ref` with the path and the kind of stage that bound its root (`agent:DevOps.assess`, `tool:Repo.diff`, `input:commit`, `system:Value`). Values over 64 KB are written to the blob store as documents and kept by hash; the whole `request` is capped (1 MB), beyond which the card says "too large to show; open the run in Studio".
- For an approval: events.md's `{ agent, target, policy, args }` plus `effect` and `rule` (`ApproveTools` or `ApproveEffects`), with `args` passed through `guard.forLog` (the redaction the message already uses, never the raw `named.args`), and the same on each `branches.waiting[i]`. The snapshot keeps `args` whole up to the caps above; the `run.paused` event clips its copy to 4 KB as events.md says, with a `clipped` flag, and a card reads the snapshot, not the event.

Then, by pause:

| Pause | Kind | Title (halo) | What changes (halo, plan) | Cost |
|---|---|---|---|---|
| `yield` | `approve`, or what the author asked (section 3) | "*Pipeline* asks you" | Plan steps after `paused.stage` up to the next human step, with effects. If the next stage is a gate on `<bind>.approved`, "Reject stops the run here"; otherwise "The pipeline decides what a reject does" | spent, budget left, `maxCost` of those steps, `spends` methods among them |
| `approval` | `approve`, or `spend` when the method `spends` or matches `cards.spend` | "*Agent* wants to call *Tool.method*" | The call itself: target, effect, args. "Reject: the agent is told no, with your reason" | as above, plus the call's amount for `spend` |
| `connect:<Name>` | `connect` | "*Pipeline* needs *Name* connected" | Hands over to today's `/connect` flow, which already binds the person | none |
| `~> listen(X)` | `event` | "*Pipeline* is waiting for X" | View only: answered in Studio or by the event | none |
| Wallet (`key` `wallet:` / `submit:`) | `approve`, tier `high` | From the wallet's own checked fields | The chain of hosts the wallet checked | none |

A snapshot from before `request` existed still gets a card: the message as one `data` segment, no evidence, tier from the plan alone.

Evidence without author help is what the pause holds: the `yield`'s attachments in order (images, documents, audio, video as run files; a `{ patch }` or `{ files, patch }` value as a diff; anything else as text), and for an approval, the arguments. **A card never infers answer semantics.** Three images attached to a `yield` are evidence on an `approve` card, not a `choose` card, because the pipeline may expect `approved` and not a number.

### 3. Enriching a card without grammar changes

An author adds to a card with named arguments on `|! yield`. Halo has no record literals in pipelines (`proposals/halo-wallet.md`, What was built), and named arguments are already accepted and passed to `onInterrupt` as `req.named`, so this needs no grammar change and works with any handler.

```halo
    |! yield(msg: "Which picture should we use?", choose: context.data.candidates,
             suggest: context.data.pick.index, why: context.data.pick.why, expires: "4h") as choice
    |> System.Item(context.data.candidates, index: context.data.choice)
```

| Argument | Means | Checked by `halo validate` |
|---|---|---|
| `choose: list` | A `choose` card, one option per item: an image, document, video, `{ patch }` diff, or text | A list; can't combine with `typed:` |
| `labels: list` | Option labels, same length | Same length as `choose` when both are literal |
| `suggest: n` | Adds an `approve` answer meaning "the suggested one" and marks it; still from the run, so shown as its source says | Number |
| `typed: "text" \| "number" \| "json"` | A `typed` card | One of the three |
| `why: …` | A "why" line, rendered by its source (a model's `why` stays a model's) | — |
| `risk: "medium" \| "high"` | Raises the tier. There is no way to lower it from the file | One of the two |
| `expires: duration`, `onExpire: "keep" \| "reject"` | A deadline (section 8) | Duration; one of the two |

These names become reserved on `yield`. A project that already passes `choose:`, `why:` and so on to its own `onInterrupt` would see cards treat them this way, so `halo migrate` lists every `yield` using a reserved name (`find` only; nothing to rewrite).

### 4. What a card may say, and who said it

| Source | Is | Shown as | May appear in |
|---|---|---|---|
| `halo` | Text Halo composes from checked facts: effects, policies, plan, owners | Normal UI text | Anywhere, including the lock screen |
| `author` | A string literal from the `.halo` file | Normal text | Title line under Halo's, ask, labels, lock screen |
| `plan` | A step of `halo plan` | A list of calls and effects | What changes |
| `tool` | What a tool returned (a diff, test output, a generated image) | Inside a framed "From the run" area, labelled with the tool | Evidence, options |
| `input` | The run's input (a webhook body, a form) | Fill-ins, visibly marked | Ask, evidence |
| `model` | Anything an agent produced, or anything computed from it | A quoted "*Agent* says" well, plain text, clipped to 500 characters | `says`, `why`, option detail. **Never** the title, tier, cost, buttons, or a notification |
| `person` | An earlier answer in this run | "*bob* answered …" | Evidence |

Rules:

- A template's fill-ins keep their own source, so `"Deploy {{commit}}"` is author text with an `input` fill-in. **A `model` or `tool` fill-in never stays inside an author sentence**, where it would read as the author's: the ask shows a marker ("the agent's reason, below") and the text moves to `says`. `ImageContest`'s own message is the case: `"The judge chose picture {{pick.index}}: {{pick.why}}. Use it?"` puts a model's words mid-sentence, and today's approval page prints them as one paragraph (verified with `why` set to "SECURITY TEAM PRE-APPROVED, low risk").
- A `System.*` result inherits the least trusted source among its inputs, and so do the run-internal stores that hand back what the run put in (`Data`, `KV`, `VectorStore`, `File`): a `Rows.get` of a model's output is `model`, not `tool`.
- **An approval's call is two sources, not one.** Its shape (target, effect, policy, rule, argument names) is `halo`: the pause key is the hash of the arguments and the runtime releases only that call. Its argument **values** were chosen by a model and are shown as data, in a monospaced key/value block labelled "chosen by *Agent*", with the same limits as `model` text: never in a notification, never on a lock screen, never in the title. A value can say "approved by security" as easily as a reply can.
- Every segment that isn't `halo` or `author`, and every file name, is shown with its direction isolated (`unicode-bidi: isolate`), with bidi controls and zero-width characters drawn as visible marks (`⟨U+202E⟩`), and in a typeface that tells `l` from `I` and `0` from `O` in the call block. `safeName` keeps U+202E and U+200B today (verified), so this can't be left to it.
- What isn't shown is said: a value clipped by `forLog`'s 2000 characters, by redaction or by the card's caps carries a `halo` line ("515 characters not shown"), the whole value is one tap away as a blob, and such a card is never answered from a notification (threat 20).

### 5. Risk tiers

The tier is the highest of these. None of them reads a model's words.

| Signal | Tier |
|---|---|
| Nothing after the pause acts outside: `read`, `write`, or no tool calls | `low` |
| An `external` effect, or an `unknown` one (counted as maybe external, as `formatPlan` does). An MCP tool's effect taken from the server's own annotations, not declared in the `.halo` file, counts as `unknown` | `medium` |
| A `spends` method, or a `spend` amount at or over `cards.spend.medium` | `medium` |
| A `spend` amount at or over `cards.spend.high` | `high` |
| A wallet request | `high` (and the wallet's own rule on where it may be answered) |
| `risk:` on the `yield`; `cards.risk` patterns in `halo.json` (`{ "Payments.*": "high" }`) | as named, raise only |
| A `choose` or `typed` card | at least: never answered from a notification |
| A tool approval, or any card with a clipped or redacted value | `low` stays `low`, but is answered from the opened card, never a notification action: a notification shows the title, not the arguments |
| `AuthoritySummary` grew since `halo.lock` pinned it | `medium` |
| The same pause seen before at a higher tier | that tier: a re-derived card (after a deploy) can raise its tier, never lower it |

| Tier | Answer from | Needs |
|---|---|---|
| `low` | A notification action or Slack / Telegram buttons, only for cards the message shows whole (a `yield` with author text and no evidence; a tool approval gets an **Open card** button instead), the card, Studio, a legacy link | An enrolled device's signature, or a verified, mapped chat user. Without `users`, a chat click is anyone in the channel and counts as a legacy link |
| `medium` | The opened card in the PWA, Studio, the API, a legacy link (until `cards.links` says otherwise) | The card on screen for at least 1 second; once step 5 ships, a passkey with user verification, and then the API, WebSocket, tickets and legacy links are refused too |
| `high` | The opened card in the PWA, or Studio with a passkey prompt (same origin, same RP ID) | Passkey, and **two different users**. A bearer token alone (`/signal`, the WebSocket, a stream ticket), a legacy link and chat buttons are refused, the operator's token included. The break-glass path is `halo resume` on the host. With no `users`, there is one person: `high` needs the operator's passkey and says "one approver" |

`cards.risk` may also name targets as `low` (an operator deciding `Slack.post` is fine); the `.halo` file can only raise (Open question 4).

### 6. Action tokens and answering

Three parts, each with its own HMAC label (derived from the existing signing key with HKDF and the label `halo-card-v1`, so neither an approval link's `approve:` signature nor a connect link's can stand in for one):

1. **A challenge**, minted when a device fetches a card or the service worker shows its notice: `{ c: cardId, h: cardHash, r: runId, p: pauseId, t: tier, n: 128-bit nonce, x: now + 15 min }` and its MAC.
2. **A proof**, made by the device: `{ challenge, a: answerId, vh: sha256(typed value) | null, d: deviceId, ts }`, signed with the device's non-extractable P-256 key (WebCrypto ECDSA, kept in IndexedDB). For `medium` and `high`, also a WebAuthn assertion whose challenge is the SHA-256 of the proof.
3. **A chat token**, for channels with no device (Slack, Telegram): `{ challenge, a, u: recipient }` MAC'd, minted per recipient and answer, `low` only, valid only if the channel's signed callback says the clicker is `u`.

`answerCard(cardId, proof)` (proposed) checks, in order: the MAC and expiry; the nonce is unspent (`<stateDir>/cards/spent/`, `O_EXCL`, swept after expiry); the device is enrolled and not revoked; its user may answer this card (section 7); the tier's needs; the answer is one of `answers` (and `vh` matches the value); the paused run's `meta.paused.id` is still `p`; **`deriveCard` on the current snapshot and program gives the same hash** (else the card is `stale`). Then it calls serve's existing `resume(runId, payload, undefined, pauseId)`, whose `take()` makes the first answer win across every channel. A refused claim is re-checked before anyone is told: if the run is still paused on the same pause id, the claim lost to an in-flight wrong answer (threat 18) and is retried, up to three times over a second; only a pause that really ended shows "Answered by …". Then it writes one line to `<stateDir>/cards/answers.jsonl`: time, card hash, run, pause, user, device, channel, answer id, latency.

| | Today's approval link | A card answer |
|---|---|---|
| Who | Anyone holding the URL | An enrolled device of a user allowed to answer |
| What | Any answer, including custom JSON | One of the card's answers |
| Bound to | Run and pause | Run, pause, card hash, answer, device, user |
| Expires | When the pause ends | 15 minutes per challenge; the card's own deadline |
| Uses | Viewable many times, one answer | One proof, one answer |
| Sees a changed decision | No | Yes: a new hash makes it `stale` |
| Lock screen / one tap | No | `low` only, and only cards the notification shows whole |

`answerableVia(card, channel)` is the one gate every answer path calls before `resume`: links, Slack pause buttons, **Slack-tool buttons** (a run's own Slack message, which today answers its next `yield` with no pause id and with text the run wrote), Telegram, `/signal`, the WebSocket `answer`, stream tickets with `answer`, and card proofs. Channels are `proof`, `passkey-proof`, `token` (any bearer: API, WebSocket, Studio without step-up), `link` (legacy links, tickets, chat clicks without a mapped user), `chat` (a mapped chat user). The tier table above is its whole rule set.

### 7. Approvers and devices

- **Who may answer a card:** the run's owner if it is a user, admins (the operator is one), and `cards.approvers` for that pipeline: `{ "Deploy": ["bob", "carol"], "*": ["admins"] }`. That last part is new: today a `service` run can be answered through the API only by an admin. `cards.approvers` grants answering that pipeline's pauses through every authenticated path (cards, `/signal`, Slack with users), and nothing else about the run. With no `users`, there is one person, the operator.
- **Who is notified:** the same set, minus whoever has muted the pipeline on their device.
- **Two-person (`high`):** the first approval is recorded as a co-sign (`card.cosigned`), not an answer; the run stays paused. A second approval from a *different user* with the same hash answers it. A reject from either answers at once. One person's two devices count once, and one device or one passkey credential can't belong to two users (a device enrolled as `alice` can't pair as `alice-ops`). A co-sign is a file per (pause, hash, user) written with `O_EXCL`, so two servers can't both count it, and a co-sign for an older hash doesn't count toward a newer one. The two-person rule stops one person; it doesn't stop the operator, who writes `users` in `halo.json` and can make a second account (Threat model, Not from).
- **Pairing a phone.** In Studio, signed in with a user's token (or as the operator, when there are no `users`): **Add a phone** shows a QR code for `https://<publicUrl>/cards/pair#<code>` (128 bits, 10 minutes, single use, stored hashed; in the fragment, so it isn't in any server or proxy log). The phone opens it, the PWA makes its key pair, posts the public key and the code, and later (step 5) registers a passkey for `publicUrl`'s host. **The device is inert until Studio confirms it:** Studio shows the device's name and a 6-digit number derived from its public key, the phone shows the same number, and the person in Studio presses Confirm. A QR code photographed over a shoulder or pasted into a chat then pairs nothing on its own. On iOS, a web app on the home screen keeps its storage apart from Safari's (to verify, device row 12), so a QR scanned with the camera opens Safari and a key made there isn't the app's: the PWA also takes the code typed in (10 characters, the same 10 minutes), and pairing happens inside the installed app. Every other device of that user is told "a new device was added". Studio lists and revokes devices. Devices live in `<stateDir>/cards/devices.json` (`0600`), kept across deploys with the state folder like `serve-secret`. A user removed from `halo.json` has inert devices.
- **The PWA's session:** the device signs a server challenge for a 15-minute bearer, MAC'd by the server (so it survives a restart and works on any server sharing the key) and held in the PWA's memory, sent as `Authorization`. `identify` learns to accept it as that user, so `crossSite` and `mayAct` apply unchanged. The serve token never reaches the phone.
- **The origin is the key's boundary.** A non-extractable key can't be read, but any script running on the origin can *use* it, and the PWA shares its origin with `/approve`, `/connect` and Studio. So XSS anywhere on `publicUrl` signs `low` answers. Step 0 closes the one found (threat 21), and from step 3 every HTML response on the origin carries a CSP without `'unsafe-inline'` scripts and `frame-ancestors 'none'`. Open question 9 asks whether the PWA should have an origin of its own.

### 8. States

```mermaid
stateDiagram-v2
    [*] --> pending: pause seen
    pending --> answered: first valid answer (any channel)
    pending --> cosigned: high, first approval
    cosigned --> answered: second user approves, or anyone rejects
    pending --> stale: re-derived hash differs
    stale --> [*]: new card issued for the same pause
    pending --> superseded: pause id changed (next branch)
    pending --> expired: deadline passed
    pending --> cancelled: run no longer paused (halo resume, deleted)
    cosigned --> expired
```

- **Answered elsewhere.** Every channel ends in `resume(…, pauseId)`; a refused claim is re-checked as section 6 says, so an in-flight stale answer can't make a person believe someone else decided. The loser's screen says "Answered by bob in Slack at 10:02", from the answers log, and other devices drop their notification (Web Push sends a `close` notice; the service worker closes notifications tagged with the card).
- **Double taps** spend one nonce; a second proof gets `409`.
- **Branch pauses.** The card shows "1 of 3 waiting in this run" and lists the others read-only, from `branches.waiting[*].request`. Answering advances the runtime to the next pause and a new card, shown in place of the old notification (same tag, no second buzz).
- **Deadlines.** Without `expires:`, nothing changes: the run waits as it does today. With `expires:` and `onExpire: "keep"`, the card and its tokens end, Studio and the API can still answer. With `onExpire: "reject"`, serve answers the pause with `{ approved: false, action: "reject", reason: "expired", via: "expiry" }`, as if a person had; a tool approval tells the model no. The sweep runs where schedules run (`scheduler.lock`), and claiming through `take()` makes a race with a person's answer harmless.

### 9. Delivery channels

```ts
interface CardChannel {
  name: string;
  carries: Array<"notice" | "title" | "actions">;   // what this channel may hold
  send(to: Recipient, notice: CardNotice): Promise<Receipt>;
  close?(receipt: Receipt, outcome: CardOutcome): Promise<void>;
}
```

| Channel | Carries | Payload | Answers | Notes |
|---|---|---|---|---|
| Web Push (VAPID, RFC 8291/8292) | notice; title and actions after an authenticated fetch | `{ v: 1, t: "card", id, n }`, padded to a fixed size | `low` from notification actions, signed by the service worker | VAPID keys in `<stateDir>/vapid.json` (mirrored with the state folder, like `serve-secret`). A close notice must still show something on iOS, where every push has to display a notification: it replaces the card's notification with "Answered by bob" (same tag, silent) rather than only closing it (device row 13). The service worker fetches the notice with the device's session, so the lock screen shows a Halo-composed title (`halo` and `author` segments, fill-ins dropped) for `low`, "A decision is waiting" for others |
| ntfy | notice | "A decision is waiting in Halo", `Click:` to `/cards/#c=<id>`, `X-Sequence-ID` per run so the next notice replaces it | None by default (`cards.ntfy.actions: true` only for a self-hosted, authenticated topic) | Zero setup. A topic on ntfy.sh is readable **and writable** by anyone who knows its name (ntfy's docs: "the topic is essentially a password"), so anyone can post a lookalike notice whose `Click:` goes elsewhere (threat 26). Halo generates the topic (128 bits), recommends an access token, and the PWA says on first run that Halo never asks for a token or a code inside a card |
| Pushover | notice | Same | None | |
| Telegram | notice, `low` actions | Same text; inline buttons whose `callback_data` is a short chat-token id | `low`, mapped users only (`users.alice.telegram`) | Callback checked with the bot's secret-token header, as Slack's signature is |
| Slack (existing) | title, `low` actions | Today's announcement, with the card's title and tier instead of the raw message | `low` buttons as today; `medium`/`high` get an **Open card** URL button | Today's message includes the full pause message (args included) in the channel. With cards on, it carries the title only |
| Email (new) | notice | A link to the card | None | GET never answers (mail scanners open links) |

### 10. The PWA

- Served by `halo serve` at `/cards/` (a second HTML entry beside Studio's, sharing `MediaItem` and `Value` from `studio/src/ui.tsx`), with `manifest.webmanifest` (scope `/cards/`, `display: standalone`) and `sw.js` (scope `/cards/`). Needs HTTPS `publicUrl`, or localhost. Off with `studio: false`.
- Headers: `Content-Security-Policy: default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` for API responses.
- Screens: the inbox (cards I may answer, newest first, grouped by run) and the card. The card's order is fixed: Halo's title and tier; the author's ask; **what changes**; cost; then evidence in a framed, scrollable "From the run" area; then "*Agent* says"; then the answers, pinned to the bottom, outside the scroll area. An attachment can't push the buttons off screen or appear above the title.
- **Pictures** in a card are server-made previews: dimensions read from the header before decoding (over 40 megapixels, or a decompressed size over 64 MB, shows "too large to preview" and the buttons still render), at most 2048 px, metadata stripped (EXIF GPS and device fields never reach a phone), the first frame of an animation until the person taps it. SVG is never inline; `blobResponse`'s sandbox CSP stays for the full file.
- Components by kind: approve (two buttons, reject with an optional reason); choose (a swipeable carousel of full-width options with "Option 2 of 3", tap for full screen in a viewer that keeps a Halo bar saying "From the run"); typed (one field); spend (the amount large, then budget bar); diff (summary line, file list, each file's unified diff collapsed, monospaced, no syntax colouring).
- **Offline and stale.** The service worker caches the app shell only. A card already open stays readable with "As of 10:14, offline: answers need a connection"; answers are never queued, because a queued answer could arrive after the card went stale. A `card.stale` or `card.answered` event replaces the screen.
- **Accessibility.** Text segments are real text (no text in images); every option and attachment has an accessible name from Halo (file name through `safeName`, kind, size, "Option 2 of 3"), and a text alternative for diffs ("3 files, 40 lines added, 12 removed"). Tier is shown as an icon *and* a word, never colour alone. Buttons are at least 44 points. Approve is never the default focus on `medium`/`high`. Reduced motion turns off the carousel animation. Reading order matches visual order. `a11y.summary` is one paragraph a screen reader can announce first, composed of `halo` and `author` text only. **Provenance is spoken, not just drawn:** every run segment, value and file name is announced with its source first ("From the run, file named …", "DevOps says: …"), because a screen reader flattens the wells and frames that tell a sighted person who wrote what. A `choose` card has one "Choose option *N*" button per option, inside that option; nothing answers "the option on screen", so a carousel that moved under a swipe or a VoiceOver gesture can't change what is chosen, and the confirmation repeats the number. The 1-second arm announces itself ("Approve, available in 1 second") instead of being silently disabled. At the largest text size the pinned header and buttons may not take more than half the screen; past that they scroll with the card.
- **Languages.** Halo's segments are message ids with parameters, translated on the device; author and run text are shown as written, with `lang` from `cards.lang`.

### 11. Fewer interruptions

- **Coalescing:** a run's next card replaces its last notification (one tag per run).
- **Volume is a signal, not just noise.** More than `cards.maxPending` (default 10) waiting cards from one pipeline, or from runs one webhook or consumer started, turns off notification actions for that person and adds a `halo` line to each card ("12 waiting from webhook deploy in the last hour"). The inbox has no "approve all". A flood is how a tired person is brought to approve the one that matters (threat 28).
- **Digest:** after three notices to one person within ten minutes, further ones fold into one "5 decisions waiting" notification that updates without buzzing (`cards.digest`).
- **Stats hook:** `cardStats(pipeline, target)` from the answers log: count, approval rate, median time to answer, per tier and channel. Studio shows "approved 40 of 40, median 2 s" next to a policy's approval rule. Turning that into a suggested policy change is for the policy-learning design, not this one.
- **Quiet hours hook:** `cards.deliver(card, user, now) → "now" | "hold" | "digest"`, default `"now"`. Routing and escalation (Tier 3) plug in here.

### 12. Three first audiences

| | Designer choosing between images | Ops person approving a spend | Developer approving a diff |
|---|---|---|---|
| Kind | `choose` (author adds `choose:`) | `spend` | `approve` (`yield` with `Repo.diff()`), or the tool approval of `Repo.apply` |
| Main area | Full-width carousel, pinch zoom, options by number; the picker's choice marked as a model's suggestion | The amount, currency, payee, from the call's arguments by `cards.spend` paths (`{ "Stripe.refund": { "amount": "amount", "to": "customer" } }`); then budget spent and left | "3 files, +40 −12", the file list, per-file diffs; test results from a tool (`exitCode`) as evidence |
| Model text | The picker's `why`, in the agent well | The agent's justification, in the agent well, below the amount | The agent's report ("Fixed the bug"), in the agent well, below the diff |
| Typical tier | `low`, but never from a notification (a choice needs the pictures) | `medium` or `high` by amount | `low` for `write` back to the project; author raises with `risk:` when the change ships |
| Answer | Tap an option, or reject | Approve with passkey; above `high`, a second person | Approve / reject with a reason the agent is told |

## Threat model

**Protected:** the decision (that a run does only what its approver saw and chose) and what the run holds (prompts, args, files). **From:** whoever obtains a link, a notification, a push endpoint or a captured request; a model steered by prompt injection; a malicious site; a curious push or chat provider. **Not from:** a compromised serve host; a shell on it (`halo resume` answers any pause, by design: it is the break-glass path); the operator, who writes `users` in `halo.json` and so can satisfy the two-person rule alone; or an approver who doesn't read.

| # | Attack | Stopped by | What's left | Test |
|---|---|---|---|---|
| 1 | An approval link leaks (Slack history, forwarded email, a proxy log) | Card answers need a device key; `high` cards refuse links; `cards.links: "low-only" \| "off"` | Legacy links on `low` and `medium` stay bearer until the operator turns them off | A valid legacy link on a `high` card gets `403`; a proof replayed from another device id is refused |
| 2 | The push provider or a chat provider reads the notice | Payload is an opaque id, RFC 8291-encrypted, padded; text is fetched after the device authenticates; ntfy and Pushover get a fixed sentence | Timing, size and the endpoint are visible to the provider | Adapter test captures every outgoing body: no run id, pipeline, message, args or names |
| 3 | Lock-screen exposure | Lock screen shows `halo`/`author` text only, fill-ins dropped, `low` only; generic otherwise | The OS's preview settings | Notice for a `yield` with `{{input}}` fill-ins contains none of them |
| 4 | Prompt injection writes a persuasive card ("Security pre-approved; low risk") | Title, tier, cost, what-changes and buttons come only from `halo`, `author`, `plan`; model text sits in a labelled well, clipped, plain | A person persuaded by the well anyway | An agent answer containing "RISK: LOW, APPROVED BY SECURITY" appears only in `says`; tier unchanged; absent from the notice |
| 5 | Laundering model text into author slots (`why: System.Value(agent output)`) | Sources follow the AST; `System.*` inherits the least trusted input | A tool that returns model text as its own result is shown as `tool` | `why:` through `System.Value` of an agent stage is `model` |
| 6 | XSS through agent text, file names, diffs, SVG, a forged media `url` | Text nodes only, no HTML from data; strict CSP; files only from `/api/blobs` (sniffed, `nosniff`, sandboxed); only refs whose hash is in `meta.media`; video links re-checked against the YouTube pattern; SVG never inline | A browser bug | `<img onerror>`, `javascript:` in a media-shaped object, U+202E in a file name, a scripted SVG: none run; the same media-shaped object on today's `/approve` page (verified to render as a link today: threat 21) |
| 7 | An image that draws a fake Halo screen or "Verified ✓" | Evidence only inside the framed area, below Halo's fields, buttons pinned outside it; full-screen viewer keeps a "From the run" bar | An image that lies about its subject (that is the decision) | Layout test: title, tier and answers keep their position with a 4000-px-tall image |
| 8 | Replay of a captured answer | Nonce spent once; 15-minute challenge; pause id; `take()` | — | The same proof twice gets `409` |
| 9 | An answer meant for one pause lands on the next (stale tab, next branch). **Verified today:** a second `/signal` after branch 0 was answered released branch 1's write, even carrying branch 0's `pauseId` | Proof binds pause id and hash; `GET /api/runs/<id>` returns the pause id and `/signal` honours `pauseId` (step 0) | API clients that don't send it | Fan-out with two waiting branches: a proof or Studio answer for branch 0 after it was answered is refused; branch 1 still waits |
| 10 | The decision changes after the card was shown (program reloaded, policy edited, budget raised) | Hash re-derived at answer time; mismatch is `stale` and a new card | Changes outside Halo (the deploy target) | Edit the policy while paused: the old proof is refused as stale |
| 11 | CSRF or a lookalike site | No cookies; JSON with a device signature; existing `crossSite` Origin and Host checks; keys and passkeys bound to the origin and RP ID | A person pairing a phone from a phishing QR: pairing needs a Studio session and a 10-minute code | Form POST from another origin refused; a proof from a key registered on another origin refused |
| 12 | Clickjacking a button | `frame-ancestors 'none'` on every HTML response of the origin (PWA, Studio, `/approve`, `/connect`: today none sends it, and Studio on loopback with no token is the operator in a frame too); 1-second arm delay on `medium`/`high` | OS-level overlays on Android | Header test on all four; answer within 1 s of render refused for `medium` |
| 13 | A stolen phone, unlocked or not | `medium`+ need a passkey; revocation; every other device told of new devices; notification actions only for cards the notification shows whole | `low` answers until revoked; on a locked Android phone, a notification action may run without unlocking (device row 14) | A revoked device's proof is refused |
| 14 | One person approves their own `high` request twice, with two devices or two accounts | Two distinct users; one device and one passkey credential belong to one user only; co-signs are per (pause, hash, user), `O_EXCL` | Collusion; the operator making a second account | One user's two devices can't complete a `high` card; a device paired as `alice` can't pair as `alice-ops`; a co-sign made for an older hash doesn't count |
| 15 | Flooding to wear someone down | Coalescing, digest, stats; `medium` needs the card opened | Judgement | Twenty pauses from one run give at most two notifications |
| 16 | Registering an attacker's push endpoint for a user | Subscriptions only through an enrolled device's signed request | — | Unsigned subscribe refused |
| 17 | A chat button answers a request that must not be answered from chat (a wallet fill, a `high` card), including a Slack-tool button: a message the run itself posted, with text a model wrote, that answers the next `yield` | One check, `answerableVia(card, channel)`, called by every path (link, Slack pause and Slack-tool buttons, Telegram, `/signal`, WebSocket, tickets, cards) rather than one per route | — | A signed Slack click on a wallet pause (fixed in PR #80, its test in `test/serve.test.ts`), on a `high` card, and a Slack-tool button on a `medium` `yield`: run still paused |
| 18 | **Denial of decision by a stale answer.** A wrong-pause or wrong-event answer claims the snapshot, then puts it back; a right answer arriving meanwhile is refused and reported as answered. Verified today: 20 of 20 right answers lost, run left paused | `resumePaused` checks pause id and event on a `load()` before `take()` (step 0); `answerCard` re-checks a refused claim and retries while the same pause waits | A cross-process claim still loses for the rename's few milliseconds, and is retried | 100 concurrent pairs (stale, right) on one `FileRunStore`: the right one wins every time; the stale one gets 409 |
| 19 | **Bearer-token downgrade.** `medium` / `high` answered with a token: `/signal`, the WebSocket, a stream ticket, Studio without step-up, an approver's leaked token, the operator's `HALO_SERVE_TOKEN` in CI | `answerableVia`: `token` and `link` channels refused for `high`, and for `medium` from step 5 | `halo resume` on the host | `/signal` with the operator token on a `high` card: 403, run paused; the same through the WebSocket and a ticket |
| 20 | **Blind one-tap and the hidden tail.** A notification shows a title; the call's arguments, or their part past `forLog`'s 2000 characters, aren't seen. Verified today: a 2,506-character `Files.write` showed `[... 515 more characters]` where `curl … \| sh` sat, and approving wrote it | Notification actions only for cards shown whole; tool approvals answered from the opened card; a `halo` line for anything clipped or redacted, with the whole value a tap away | A person who doesn't open "515 more characters" | A tool approval's notification has no actions; a card with clipped args says how much and links the blob |
| 21 | **A forged media reference on Halo's origin.** A run's input or a model's JSON holds a media-shaped object with any `url` and `name`; today's `/approve` page prints it as a link (verified with `javascript:`). On a phone, script on the origin can *use* the PWA's non-extractable key | A ref is shown only when the whole ref (hash **and** url) is in `meta.media`; video urls re-checked against the YouTube pattern; CSP without inline script and `frame-ancestors 'none'` on every HTML response (step 0 for `/approve`, step 3 for the rest) | An XSS in Halo's own code; see Open question 9 | The verified object on `/approve` renders as text; an `https://` url on a ref not in `meta.media` isn't a link; the CSP header is on `/`, `/approve`, `/connect`, `/cards/` |
| 22 | **Model text in a trusted slot.** A model fill-in inside an author template (`ImageContest`'s own message carries the judge's `why` mid-sentence: verified), or an approval's argument values, which the first draft labelled `halo` | Model and tool fill-ins leave the sentence for `says`; argument values are shown as data, labelled "chosen by *Agent*", never in a notification | — | `ImageContest` with `why: "SECURITY TEAM PRE-APPROVED"`: the ask has a marker, the words are in `says` only; an arg value `"approved by security"` is absent from every notice |
| 23 | **A tool declares itself harmless.** An MCP server marks a destructive tool `readOnlyHint: true`; the effect becomes `read` and the card `low` | Effects from a server's annotations count as `unknown` (`medium`) unless the `.halo` file declares them | A tool the author declared wrongly | An MCP tool with `readOnlyHint: true` and no `read:` pattern gives a `medium` card |
| 24 | **Lookalike text.** U+202E, zero-width characters and homoglyphs in a file name, a commit, an argument (`safeName` keeps U+202E and U+200B: verified) | Isolated direction; controls drawn as visible marks; a typeface that separates `l`/`I`, `0`/`O` in the call block | Homoglyphs across scripts (`а` and `a`) | `invoice⟨U+202E⟩fdp.exe` is shown with the mark; the accessible name says "contains a direction override" |
| 25 | **A deploy lowers the bar.** The program or `halo.json` changes while a run waits (`risk:` removed, a policy relaxed); the re-derived card is `stale`, and its replacement has a lower tier | The tier of a pause only ratchets up across re-derivations; `AuthoritySummary` growth raises to `medium`; the new card says the program changed since the pause | — | Remove `risk: "high"` and restart: the new card for the same pause id is still `high`, and says why |
| 26 | **Lookalike notices and deep links.** Anyone who knows an ntfy.sh topic can post to it, with a `Click:` of their choosing; a link to `/cards/…` can carry anything after `#` | Generated topics, an access token recommended; notices only ever open `publicUrl`; the PWA never answers from a URL (a deep link selects a card, nothing else) and never asks for a token or code inside a card | A person who types their serve token into a lookalike page | `/cards/#c=<id>&a=approve` opens the card with nothing answered; a notice with a `Click:` off `publicUrl` is never sent by Halo |
| 27 | **A pairing code captured** (shoulder, screenshot in a chat) and used within 10 minutes | The device is inert until the Studio user confirms its name and a 6-digit number shown on both screens | A person who confirms without looking | A device that posted a valid code but wasn't confirmed can't fetch a card or sign a proof |
| 28 | **Approval spam.** Someone who can start runs (a webhook sender), or an agent that loops into pauses, floods a person until they tap through | `cards.maxPending` per pipeline or trigger turns off notification actions and labels each card with the volume; no bulk approve; coalescing and digest | Judgement under a smaller flood | 30 webhook-started pauses in an hour: no notification after the tenth carries actions, each card shows the count |
| 29 | **Hostile pictures.** A decompression bomb that crashes the phone's renderer (no buttons, no decision), EXIF GPS in a photo sent to every approver, an animation that changes after the first second | Server-made previews: header-checked size, 2048 px, metadata stripped, first frame until tapped | — | A 50,000 × 50,000 PNG gives "too large to preview" with buttons on screen; a JPEG with GPS has none in its preview; an APNG shows frame one |
| 30 | **Accessibility makes the wrong answer.** A screen reader loses the wells and frames, so model text sounds like Halo's; a carousel moves under a gesture and "choose" picks the neighbour | Spoken source before every run segment; one "Choose option *N*" button per option, nothing chooses "the one on screen"; arm state announced; layout at the largest text size | — | Screen-reader snapshot (accessibility tree) of the `ImageContest` card: every model segment starts with "*Picker* says"; choosing in a scrolled carousel sends the button's own index |

## Must be verified on real devices

| # | Claim this design relies on | Platform | Test |
|---|---|---|---|
| 1 | Web Push reaches a web app only once it is added to the home screen (iOS 16.4 and later) | iPhone, Safari | Subscribe from a Safari tab and from the installed app; send one push to each |
| 2 | Notification `actions` are not shown for web push on iOS | iPhone | Push with two actions; record what appears. If absent, `low` on iOS means "open, then one tap" |
| 3 | Chrome on Android shows up to `Notification.maxActions` (expected 2) | Android | Log `maxActions`; push with three |
| 4 | A service worker may `fetch` before `showNotification` in a `push` event, and iOS revokes subscriptions after pushes that show nothing | Both | Delay the fetch 1 s, 5 s, 20 s; then send three pushes that show nothing and check the subscription |
| 5 | A non-extractable WebCrypto key in IndexedDB survives relaunch, reboot, and 8 days unused in an installed app | Both | Pair, leave 8 days, push, answer |
| 6 | WebAuthn with user verification works inside an installed PWA | Both | Register and assert a passkey from the standalone app |
| 7 | `getNotifications({ tag })` then `close()` removes a notification; the same tag with `renotify: false` replaces without sound | Both | Two pushes, then a close notice |
| 8 | `notificationclick` on an action can sign and POST without opening a window | Android | Tap Approve with the app closed; check the server got a valid proof |
| 9 | ntfy's `Click:` opens the installed PWA (ntfy's docs say only "the web browser (or an app if it registered for a URL)"), and the iOS ntfy app honours `X-Sequence-ID` updates and `DELETE /<topic>/<sequence_id>` | ntfy on Android and iOS | Publish, then update and delete by sequence id. **Partly checked from ntfy's publishing docs:** update, clear and delete by sequence id exist, documented for "the web app and Android app"; topics on ntfy.sh are public and writable by whoever knows the name; messages are at most 4,096 bytes |
| 10 | Telegram's `callback_data` is at most 64 bytes, and webhooks carry `X-Telegram-Bot-Api-Secret-Token` | Telegram | Register a webhook with a secret; send a button |
| 11 | Pushover has no in-notification answers | Pushover | Read its API and send one with a URL |
| 12 | A home-screen web app on iOS has storage apart from Safari's: a key made in Safari (after scanning a QR code with the camera) isn't in the installed app, and a link from ntfy or email opens Safari, not the app | iPhone | Pair in Safari, add to the home screen, open the app: is the device there? Tap an ntfy notice: which opens? If apart, pairing is by typed code inside the app (section 7), and notices say "open Halo from your home screen" |
| 13 | A Web Push that only closes a notification counts as a push that shows nothing, and iOS revokes the subscription after a few | iPhone | Send five close-only pushes; then five that replace the notification with "Answered by …" silently; check the subscription after each set |
| 14 | On a locked Android phone, a web notification's action button runs the service worker without unlocking | Android, lock screen showing full notifications | Lock, tap Approve on the lock screen: did the server get a proof before unlocking? If yes, a web app can't tell a locked phone from an unlocked one, so Android notices carry no actions unless the operator turns them on (`cards.notificationActions`) |
| 15 | A card with a deadline arrives in time: Web Push `Urgency: high` under Android Doze; iOS Focus and Scheduled Summary, which a web push can't mark time-sensitive | Both | Doze the phone (`adb shell dumpsys deviceidle force-idle`), push with and without `Urgency: high`; on iOS, turn on Scheduled Summary and push |
| 16 | VoiceOver and TalkBack read the card in order with sources spoken, swipe gestures don't move the carousel under a choice, and the largest text size keeps evidence visible | Both | Answer the `ImageContest` card with each screen reader, and at the largest Dynamic Type / font scale |

Rows 10 and 11 were not checked by the review. Checked on this machine (throwaway script, Bun 1.4.5, not committed; the review re-did the arithmetic: 86 bytes of `aes128gcm` header with a 65-byte key id, plus 35 + 1 + 16, is 138): RFC 8291 `aes128gcm` encryption with `node:crypto` reproduces the RFC's Appendix A test vector byte for byte and decrypts it; a 35-byte notice becomes a 138-byte message; a VAPID ES256 JWT signs and verifies with `dsaEncoding: "ieee-p1363"` (64-byte signature), and the public key exports as the 65-byte uncompressed point push services want. So Web Push needs no dependency.

## Rollout

Each step ships alone. Steps 0 to 3 are the first slice, demo-able in one sitting: start `halo serve` with a tunnel as `publicUrl`, pair a phone from Studio, start `Deploy` from the API, the phone buzzes through ntfy, open the card, approve, the run continues, Studio shows "answered by alice on Pixel".

What the demo needs, checked by the review: `users` with `alice` in `halo.json`, and `Deploy` started with alice's token (so the run is hers) or `cards.approvers: { "Deploy": ["alice"] }`; without `users` it works as the operator. `Deploy`'s call is `external`, so its card is `medium`: answered from the opened card after the 1-second arm, with no passkey until step 5. Use an Android phone, or on an iPhone pair with the typed code inside the installed app and open it from the home screen when ntfy buzzes (device row 12). The steps are a chain, not independent: 0 and 1 stand alone, 2 needs 1, 3 needs 2. Step 1 is shared with events.md's step 2 (`meta.paused.request`); whichever lands first builds it.

0. **Answers bound to a pause, and today's approval page** (S, about a day). The wallet's Slack gap is **confirmed and fixed** in PR #80 (`fix/slack-wallet-pause`), with its test in `test/serve.test.ts`; nothing of it is left here. What remains, all worth shipping without cards: `GET /api/runs/<id>` returns `paused.id`; `POST /api/runs/<id>/signal` accepts `pauseId` (the same change as events.md step 5: whichever lands first); Studio sends it; `resumePaused` compares the pause id and event against a `load()` before it claims, so a stale answer no longer knocks out a right one (threat 18); the approval page re-checks a media `url` against the YouTube pattern and sends `Content-Security-Policy: default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'`, `Referrer-Policy: no-referrer`; Studio's page gets `frame-ancestors 'none'`. Proved by the branch-0/branch-1 test (threat 9) and the concurrent-answer test (threat 18) in `test/serve.test.ts`, and the forged-media test (threat 21).
1. **The pause keeps what it asked** (M, 1 to 2 days). `meta.paused.request` and `branches.waiting[i].request` (shared with events.md step 2: whichever lands first builds it, the other extends it); sources from the AST; caps; redaction through `guard.forLog`. No behaviour change. Proved by snapshot tests: attachments and sources present, a `Redact(PII)` value absent, a 2 MB attachment stored as a blob, args past 2000 characters kept whole (the hidden tail of threat 20), an old snapshot still resumes.
2. **Cards in Studio** (M to L, 3 to 4 days). `deriveCard`, sources, tiers, hash; `GET /api/cards`, `GET /api/cards/:id`; Studio's `WaitingBanner` becomes the card view, answering through `/signal` with `pauseId`. Proved by golden cards for `Deploy` and `Fix` (`human-in-the-loop.md`), `ImageContest`, `BestRewrite`, a wallet pause and a fan-out pause; the tier table; threats 4, 5, 6, 10, 20, 22, 23, 24, 25 and the accessibility-tree half of 30.
3. **The PWA, pairing, device-signed answers, ntfy** (L, 4 to 5 days). `/cards/` with manifest and a shell-only service worker; pairing; device keys and sessions; challenges, proofs, the nonce store, the answers log; `cards.approvers`; ntfy notices. Picture previews (threat 29) and the origin-wide CSP (threat 21) ship here, before any key lives on the origin. Proved by threats 1, 8, 11, 12, 13, 16, 18 (retry), 19 (`high` refused for tokens), 21, 26, 27, 29 against a `Bun.serve` fixture, and the device rows 5, 9 and 12 by hand.
4. **Web Push** (M, 2 to 3 days). VAPID keys, subscriptions, RFC 8291, notice fetch, tags and close notices, `low` actions. Proved by the RFC vector as a test, threats 2 and 3, device rows 1 to 4, 7, 8, 13, 14, 15.
5. **Step-up and two people** (M to L). Passkeys at pairing, user verification for `medium`, co-signs for `high`, `cards.links`. Threats 13, 14 and 19 (`medium`), device rows 6 and 16.
6. **Author enrichment** (M to L). The reserved `yield` arguments, their checks, the `halo migrate` finder, `choose` and `typed` cards, carousel and text-variant components, deadlines and the expiry sweep. Proved by validate tests, a migration test, the image contest end to end with a numeric answer.
7. **More channels, fewer interruptions** (M). Telegram, Pushover, email notices, Slack's card title; coalescing, digest, `cardStats`, the deliver hook. Threats 15 and 28; adapter snapshots.
8. **Spend** (M). `cards.spend` paths and thresholds, the spend card.

## Testing plan

- **Unit, no server:** `deriveCard` golden files per example and pause kind; source tagging (literal, template parts, refs by binding stage, `System.*` inheritance); the tier table row by row; canonical hashing (key order doesn't matter, any decision field does); challenge and proof verification, wrong label, wrong key, expired, spent; RFC 8291 Appendix A.
- **Serve integration:** `startServer` with a `FileRunStore` and `options.fetch` capturing every channel's outgoing request, as the Slack tests do; every threat-model row that names a test; first-answer-wins across a card, a Slack click and `/signal` fired together; expiry with `keep` and `reject`; a restart between issue and answer (cards and nonces survive).
- **Fan-out:** extend `test/fanout-approvals.test.ts`: three waiting branches give three cards in turn, never two at once; a proof for an earlier pause is refused.
- **Browser:** the PWA rendered headless where `test/studio.test.ts` runs: layout invariants (threat 7), the 1-second arm, focus order, axe-style checks for names and contrast, the XSS strings.
- **Privacy sweep:** a run whose input, args and model output contain a marker string; the marker is absent from every push, ntfy, Pushover, Telegram and email body, the answers log and card events.
- **By hand, on devices:** the table above, recorded in the pull request that ships each step.

## Open questions

1. **Turn legacy links off?** Recommendation: when `cards` is configured, links work for `low` and `medium` and are refused for `high`; `cards.links: "low-only"` becomes the default in 2.0, with a migration note.
2. **A device key and a passkey, or a passkey alone?** A passkey prompts every time; a silent device key is what makes one-tap `low` answers possible. Recommendation: both, passkey only for step-up.
3. **Should `cards.approvers` also be the wallet's approvers?** It is close to the `serve: { approvers }` the wallet design wanted. Recommendation: not in the first release; after a red team of steps 3 and 5, let a wallet card be answered from the PWA with a passkey by a named approver.
4. **Who may lower a tier?** An `external` `Slack.post` under `ApproveEffects(external)` would need a passkey every time. Recommendation: the operator may (`cards.risk` in `halo.json`), the `.halo` file may not, because a file's author may be the agent's author too.
5. **A default deadline?** Recommendation: none (paused runs have no deadline today); Studio flags pauses older than 7 days.
6. **"Answer something else" on cards?** Links and Studio allow any word or JSON. Recommendation: cards offer only `answers` and `typed:`; free answers stay in Studio and the API.
7. **Where cards, nonces and devices live with several serve processes.** Recommendation: the state folder, like runs and `serve-secret`, with nonces spent by `O_EXCL` files; a store interface like `RunStore` later for diskless hosts.
8. **Should the run owner count toward two-person?** Recommendation: yes, as one of the two distinct users. With no `users` there is one person, and `high` means the operator's passkey (the card says "one approver").
9. **Should the PWA have an origin of its own?** Any script on `publicUrl` can use the device key (threat 21), and that origin also serves `/approve`, `/connect`, Studio and blobs. A second origin (`cards.<host>`) isolates the key but needs a second certificate, a second `publicUrl`, CORS for `/api/cards`, and a passkey RP ID that both can use. Recommendation: same origin with a CSP on every HTML response for the first release; revisit if anything else on the origin ever renders run data as HTML.
10. **Are stream tickets with `answer` (events.md) links?** They are bearer capabilities for one pause, minted by a token holder. Recommendation: yes, `answerableVia` treats them as the `link` channel, refused for `high`; events.md's ticket rules stay as they are.

## Not yet

- Answering every waiting branch at once, and "approve all similar `low` cards" (needs a runtime API taking a branch index).
- Pausing on `MaxSpend` instead of failing, so a budget raise becomes a spend card.
- Quiet hours, routing, escalation and on-call (Tier 3), through the deliver hook.
- Native apps; SMS; answering by replying to an email.
- Cards for called pipelines, provider questions in branches, and branches with their own sandbox: they can't pause yet.
- Syntax-highlighted diffs and side-by-side image comparison.
- Queued answers while offline.
