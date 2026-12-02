# Scopes

An orchestrator that splits a job into tasks often knows that each task needs less than the agent doing it may have: *this task gets `src/billing/`, `api.stripe.com` and $0.50, and nothing else.* A **scope** says that for one call. It goes after the call, with `within`, and it can only **narrow** what the code already allows.

```halo
policy BillingOnly : AllowFiles("src/billing") & AllowHosts("api.stripe.com") & MaxSpend(0.50)

  |> Dev.work(task) within BillingOnly                                    // fixed: a policy
  |* each(t in context.data.plan) => Task(task: t.task) within t.scope    // from the run: one per task
```

A scope binds everything its call does: the agent's tool calls, the tools a called pipeline calls, the sandboxes they start, and the fan-outs inside. When the call ends, so does the scope.

## What a scope can say

A scope from the run is a record. Every field is optional:

| Field | Example | Limits |
|---|---|---|
| `label` | `"billing"` | Nothing. It names the silo in errors and the trace |
| `tools` | `["Box.read", "Box.run", "Box.diff"]` | The tool methods its agents are offered and may call, and the pipeline's own tool calls (like `AllowTools`) |
| `files` | `["src/billing", "test/billing"]` | What a sandbox copies in from `from:`, and what `diff` and `apply` cover (like `files:`) |
| `hosts` | `["api.stripe.com"]` | A sandbox's egress allowlist. `[]` is no network |
| `secrets` | `["STRIPE_TEST_KEY"]` | The secrets a sandbox gets. **Left out, it gets none** |
| `budget` | `0.50` | Model spend inside the call, in USD, counted for the call alone |
| `isolation` | `"vm"` | Every sandbox runs with its own kernel (gVisor or Kata, E2B, Daytona), or doesn't start |

