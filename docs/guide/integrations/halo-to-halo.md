# Halo to Halo

A company often runs several Halo instances: Finance, HR, Legal, each with its own pipelines, models, keys, budget and approvers. One instance can call a pipeline on another with the `Halo` tool. Each instance publishes what it offers, the caller pins what it found, and a change on the other side is refused before anything runs.

```halo
tool Finance : Halo(remote: "finance", maxCost: 0.50)

pipeline Close(month: String) -> Result:
  month
    |> Finance.ReconcileLedger(month: month) as ledger
    |> Controller.summarise("Summarise the close for HR")
```

This page has the caller's side first, then the side that serves. [Hosted packages](../hosted-packages.md) are a different thing: a publisher serves a pipeline to anyone who installed their package. `Halo` is for instances you run, in one company or between companies that agreed to call each other.

## Calling another instance

### Declare it

```halo
tool Finance : Halo(remote: "finance")
tool Legal   : Halo(url: Env.LEGAL_URL, apiKey: Env.LEGAL_PEER_TOKEN, pipelines: ["CheckClause"], maxCost: 0.50)
```

A tool names the instance one of two ways. `remote:` is a name from `halo.json`, resolved for the environment this instance runs in. `url:` (or an address as the first argument) is the address itself.

```json
{
  "environment": "Env.HALO_ENV",
  "remotes": {
    "finance": {
      "prod":    { "url": "https://finance.halo.corp.example", "token": "Env.FINANCE_PEER_TOKEN" },
      "staging": { "url": "https://finance.staging.halo.corp.example", "token": "Env.FINANCE_STAGING_TOKEN" }
    }
  }
}
```

The environment is `halo.json` `environment`, else `HALO_ENV`. A staging instance resolves staging peers only: if `finance` has no entry for the environment, the call fails and says which environments it has, so a preview can't call production by accident. The token is a *peer token* the other instance issued to this one.

| Setting | Meaning |
|---|---|
| `remote:` or `url:` | The instance. Exactly one |
| `apiKey:` | The peer token, usually `Env.NAME`. Overrides the one in `halo.json` |
| `pipelines:` | The pipelines this tool may call. Default: every pipeline the pin holds |
| `maxCost:` | The most (USD, worst case) one call may cost. A pipeline whose pinned cost is higher, or unknown, is refused before anything is sent. `0` accepts only free ones |
| `pin:` | `true` (default): types, effects and cost come from `halo.lock`. `false`: ask the live manifest instead |
| `timeout_ms:` | Per HTTP request. Default 60000 |
| `max_ms:` | The most one call may wait in all. Default 600000 |
| `hold_ms:` | How long to wait while the other instance's run is paused for a person, before pausing this run too. Default 120000. `0` pauses at once |
| `poll_ms:` | How often to ask for the result (backs off to 5 s). Default 1000 |
| `insecure:` | Allow plain `http` to a host that isn't this machine. Off by default |

Addresses must be `https`, or this machine. A redirect is refused: it would send the token somewhere else.

### Pin what it offers

```
$ halo remote lock
✓ finance (prod) at https://finance.halo.corp.example: 2 pipelines pinned
    FxRate  effects: no tool calls · worst case $0.02
    ReconcileLedger  effects: external · worst case $0.02 · can pause for a person
```

`halo remote lock` asks each instance for its manifest (with your peer token, so you see only what it exposes to you) and writes the result to `halo.lock`, under `remotes`. A pin keeps each pipeline's parameters, return type, schemas, effects, worst-case cost, whether it can pause, and two digests. Commit it, like any other lock.

- It pins every pipeline the instance offers you, unless every tool for that instance names `pipelines:`, then only those.
- `--env staging` pins from another environment. `--only finance` pins one remote. `--check` changes nothing and exits 1 if a pin is missing or stale, for CI.
- The pins are read each time they are used, so a new pin takes effect without restarting `halo serve`.
- `halo add` and `halo install` keep your pins.

### Use it

A call is the pipeline's name. Arguments are checked against the pin by `halo validate`: an unknown pipeline, an unknown argument, or a missing one is an error before any run. With no arguments the flowing value fills the first parameter, as for a pipeline in the same file.

```
$ halo validate flow.halo
flow.halo:6:4 error Pipeline "Close": Finance.ReconcileLedger(...) needs "region": Finance.ReconcileLedger(month: String, region: String)
```

