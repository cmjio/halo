# Approvals inside fan-outs

| | |
|---|---|
| Status | Scope (a) is built on branch `feat/fanout-approvals`, for agents called directly as a branch of a top-level `\|* { }`, `\|* each`, or branch arm. Called pipelines (scope (b)) are not built: they keep failing with `APPROVAL_NEEDED`, and `halo validate` now warns about them. Not released; the migration is tagged 1.13.0. |
| Date | 2 December 2026 |
| Builds on | `ApproveTools` / `ApproveEffects`, paused runs (`RunStore`, `signal`), `AgentSession`, `\|* { }`, `\|* each`, branch arms |

This lives outside `docs/` because everything under `docs/` is published to halolang.com.

## The problem

An agent's tool call that a policy wants approved asks `onInterrupt`, or, with no handler, pauses the run. Up to 1.12.0, only a top-level agent stage could pause. Inside `|* { ... }`, `|* each`, a branch arm, or a pipeline called from another pipeline, the call failed with `APPROVAL_NEEDED`. `halo serve`, `halo mcp`, and `halo run` without a terminal register no handler. So best-of-N, or any parallel work, couldn't have a person approve one branch's risky call there.

Why it couldn't:

- Every branch of a fan-out runs with the fan-out's stage index. The agent conversation saved for a pause (`sessions[stage]`) and the answer brought back on resume (`approvals[stage]`) are keyed by that index, so branches would overwrite each other.
- A paused run records one stage to start again from. Starting a fan-out again runs every branch again: models are asked again, and tools are called again.
- The first failure in a fan-out aborts the others, and a pause was handled as a failure.

## What was built

**An agent called as a branch of a top-level fan-out (`|* { }` or `|* each`), or as a top-level branch arm, can pause for approval of a tool call it chose.**

In a fan-out or `each` (`branchWork` in `src/runtime/runtime.ts`):

- Each agent branch gets its own `sessions` / `approvals` / `approvalKeys`, so branches don't overwrite each other.
- A branch that stops for approval returns a "waiting" marker instead of throwing, so the other branches carry on (an `each` worker moves on to the next item).
- When every branch has finished or is waiting, the run pauses. The saved run records which branches finished (with their results), which wait (each with its agent's conversation and the request's key), and what finished branches' tool calls did (for the stage's trace entry).
- The pause asks about one waiting branch: the lowest index. Answering it continues **only that branch**. Finished branches return their saved results; other waiting branches stay waiting. If branches are still waiting, the run pauses again with the next one (a new pause id, so a new approval link), until none are. Then the stage completes with its results in order, and the run goes on.

A branch arm pauses like a top-level agent stage. The saved run records the arm it chose, so resuming continues that arm without evaluating the conditions again.

`halo run` in a terminal asks one question at a time: prompts from branches that ask together are queued, so one typed answer can't answer two questions.

`halo validate` (so `halo plan` and editors too) warns where a pipeline calls another whose agent asks for approval, directly or through further calls, since that can't pause. The warning covers approvals only: a `|! yield` or `~> listen` in a called pipeline has the same, long-documented limit and isn't flagged, so the many examples that rely on it in a terminal stay warning-free.

The migration `branch-approvals-pause` (1.13.0) lists, for `halo migrate`, each agent in a branch that now pauses instead of failing, and each place the new warning fires (it makes `halo validate --strict` fail there).

### Persisted state

`RunSnapshot.branches` (new, optional):

```ts
type BranchesPaused =
  | { kind: "branch"; stage: number; arm: number }
  | {
      kind: "fanout" | "each";
      stage: number;
      count: number;              // branches in the stage
      listHash?: string;          // each: SHA-256 of the list
      done: Record<number, { value: unknown }>;
      waiting: Record<number, { session: AgentSession; key?: string; message?: string }>;
      asking: number;             // the branch the run's pause asks about
      effects?: string[];
    };
```

Old snapshots have no `branches` and resume exactly as before. The top-level `paused`, `waitingFor` (`"approval"`), and pause id work as for any approval, so `halo serve`'s signed links, the signal API, Slack notices, Studio, `halo resume`, and `halo mcp` needed no change: they see one pause waiting for `"approval"`.