A policy named by `within` says the same with rules: `AllowTools`, `DenyTools` and `AllowEffects` for `tools`, then `AllowFiles`, `AllowHosts`, `AllowSecrets` and `MaxSpend` (which becomes the call's budget). A policy with any other rule (`Block`, say) can't be a scope: `halo validate` says so.

A scope read from the run is held to the same checks as any input a model may have written. An unknown field, a wrong type, a path with `..` or a leading `/`, and a host or secret name that isn't one are all errors. So is `time`, which isn't supported yet.

## Narrow, never wider

The code is the ceiling. Each call's scope must fit inside:

- **each sandbox the call can reach:** its `hosts:`, `files:` and `secrets:` as declared (and `network: false`),
- **the agents' own policies:** a scope's `tools` joins an agent's `AllowTools` and `DenyTools`, and each must allow a call, so a scope can't hand back a tool the agent's policy denies, and
- **every scope it's inside:** a `within` in a pipeline that's itself called `within` another, and the [run's scope](#a-scope-for-the-whole-run).

A scope that asks for more is **refused**, not quietly cut down, and the call doesn't start:

```
billing: hosts asks for *.com, which the code doesn't allow (Box allows: registry.npmjs.org, *.stripe.com)
```

The refusal is a violation of policy `within billing`, in `context.meta.violations`. The same limits are applied again when each sandbox starts and on every tool call, so anything the up-front check misses still fails closed.

**What it fails closed on:**

- `files` for a sandbox that copies no project in (no `from:`).
- `files` naming a credential file (`.env`, `.npmrc`, `.yarnrc.yml`, a private key...) that the sandbox's `files:` doesn't name exactly. A sandbox leaves those behind unless its declaration lets one in (see [A project in, its changes out](../../stdlib/remote.md#a-project-in-its-changes-out)), and a scope can't let one in for it.
- `hosts` for an E2B or Daytona sandbox (they can't enforce it), or one with `network: false`.
- `files`, `hosts` or `isolation` with a machine over SSH.
- `files`, `hosts` or `isolation` when the call can reach any tool that isn't a sandbox and could read files or the network: `Workspace`, `Bash`, `Git`, an HTTP tool, an MCP server... A scope like that promises the work stays in a sandbox, and Halo can't hold those tools to it. Leave them out with `tools`, or move the work into a sandbox. (`Calc`, `Clock` and `Data` are allowed: they touch neither.)
- `isolation: "vm"` when Docker has no VM runtime, or the tool sets a `runtime:` that isn't one.
- `budget` when a model has no known price (see [Model prices](../../stdlib/policies.md#model-prices)).

## Silos

Separation between tasks comes from three rules:

- **A scoped call gets fresh sandboxes.** It never forks the run's sandbox, which may hold files outside its scope. It starts from the tool's image and the scope's `files`. A fan-out inside a scoped call forks the scoped sandbox, as usual.
- **Its sandboxes go when it does.** They are deleted when the call ends, so nothing from one silo is left for the next.
- **Only the pipeline moves data between silos.** A task's result comes back into `context.data`, and the pipeline decides who sees it next.

E2B and Daytona sandboxes don't fork, but each scope still gets one of its own.

## Budget

A scope's `budget` counts everything its call spends: every agent, called pipeline and fan-out inside it, with calls in flight counted at their most (as [`MaxSpend`](../../stdlib/policies.md) does). Each reply is cut down so the call fits in what's left, and a call that doesn't fit is refused before it's sent. It holds on top of each agent's own `MaxSpend`, whichever is tighter. A person adding to a run's budget (`halo serve`'s extend, `extendBudget`) doesn't raise it.

With `each`, each item's scope has a budget of its own. A scoped call that pauses for an approval keeps what it had spent: when the run resumes, the rest of the call has only what was left.

## A scope for the whole run

A program that runs pipelines for several tenants can put each run inside an outer scope, with the same fields:

```ts
await runtime.run("Job", { job }, { scope: { label: "acme", hosts: ["api.stripe.com"], secrets: ["STRIPE_TEST_KEY"], budget: 5, isolation: "vm" } });
```

- It's checked before anything runs, against every tool the pipeline can reach.
- Its `budget` counts the whole run. `isolation: "vm"` makes every sandbox in the run use one: a tenant can require it, and a `within` inside can't turn it off.
- Every `within` in the run must fit inside it.
- It is kept with the run, so a resume, a rewind and `continueRun` stay inside it.

Tenants in `halo serve` (each with its own key, folder, secrets and quotas) will set this for every run they start. They aren't built yet: see the [proposal](https://github.com/cmjio/halo/blob/main/proposals/halo-scopes.md).

## In the trace and `halo plan`

The trace entry of each stage with a scope records the **effective** scope (one per call: one per item of an `each`). It lists every layer combined, and what each sandbox the call could reach was narrowed to:

```json
{ "label": "billing", "source": "t.scope", "within": ["acme (the run's scope)"],
  "files": ["src/billing"], "hosts": ["api.stripe.com"], "secrets": [], "budget": 0.5, "isolation": "vm",
  "sandboxes": { "Box": { "hosts": ["api.stripe.com"], "files": ["src/billing"], "secrets": [], "isolation": "vm" } } }
```

Its hash, `scopeHash`, is part of the entry's chained hash, so `verifyTrace` checks the limits each task ran under, not just what it did. Every scope a run entered, nested ones included, is also in `context.meta.scopes`, and each is sent as a `scope` event.

`halo plan` shows each scoped stage. A fixed scope shows its limits and what each sandbox is narrowed to. A scope set at run time shows its ceiling, the most a planner could give it:

```
  3      Task(...) (× each t)
         within t.scope: set at run time, and can only narrow this ceiling (more is refused):
           Box: hosts registry.npmjs.org, *.stripe.com; files all of .; secrets STRIPE_TEST_KEY
           budget: counted for the stage alone, on top of each agent's MaxSpend; secrets: none unless the scope names them
```

## Example

[`examples/engineering/scoped-tasks.halo`](https://github.com/cmjio/halo/blob/main/examples/engineering/scoped-tasks.halo): a planner splits a change into tasks, each with the smallest scope it needs. Every task runs in its own silo, and a reviewer checks the diffs before anything is applied.

## Not yet

- `time` (a scope's wall-clock limit).
- A scope written in place (`within { files: [...] }`): use a policy or a value from the run.
- `within` on the items of a `|* { ... }` fan-out or the arms of a branch: put the call in a pipeline, and call that `within`.
- `halo replay` re-applies the scopes the planner returned in the recording (the same scopes when it matches), not the scopes in the trace.
- Tenants in `halo serve`.