An agent can choose among the pipelines too (`Controller.review(..., tools: [Finance])`). It sees each one's description and parameters, with the effect the instance reports, so `AllowEffects`, `DenyTools("Finance.ReconcileLedger")` and `ApproveEffects(write)` apply to real values:

| What the pin says | The method's effect |
|---|---|
| Only reads | `read` |
| Writes local state | `write` |
| Acts on the world | `external` |
| Types a value from a wallet | `wallet` |
| The effect is unknown | `external` (the cautious reading) |

### `halo plan` shows what the other side can do

The plan reads the pin, so it needs no network and gives the same answer every time:

```
$ halo plan flow.halo -p Close
Plan for Close

  1      Finance.ReconcileLedger ≤ $0.0225
         calls Finance.ReconcileLedger: external · needs approval (a person on the other instance)
         Matches ledger entries to bank lines for a month, and posts the difference.
  2      Controller.summarise [anthropic/claude-haiku-4-5] ≤ $0.0225

Acts on the world without asking: nothing
Needs a person's approval: Finance.ReconcileLedger
Worst-case model cost: $0.0450
```

The other instance's worst case counts toward this pipeline's. A pipeline that can pause there counts as needing approval. A pipeline whose cost the other instance can't say makes the worst case unknown. A remote call that isn't pinned shows as unknown, never as nothing.

### What a call does

1. It checks the pin and `maxCost:` and sends nothing if they refuse.
2. It starts the run with the call's idempotency key, so a retry, or the stage running again after a restart, reaches the same remote run instead of starting a second.
3. It polls for the result. The other instance's run is its own: its own policies, models, keys and budget apply.
4. On completion, the cost the other instance reports is added to this run's cost, and its output is the call's result. Files in it come back inline.

What travels with the call:

| Header | Why |
|---|---|
| `Idempotency-Key` | The call's own key |
| `Halo-Expect-Contract`, `Halo-Expect-Effects` | The digests you pinned. The other instance answers 409 before it runs anything if either changed |
| `Halo-Max-Cost` | Your `maxCost:`, when you set one |
| `Halo-Call-Chain` | The instances and pipelines this call came through, so a call that comes back round is refused |
| `Halo-Budget` | What this run may still spend, when a caller capped it. The other run stops when it has spent that |
| `Halo-Dry-Run` | When this run is a rehearsal |

Under `halo test` and `--mock` a `Halo` call is mocked like any other tool call (`"Finance.ReconcileLedger"`), so nothing leaves the machine. Recordings and `halo replay` see it as a tool call.

### When the other side pauses for a person

A remote run that stops at `|! yield` or an approval is answered by the **other instance's** people: Finance's controller approves a Finance payment, even when HR's pipeline asked for it. The remote instance announces the pause in its own channel (its Slack, its Studio). It does not give the caller the approval link, and nothing a peer can call answers a pause.

The call keeps waiting for `hold_ms`. After that it pauses this run too, with a question that names the other instance and says its people answer it. Answering *approve* means "check again"; *reject* cancels the remote run. When this run continues, the stage runs again and attaches to the same remote run.

A stage that can't pause (inside a fan-out, `each` or a called pipeline) keeps waiting until `max_ms` instead.

Nothing wakes a paused run by itself when the other side finishes: someone answers it (`halo resume`, the API, Studio), and it then picks up the finished remote run.

### Errors

| Code | Meaning |
|---|---|
| `REMOTE_DRIFT` | The contract, effects or worst-case cost changed since the pin. Nothing ran. Run `halo remote diff`, then `halo remote lock` |
| `REMOTE_COST` | Refused before sending: the pinned worst-case cost is above `maxCost:`, or unknown |
| `REMOTE_AUTH` | No peer token, or the instance refused it (the token is never in the message) |
| `REMOTE_NOT_FOUND` | It doesn't have the pipeline, or doesn't expose it to you |
| `REMOTE_LOOP` | The call came back round to a pipeline already in its chain, or the chain is too deep |
| `REMOTE_HALTED` | A gate closed in the remote run. The message has the condition |
| `REMOTE_FAILED` | The remote run failed. The message has its error |
| `REMOTE_DECLINED` | You rejected the question about waiting, and the remote run was cancelled |
| `REMOTE_TIMEOUT` | `max_ms` passed. The message has the remote run's id; calling again attaches to it |
| `REMOTE_REDIRECT` | The instance answered a redirect, which is never followed |

Rate limits (429) and server errors (5xx) are retryable, so `@retry` handles them.