### Where it applies

| Approval asked from | Without a handler |
|---|---|
| Top-level agent stage | Pauses (unchanged) |
| An agent that is a branch of a top-level `\|* { }` or `\|* each` | **Pauses (new)** |
| An agent that is a top-level branch arm | **Pauses (new)** |
| A pipeline called from another pipeline (also from a fan-out branch) | `APPROVAL_NEEDED`, as before, with a message naming the called pipeline; `halo validate` warns |
| A tool provider's own question (a browser's wallet) inside a branch | `APPROVAL_NEEDED`, as before |
| A fan-out or `each` where a branch has its own Docker sandbox | `APPROVAL_NEEDED` (see Not yet) |
| Any of these with `onInterrupt` (the CLI in a terminal), a mock, or `--auto-approve` | Asked at once, as before |

## Guarantees (each has a test in `test/fanout-approvals.test.ts`)

- **No change without an approval.** When nothing asks for approval, branches run, fail and report as before: the same results and order, the first failure stops the others, the same events and idempotency keys. A connection a branch needs, with no approval in the stage, pauses and reruns the whole stage on resume, as before.
- **Finished branches don't run again.** Their results come from the saved run; their models aren't asked and their tools aren't called again. This holds across processes (`FileRunStore`) and under `halo serve`.
- **Waiting branches continue their conversations.** The approved call runs, then the rest of that turn's calls, and the model isn't asked again for that turn. Calls that ran before the pause don't run again (the rule for a top-level agent).
- **One answer, one request.** An answer goes to the request it was asked for (its key), and to the branch the pause asked about. An answer meant for an earlier pause is refused (`pauseId`). A run can be claimed by one resume only, as before.
- **Failures fail.** A branch that fails stops the others and fails the run, even while another branch waits.
- **A declined call** tells that branch's model, with the reason, as for a top-level agent.
- **No leftovers.** The saved branch state is used only by the stage it was saved for; a later pause in the same run carries none of it.

## Non-guarantees

- **One question at a time.** With several branches waiting, a person answers them one by one, lowest index first. There is no batch answer.
- **The stage waits for every branch.** It, and the run, finish only when every waiting branch has been answered.
- **Crash recovery repeats the approval.** If the process dies after an answer but before the stage ends, picking the run up (`continueRun`, `resumeRuns`) keeps the finished branches, and the answered branch asks again. A call it had already made after the answer runs again with the same idempotency key, as for a top-level agent today.
- **A connection needed while another branch waits.** The saved state is kept: finished branches stay finished, waiting ones keep waiting, and the branch that needed the connection continues its conversation once connected. Branches that the failure stopped run again from the start (with the same idempotency keys), and their tool calls count twice in the stage's trace `effectsHash`.
- **Policy checks run again** for the call being approved when its branch resumes. A policy edited while the run waited applies.
- **Editing the pipeline while a run waits.** If the stage's kind or number of branches changed, or an `each` list differs, the resumed run fails with `RESUME_MISMATCH` (the paused run is used up, as for any resume that fails). Other edits aren't detected.

## Not yet

- **Called pipelines (scope (b)).** A pipeline called from another pipeline still can't pause at an approval, `|! yield`, or `~> listen`. Re-entering a callee needs its own saved stage, data and sessions, nested per call, and every caller up the chain (including fan-out branches) re-entered too: a larger change to the snapshot format, left for its own design.
- **Docker sandboxes per branch.** A fan-out gives each branch its own Docker sandbox. Those aren't saved across a pause (only the run's own sandboxes are), and `keep(fork: n)` needs every branch's. Such a fan-out fails with `APPROVAL_NEEDED` instead of pausing. If the asking branch has the sandbox, it fails at once; if only a sibling has one, after the other branches finish. E2B and Daytona sandboxes are shared by the branches, and kept as before.
- **Provider approvals in branches** (a browser's wallet, which validate already refuses in fan-outs).
- **Answering several waiting branches at once**: an API taking a branch index, and Studio listing every waiting branch.
- **An end-to-end `halo run` / `halo resume` subprocess test** for a fan-out pause. The library path both commands use is tested (`signal` across two runtimes sharing a `FileRunStore`).
