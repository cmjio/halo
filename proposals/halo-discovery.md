# Halo to Halo: discovery and calls between instances

| | |
|---|---|
| Status | Phases 1 to 3 are built (see [As built](#as-built)). The rest isn't |
| Date | 3 December 2026 |
| Builds on | `halo serve` (`src/serve/server.ts`), the MCP server and client (`src/serve/mcp-server.ts`, `src/runtime/mcp.ts`), `halo plan`, the fence, `halo.lock`, hosted packages (`src/serve/package.ts`), users and run owners, run callbacks and signing (`src/runtime/signing.ts`), idempotency keys, `Halo-Dry-Run` |
| Related | [mcp.md](mcp.md) (pinning and trust), [halo-cloud.md](halo-cloud.md) (registry, hosting), [keys-and-signing.md](keys-and-signing.md) |

This lives outside `docs/` because everything under `docs/` is published to halolang.com. The finished feature is documented in [Halo to Halo](../docs/guide/integrations/halo-to-halo.md); this file keeps the reasoning.

## As built

What shipped follows this proposal, with these differences. Where they differ, the docs are right.

| Proposal | Built |
|---|---|
| `expose` gates `/api`, `/mcp` and the manifest for every caller | It limits **peers** only. The operator and users hold tokens for the whole instance. Peers get a small API (manifest, pipelines, plan, start, result, stop, `/mcp`) and 403 elsewhere |
| `halo lock remote`, `halo diff remote` | `halo remote lock`, `halo remote diff`, `show`, `list`, `add` |
| `effectsDigest` includes `maxCost` | It does not: a model swap that makes a run cheaper shouldn't need a new pin. Cost is its own check. A caller sends `Halo-Max-Cost` (its own `maxCost:`), and a cost change counts only above 10% |
| A remote pause returns the remote's approval link | A peer is **never given the link**: it lets whoever opens it answer the pause, and that is the owning department's to do. The remote announces the pause in its own channel |
| Caller pauses on a remote pause | It waits `hold_ms`, then pauses through the ordinary approval path (*approve* means check again, *reject* cancels the remote run). Stages that can't pause keep waiting until `max_ms` |
| `Halo-Budget` on the remote run | A run stops with a `Halo-Budget` policy violation before a model call that would start past the cap |
| `Halo-Call-Chain`, depth limit (default 4), loops refused with 508 | As proposed, for runs started over the API. A run started over `/mcp` starts a chain of its own |
| Peers read a run's state | `GET /api/runs/<id>/result` only: a run's events hold prompts and tool outputs |
| The lock is keyed by `file#Tool` | Keyed by the remote's name (or address), so two tools for one instance share a pin and `halo plan` can find it from the declaration's settings |
| `halo.lock` `remotes` | Added, and kept by `halo add`, `halo install` and every other lock write (the writer used to drop unknown sections) |

A2A, which this proposal left for later, is built as a separate layer ([A2A](../docs/guide/integrations/a2a.md)): an agent card and `/a2a` for non-Halo agents (A2A 1.0, JSON-RPC), and an `A2A(...)` tool whose effects the author declares because a remote agent is opaque. It reuses the peers, `discovery.expose` and the rule that a human approval at this instance is never answered by a calling agent. Between Halo instances, `Halo(...)` is still the better tool: it keeps types, effects and cost.

Not built: the rolling-deploy grace window, `Halo-On-Behalf-Of` delegation, signed manifests, callbacks that wake a paused caller, chain and budget headers over `/mcp`, and a catalog crawler.

## Summary

A company runs several Halo instances: Finance, HR, Legal, Support, each with its own pipelines, models, keys, budget and approvers. Today one instance can call another with `tool Finance : MCP(url: ...)`, but it does so blind. The caller can't see the remote's effects or cost, a remote pause looks like a successful result, and a changed remote pipeline goes unnoticed.

This proposal adds:

1. **A discovery manifest on every instance.** `GET /.well-known/halo.json` lists what the instance exposes, with types, effects, worst-case cost and whether it can pause. The token tier is authenticated and filtered per caller.
2. **A `Halo(...)` tool provider.** It reads the manifest, so calls are typed, `halo plan` shows the remote's real effects, and a pin in `halo.lock` catches changes before a run does anything.
3. **Rules for calls across departments:** caller identity, per-peer access, approvals that stay with the owning department, cost attribution, call-depth limits and cycle detection, and change management between teams.
4. **A catalog of instances.** A static file or crawler that answers "which instances exist", kept out of the call path.

Discovery stays explicit. A caller declares which instance it uses and pins what it found. Nothing is resolved by an LLM, and nothing in the call path depends on a central service.

## What exists today

- `GET /api/pipelines` returns each pipeline's name, params and return type, behind the API token (`server.ts` ~L1806).
- `/mcp` `tools/list` gives each pipeline a JSON Schema and annotations derived from its plan (`mcp-server.ts` L230-238).
- `halo serve` exposes every loaded pipeline. Only `--package` mode restricts it, through `hosted.exports`.
- Identity is a single operator token, per-user tokens from `halo.json` `users`, or package consumer keys (`consumer:<id>`). Run owners are strings such as `user:alice`, `operator`, `service`.
- The MCP client sends no idempotency key, treats a paused remote run as a successful result, and `halo plan` shows `Tool.*: unknown` for any MCP tool.
- `startOnce` already de-duplicates run starts by idempotency key, and `Halo-Dry-Run` makes a remote answer from mocks.
- `halo.lock` v2 holds only `packages`, and `writeLockV2` rewrites only that section (`src/registry/lockfile.ts` L39-46). A new section has to survive that function.

### Gaps for a multi-department setup

| Gap | Effect |
|---|---|
| No standard way to learn what an instance offers | Callers read docs or call `tools/list` at run time |
| Effects and cost of a remote pipeline are invisible | `plan` says "unknown"; `AllowEffects` trusts annotations |
| A remote pause returns as success | The caller carries on as if the work was done |
| Remote pipelines change without the caller knowing | HR's nightly run breaks, or silently gains a write effect |
| No caller identity beyond a bearer token | Finance can't say which department called, or limit it |
| Nested calls | A calls B calls A, or a chain that multiplies spend |
| Whose human approves | Unspecified: the caller's team or the remote's |
| No record of where a cost came from | Finance's model spend is not attributed to the caller |
| No per-environment mapping | A staging pipeline can end up calling a production peer |

## Design

### 1. The manifest

`GET /.well-known/halo.json`. Two views of one document.

**Authenticated view** (needs a peer or user token; filtered to what that caller may call):

```json
{
  "manifest": 1,
  "halo": "1.12.0",
  "instance": { "name": "finance", "environment": "prod", "owner": "finance-platform@corp.example" },
  "endpoints": { "run": "/api/pipelines/{name}/runs", "plan": "/api/pipelines/{name}/plan", "mcp": "/mcp" },
  "auth": { "schemes": ["bearer"] },
  "pipelines": [
    {
      "name": "ReconcileLedger",
      "description": "Matches ledger entries to bank lines for a month.",
      "params": [{ "name": "month", "type": "String" }],
      "returns": "LedgerReport",
      "schemas": { "LedgerReport": { "type": "object", "properties": { "unmatched": { "type": "integer" } } } },
      "plan": {
        "effects": [{ "target": "Ledger.post", "effect": "write", "approval": true }],
        "maxCost": 0.40,
        "costBasis": "plan-worst-case",
        "pauses": true
      },
      "contract": "sha256:ab12...",
      "effectsDigest": "sha256:77cd...",
      "deprecated": null
    }
  ]
}
```

**Public view** (optional, off by default): instance name, Halo version, auth schemes, endpoint paths. No pipeline list. The names of the tools a pipeline calls reveal internal topology, so effects and tool targets are never public.

Never in either view: prompts, system text, `Env.*` names, file paths, tool arguments.

**Digests.**

- `contract` is a hash over the pipeline's name, params, return type and the schemas it references. A change to it is breaking or at least visible.
- `effectsDigest` is a hash over the plan's effect list (targets, effect kinds, approval flags), the pause flag and `maxCost`. A change to it is a change in what the pipeline can do.
- Prompts, code and model choices are not in either digest, so a prompt edit that doesn't change the contract or effects doesn't break callers.

The manifest is served with an `ETag` over the whole document.

### 2. Exposure is opt-in

```json
{
  "discovery": {
    "instance": { "name": "finance", "environment": "prod", "owner": "finance-platform@corp.example" },
    "public": false,
    "expose": [
      { "pipeline": "ReconcileLedger", "to": ["peer:hr", "peer:treasury"] },
      { "pipeline": "ApproveRefund", "to": ["peer:support"] },
      { "pipeline": "FxRate", "to": "*" }
    ]
  },
  "peers": {
    "hr": { "token": "sha256:3b1f..." },
    "support": { "token": "sha256:9a2e..." },
    "treasury": { "token": "sha256:c0d4..." }
  }
}
```

- The same `expose` list gates `/api`, `/mcp` and the manifest, so what a caller can discover is exactly what it can call. A caller never sees a pipeline it can't call.
- `to` is a list of peer names (or `"*"`, or `"users"` for the instance's own users). Without a `discovery` block, behaviour is unchanged for local use. Under a production serve with a token, exposing everything must be written down (`"expose": "all"`), and `halo validate` warns when it isn't.
- Peers reuse the package-key format: named tokens, hashed at rest, re-read when the file changes so revocation needs no restart. A call from `peers.hr` is owned by `peer:hr`.
- `hosted.exports` becomes a special case of `expose`, and `--package` mode keeps working.

### 3. The `Halo(...)` provider

```halo
tool Finance : Halo(remote: "finance")                       // logical name, resolved per environment
tool Legal   : Halo(url: Env.LEGAL_URL, apiKey: Env.LEGAL_PEER_TOKEN,
                    pipelines: ["CheckClause"], maxCost: 0.50)

pipeline Close(month: String) -> Result:
  month
    |> Finance.ReconcileLedger(month: month) as ledger
    |? (context.data.ledger.unmatched == 0)
    |> Controller.summarise(context.data.ledger)
```

- A method is a pipeline name. Params and return types come from the manifest, so `halo validate` checks calls and `context.data.ledger.unmatched`.
- With no `pipelines:` list, an agent that equips `Finance` may call any pipeline the manifest shows, each with the remote's effects, so `AllowEffects`, `DenyTools("Finance.ApproveRefund")` and `ApproveEffects(write)` apply to real values. `pipelines:` narrows it.
- `halo plan` reads the pinned manifest from the lock, not from the network, so it stays offline and deterministic. A step shows `Finance.ReconcileLedger: write (asks a person at Finance), worst case $0.40`.
- `maxCost:` on the declaration caps what the caller will accept. The caller reserves the remote's declared `maxCost` against its own `MaxSpend` before sending, and records the remote's reported actual cost after.
- Settings: `remote:` or `url:`, `apiKey:`, `pipelines:`, `maxCost:`, `timeout_ms:`, `max_ms:`, `onBehalfOf: invoker|none`, `pin:` (default true). Unknown settings are errors, with did-you-mean, as for MCP.

**Logical names and environments.** `halo.json`:

```json
{
  "remotes": {
    "finance": {
      "prod":    { "url": "https://finance.halo.corp.example", "token": "Env.FINANCE_PEER_TOKEN" },
      "staging": { "url": "https://finance.staging.halo.corp.example", "token": "Env.FINANCE_STAGING_TOKEN" }
    }
  },
  "environment": "Env.HALO_ENV"
}
```

`Halo(remote: "finance")` resolves with the instance's own environment. A staging instance can only resolve staging peers, and a missing entry is an error, so a preview can't call production by accident. `allowHosts` on a remote restricts redirects and DNS answers (see Security).

### 4. A call, step by step

1. **Pre-flight.** The caller sends the run request with `Halo-Expect-Contract` and `Halo-Expect-Effects` (digests from `halo.lock`), an `Idempotency-Key` from the call's own key, `Halo-Call-Chain`, `Halo-Budget` and `traceparent`.
2. **The remote checks the preconditions before it runs anything.** A digest mismatch returns `409 contract_changed` or `409 effects_changed` with the new digests. This is an `If-Match` precondition on the server, because a check made after the run would be too late for a write.
3. **Start.** The remote starts the run (de-duplicated by idempotency key, so a retry or a resume after a pod restart doesn't run it twice) and returns the run id and status.
4. **Completed.** The output comes back with the actual cost in the body, and `halo-run-id` for the trace and Studio link. The caller records `{ instance, runId, contract, cost }` in the call record.
5. **Paused.** The caller's run pauses too, waiting on `remote:<instance>:<runId>`. See below.
6. **Failed or halted.** A halted remote run (a gate closed) is a distinct error (`REMOTE_HALTED`) so the caller can branch on it, and a failure is `REMOTE_FAILED`. Retries follow `@retry`, and only on `429` and `5xx`.

### 5. Pauses and approvals across departments

A remote `|! yield` is answered by the **remote's** approvers, not the caller's. Finance's controller approves a Finance payment, even when HR's pipeline asked for it.

- The remote's approval link is for the remote department's people. The caller's run shows it as information (`Waiting for Finance: approve at ...`) and can't answer it.
- The caller's run pauses with `waitingFor: "remote:finance/<runId>"`, saved in the caller's run store like any pause.
- **Resume paths.** If the caller has a `publicUrl`, it passes a signed callback and the remote posts `run.completed` / `run.failed` to it (the callback signing in `signing.ts`). Otherwise the caller polls `GET /api/runs/<id>` on a back-off. Polling needs no inbound route and works in stateless pods, so it is the default.
- **Ownership.** Only the owner of the remote run (`peer:hr`) can read its status or cancel it. Cancelling the caller's run sends a cancel to the remote.
- **Inside fan-out and `each`**, where a run can't pause, a remote pause fails the call with `APPROVAL_NEEDED`, as tool approvals do today.
- **`onBehalfOf: invoker`.** When the caller's run is owned by `user:alice`, the call carries `Halo-On-Behalf-Of: alice@hr`. The remote honours it only for a peer the remote lists as trusted for delegation, and records it as `peer:hr/user:alice` for audit and for per-user connections. It never grants more than `peer:hr` already has.

### 6. Cost

- The remote's model spend counts against the **remote's** budget and `MaxSpend`. The caller's `MaxSpend` counts the call's reserved `maxCost` up front and its actual cost after, so a caller can't be surprised by a remote's spend.
- The remote tags runs started by a peer with the peer's name, so Finance can charge back by department (`owner` is already in telemetry).
- `Halo-Budget: 0.35` carries the caller's remaining budget. The remote's policy applies the lower of its own and that value, so a chain can't exceed the originator's cap.
- Costs are estimates from each runtime's price table, so the manifest says `costBasis: "plan-worst-case"`.

### 7. Cycles and depth

- Every call carries `Halo-Call-Chain: hr/Close>finance/ReconcileLedger`. A remote refuses a call where its own `instance/pipeline` already appears in the chain (`LOOP_DETECTED`, 508) and refuses any chain longer than `maxDepth` (default 4).
- This also stops a prompt-injected agent from chaining peers in a loop.

### 8. Change management between teams

The provider and the caller are different teams on different release trains.

- **What breaks a caller:** a `contract` change (a required param added, a type changed, a return field removed) or an `effectsDigest` change.
- **Caller side.** `halo lock remote` writes the pins. `halo diff remote` shows the live manifest against the lock and classifies each change:

  | Change | Class | Behaviour |
  |---|---|---|
  | New pipeline, new optional param, new return field | additive | Warn at `diff`. The contract digest still changes, so the precondition fails until re-pinned |
  | Required param, type or return change | breaking | `409 contract_changed`. Must be re-pinned and reviewed |
  | Effect added, widened, or approval removed | widened | `409 effects_changed`. The fence rejects it in `compare` and `evolve` |
  | Effect removed, lower cost | narrowed | Warn only |

  A scheduled CI job running `halo diff remote --ci` in each caller's repo finds the drift before the nightly run does.
- **Provider side.** `halo compare` between two deploys of the provider flags a change to an exposed pipeline's contract or effects as "breaking for callers", so Finance's pull request shows it. `halo compare --callers catalog.json` lists the instances that pin it.
- **Versioning.** A breaking change ships as a new pipeline name (`ReconcileLedgerV2`), with the old one marked `deprecated: { since, sunset }` in the manifest. Callers see a warning from `halo validate` and `diff` until the sunset date.
- **Rolling deploys.** During a rollout, pods briefly serve different digests. A provider can accept `Halo-Expect-*` equal to either its current or its previous digest for a configurable window (`discovery.grace: "10m"`), or serve the manifest from a shared state backend that records the active deployment (see the Postgres design).

### 9. The catalog

The manifest answers "what can this URL do". The catalog answers "which instances exist".

```json
{
  "catalog": 1,
  "instances": [
    { "name": "finance", "owner": "finance-platform@corp.example", "tier": "critical",
      "environments": { "prod": "https://finance.halo.corp.example", "staging": "https://finance.staging.halo.corp.example" } },
    { "name": "hr", "owner": "people-eng@corp.example", "tier": "standard",
      "environments": { "prod": "https://hr.halo.corp.example" } }
  ]
}
```

- **Phase 1: a file.** `catalog.json` in a platform team's repo (or served at a URL). `halo remote list` and `halo remote search <text>` read it and fetch each instance's manifest to show what the caller's token may use. `halo remote add finance` writes the `remotes` entry and the pin.
- **Phase 2: a crawler.** Studio or Halo Cloud fetches the manifests on a schedule and builds a browsable index with owners, deprecations and the callers' pins. That turns "who depends on this pipeline" into a query.
- **Never in the call path.** A call goes straight from caller to provider using the pinned URL. A catalog outage can't break a run. The catalog carries no trust: trust comes from the token, the pin and the digest checks.
- **No automatic resolution.** A caller can't resolve a pipeline by capability at run time, and an agent can't discover a new instance mid-run. That would defeat `plan` and the fence.

## Security

| Threat | Mitigation |
|---|---|
| A department's token used to read another's topology | The manifest is filtered per caller; the public tier lists nothing but the instance |
| A provider widens a pipeline's effects after review | `effectsDigest` precondition on every call, refusal on mismatch, `diff remote` in CI |
| A lying manifest | The plan is computed by the provider's own runtime. Trust is in the operator, so cross-zone peers should use signed manifests (phase 4) |
| SSRF through manifest-provided URLs | The caller uses only the declared URL. `endpoints` paths must be relative, and redirects are refused. Pinned DNS and address checks as in `mcp-auth.ts` |
| Prompt injection through a remote's output | Output is an untrusted tool result. Declared return schemas are validated, and `Block(PromptInjection)` applies |
| Call loops or chains that multiply spend | `Halo-Call-Chain`, `maxDepth`, and the propagated `Halo-Budget` |
| A staging instance calling production | `remotes` resolve by environment, and a missing entry is an error |
| A peer cancels or reads another peer's run | Run ownership is `peer:<name>`, checked as for `mayAct` today |
| Delegation abuse (`Halo-On-Behalf-Of`) | Honoured only from peers listed for delegation, and never wider than the peer's own rights |
| Sensitive data sent across departments | Out of scope for v1. A later `classification` label in the manifest lets a caller policy refuse sending a class of data to a peer |
| Stolen peer token | Named, hashed, revocable per peer. Phase 4 adds workload identity, so tokens needn't be long-lived |

Transport security (mTLS, network policy, service mesh) belongs to the cluster. Halo requires `https` for any non-loopback remote unless `insecure: true` is set on the remote, and says so in `validate`.

## Interactions with other work

- **Postgres state.** Cross-instance pause and resume, `GET /api/runs/<id>` from any pod and the rolling-deploy grace window all need the shared run store. Until then, a remote with several replicas needs session affinity or a single replica.
- **OpenTelemetry.** `traceparent` propagates through the call and `halo.remote.instance`, `halo.remote.run_id` are span attributes, so a trace shows the chain across departments.
- **MCP.** Native MCP stays for non-Halo servers and for Claude and Cursor. The manifest drives `/mcp` `tools/list`, so descriptions come from one place. MCP idempotency pass-through (a planned fix) benefits both.
- **A2A.** If it is ever added, the agent card is a third view of the same manifest.
- **Replay and `halo test`.** A remote call is recorded and mockable like a tool call (`Finance.ReconcileLedger`). Under `--mock` nothing leaves the process, and `Halo-Dry-Run: 1` can be passed live to make the remote answer from mocks.
- **`halo.lock`.** A `remotes` section is added and `lockfileVersion` bumped, and `readLockV2`/`writeLockV2` must preserve it (today the writer would drop unknown sections).

```json
"remotes": {
  "flows/close.halo#Finance": {
    "instance": "finance",
    "url": "https://finance.halo.corp.example",
    "pipelines": {
      "ReconcileLedger": {
        "contract": "sha256:ab12...",
        "effectsDigest": "sha256:77cd...",
        "effects": [{ "target": "Ledger.post", "effect": "write", "approval": true }],
        "maxCost": 0.40,
        "pauses": true
      }
    },
    "lockedAt": "2026-12-03T10:00:00Z"
  }
}
```

## Validation and `halo plan`

- `validate` checks `Halo(...)` settings, that `remote:` names exist in `remotes`, that a lock entry exists when `pin` is on, that called methods exist in the pinned manifest, and argument and return types. It warns on `deprecated` pipelines and on an `expose: "all"` production server.
- `plan` shows remote effects and costs from the lock, marks calls that "may pause for a person at <instance>", and adds the remote's `maxCost` to the worst case.

## Rollout

| Phase | Ships | Size |
|---|---|---|
| 1 | Manifest (authenticated view), `/api/pipelines/<name>/plan`, `discovery.expose` and `peers`, digests, `Halo-Expect-*` preconditions, response headers | M |
| 2 | `Halo(...)` provider: pinning (`halo lock remote`, `diff remote`), plan from the lock, typed calls, idempotency, pause as pause (polling), cost reserve, `halo.lock` section | M |
| 3 | Call chain and depth, `Halo-Budget`, environments and `remotes`, `halo remote list/add/search`, static catalog, provider-side `compare` for callers | M |
| 4 | Public view, per-caller filtering polish, callbacks, delegation, signed manifests, workload identity, crawler and dependency view in Studio | M–L |

Each phase is useful alone. Phase 1 alone fixes `plan` for any caller that reads the manifest, even over `MCP(url:)`.

## Non-goals

- A central router or gateway in the call path.
- Resolving pipelines by capability, or letting an agent discover instances at run time.
- Replacing the service mesh or mTLS.
- Sharing state, threads or approvals across instances. Only run calls cross the boundary.
- Cross-department transactions. A multi-step flow across instances needs its own compensation design.

## Open questions

- **Who approves a delegated call?** If Alice at HR starts a run that needs a Finance approval, is the approver always Finance's, or can Finance accept HR's manager's approval for some pipelines?
- **How is `maxCost` verified?** The remote's price table is the only source. Should callers be able to require a minimum plan quality (for example, refuse a remote whose pipeline has an unknown-cost step)?
- **Fan-in of one provider.** Many callers share one provider's budget. Does Finance need per-peer quotas (`peers.hr.maxSpendPerDay`)?
- **Granularity of effects in the lock.** Should a caller pin the effect list in full, or only the digest and a summary? Full lists are reviewable in a pull request but noisy.
- **Contract compatibility.** Is "additive vs breaking" worth a real compatibility check (so an added optional param doesn't force re-pinning), or is a fresh pin on any change acceptable?
- **Grace window.** Is a time-based window for rolling deploys enough, or should the provider keep its previous manifest until its pods all report the new one?
- **Multi-tenant providers.** Should the manifest depend on the caller's user as well as its peer?