### Changes between teams

The other instance's team can change a pipeline without asking you. Two digests tell what kind of change it was:

- the **contract** covers the name, parameters, return type and the schemas they use,
- the **effects** cover which tools the pipeline calls, what they do, whether a person is asked, and whether the run can pause.

A prompt, a model or a tool's internals change neither, so a team can improve a pipeline without breaking its callers. Cost is checked on its own (more than 10% counts), because a cheaper model shouldn't need a new pin.

```
$ halo remote diff
✗ finance at https://finance.halo.corp.example (manifest digest sha256:ff1f9d67a3e8… pinned, sha256:0802c021e21b… live)
    ReconcileLedger: contract breaking, effects widened
    The instance refuses calls to a pipeline whose contract or effects changed until it is re-pinned: halo remote lock
```

| Change | Counts as |
|---|---|
| A new pipeline, a new optional parameter, a new optional field in a schema | additive |
| A parameter or field removed, retyped, made required, reordered; another return type | **breaking** |
| A tool added, a call that reaches further, an approval removed, a run that can now pause | **widened** |
| A call removed or reaching less, an approval added | narrowed |
| A worst-case cost up by more than 10%, or one that became unknown | **cost up** |
| A pipeline removed | **removed** |

`halo remote diff --ci` exits 1 for anything in bold, or a pipeline past its sunset date. Run it on a schedule in each caller's repository, so the change is found before the nightly run is. A call to a pipeline whose contract or effects changed is refused by the instance (`REMOTE_DRIFT`) until you re-pin with `halo remote lock`, so re-pinning is a decision, in a pull request, not something that happens by itself.

An instance that retires a pipeline marks it `deprecated` with a `sunset` date (see below), and `halo remote diff` warns until then.

### Finding an instance

```
halo remote show finance          a live manifest: pipelines, effects, worst-case cost
halo remote list                  the instances in your company's catalog
halo remote add finance           add a catalog instance to halo.json remotes
```

A catalog is a file (or an `https` address) that a platform team keeps. It says which instances exist and who owns them; it is never in the call path, and it carries no trust. A call goes straight from the caller to the pinned address, and trust comes from the token, the pin and the digests.

```json
{
  "catalog": 1,
  "instances": [
    { "name": "finance", "owner": "finance-platform@corp.example", "tier": "critical",
      "environments": { "prod": "https://finance.halo.corp.example", "staging": "https://finance.staging.halo.corp.example" } }
  ]
}
```

Point `halo.json` `catalog` at it (or pass `--catalog`). `halo remote add finance` writes the `remotes` entry for each environment, with `Env.FINANCE_PEER_TOKEN` as the token to set, and prints the `tool` line to declare.

An agent never discovers an instance by itself: an instance is declared, pinned, and reviewed.

## Serving to other instances

Add a `discovery` block and the instances that may call you to `halo.json`:

```json
{
  "token": "Env.HALO_SERVE_TOKEN",
  "peers": {
    "hr":      { "token": "Env.HR_PEER_TOKEN" },
    "support": { "token": "sha256:9a2e4c0b..." }
  },
  "discovery": {
    "instance": { "name": "finance", "environment": "prod", "owner": "finance-platform@corp.example" },
    "public": false,
    "expose": [
      { "pipeline": "ReconcileLedger", "to": ["hr", "treasury"] },
      { "pipeline": "FxRate", "to": "*" },
      { "pipeline": "ReconcileLedgerV1", "to": ["hr"], "deprecated": { "since": "2026-09-01", "sunset": "2027-03-01", "use": "ReconcileLedger" } }
    ]
  }
}
```

### Peers

A peer is another instance with a token of its own. A request with that token is that peer: the runs it starts are `peer:hr`, and it sees and acts on only those. A peer token is `Env.NAME`, a plain string, or `sha256:<hex of the token>` so only a hash is kept. Tokens are compared in constant time, against every peer. A peer's token may not be another peer's, the operator's or a user's.

The server refuses to start when peers are configured without a `token` or `users`, when a token's variable is empty, or when `discovery` names a pipeline or a peer it doesn't have.

### What a peer can do

`expose` lists the pipelines peers may call, and which peers. **It limits peers only.** The operator and users hold tokens for the whole instance and are not limited by it. A pipeline that isn't exposed to a peer doesn't exist as far as that peer can tell: the manifest, `/api/pipelines`, `/mcp` `tools/list`, and the 404 for a call say nothing about it.

A peer can use only:

| Endpoint | |
|---|---|
| `GET /.well-known/halo.json` | The manifest, filtered to what it may call |
| `GET /api/pipelines` | The names, parameters and return types it may call |
| `GET /api/pipelines/<name>/plan` | One pipeline's manifest entry |
| `POST /api/pipelines/<name>/runs` | Start a run |
| `GET /api/runs/<id>/result` | Where its own run stands |
| `POST /api/runs/<id>/stop` | Cancel its own run |
| `/mcp` | Tools, for the pipelines exposed to it |

Everything else answers 403 (`peer_forbidden`). In particular a peer cannot read a run's events (they hold prompts and tool outputs), and it **cannot answer a run's approval**: `|! yield` and tool approvals belong to this instance's people. A peer is not given the approval link either.

A run a peer starts is an ordinary run of this instance: its policies, `MaxSpend`, models and keys, shown in Studio with owner `peer:<name>`. Files in its output are sent inline, since a peer can't fetch this server's files.

### The manifest

`GET /.well-known/halo.json` with a token returns what that caller may call, built from each pipeline's own `halo plan`:

```json
{
  "manifest": 1,
  "halo": "1.12.0",
  "instance": { "name": "finance", "environment": "prod", "owner": "finance-platform@corp.example" },
  "digest": "sha256:ff1f9d67a3e8...",
  "endpoints": { "run": "/api/pipelines/{name}/runs", "plan": "/api/pipelines/{name}/plan", "result": "/api/runs/{id}/result", "manifest": "/.well-known/halo.json", "mcp": "/mcp" },
  "auth": { "schemes": ["bearer"] },
  "pipelines": [{
    "name": "ReconcileLedger",
    "description": "Matches ledger entries to bank lines for a month, and posts the difference.",
    "params": [{ "name": "month", "type": "String" }],
    "returns": "Result",
    "plan": {
      "effects": [{ "target": "Ledger.post", "effect": "external" }],
      "maxCost": 0.0225,
      "costBasis": "plan-worst-case",
      "pauses": true
    },
    "contract": "sha256:ab12...",
    "effectsDigest": "sha256:77cd..."
  }]
}
```

- The description is the `//` comment above the pipeline (or the rule's `description`).
- `maxCost` is the instance's own worst case from its price table. It is an estimate, and `null` when the instance can't say.
- The tool names in `effects` show how a pipeline works inside, so only a caller with a token sees them. `public: true` also answers without a token, with only who this is and how to ask for the rest: no pipelines, no tool names, no digests.
- The response has an `ETag` over the whole document, and `If-None-Match` gets a 304.
- Prompts, system text, `Env` names, file paths and tool arguments are never in it.

### Checks before a run starts

A call may carry `Halo-Expect-Contract`, `Halo-Expect-Effects` and `Halo-Max-Cost`, from any caller (not only a peer). They are checked before anything runs:

| Answer | When |
|---|---|
| `409 contract_changed` | The pipeline's contract isn't what the caller expects |
| `409 effects_changed` | What it can do isn't what the caller expects |
| `409 cost_changed` | Its worst-case cost is above what the caller accepts, or unknown |
| `508 loop_detected` | This pipeline is already in `Halo-Call-Chain` |
| `508 chain_too_deep` | The chain is already `discovery.maxDepth` long (default 4) |
| `400` | A malformed `Halo-Max-Cost` or `Halo-Budget` |

`Halo-Budget` caps the run: it stops (a policy violation named `Halo-Budget`) before a model call that would start past what its caller allowed. Every response carries `Halo-Contract`, `Halo-Effects` and `Halo-Instance`.

### Retiring a pipeline

Ship a breaking change as a new pipeline (`ReconcileLedgerV2`), expose both, and mark the old one `deprecated` with `since`, `sunset` and `use`. Callers' `halo remote diff` warns until the sunset date and fails `--ci` after it.

## What isn't built yet

- Rolling deploys can briefly serve two digests; there is no grace window for the old one yet.
- A paused caller isn't woken when the other side finishes: someone answers its question. A signed callback is the natural follow-up.
- `Halo-On-Behalf-Of` (the end user a call acts for) and signed manifests.
- The call chain and budget headers don't travel over `/mcp`.
- A crawler that builds the catalog from the manifests.
- Several replicas of one instance share nothing yet: a result is looked up on the server that ran it. See [Serving pipelines](../production/serving.md#state-without-a-disk).
