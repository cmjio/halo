# Best of N beyond code

**Status:** built: `System.Item(list, index: n)`, `Data.diff_text(before, after)`, the "Beyond code" section of [the best-of-N guide](../docs/guide/best-of-n.md), and two examples (`examples/patterns/best-of-n-writing.halo`, `examples/patterns/best-of-n-frames.halo`). Not built: see [Not yet](#not-yet).

## The problem

[Best of N](../docs/guide/best-of-n.md) was written for code: `|* each` runs N attempts, each in its own fork of a Docker sandbox, a picker chooses one, `Lab.keep(fork: n)` makes that fork the run's sandbox, and `Lab.diff()` shows what it changed. `keep` and `diff` belong to `Remote`, because forks do.

Most best-of-N work isn't code: three rewrites of an intro, three directions for a landing-page frame, four generated images. There the attempts are plain values in `context.data.attempts`, and a pipeline needs three things it couldn't do cleanly:

1. **Take the chosen attempt.** The picker answers `{ "index": 1 }`, but a path can't be indexed by another value: `context.data.attempts.1` works, `context.data.attempts.{best.index}` doesn't exist.
2. **Compare.** Show a person (or the picker) what an attempt changed from the original, as a diff they can read.
3. **Let a person choose**, after the attempts, before anything is kept.

## What already exists, and suffices

| Need | Already there |
|---|---|
| N attempts at once | `\|* each(x in [...], concurrency: n) => ... as attempts` (results keep the list's order) |
| One attempt as several values | a called pipeline per attempt ending in `System.Value(...)` |
| A picker | any agent; a `Require(JSON)` policy makes a non-JSON answer a violation |
| Grade one attempt against criteria | the `Judge` preset (`{ pass, score, reasons, fixes }`) |
| Structured diff (JSON) | `Data.diff(before, after, key?)` → `{ changed, count, changes: [{ path, type, before, after }] }` |
| Show candidates to a person | `\|! yield("...", [context.data.attempts])`: a list argument is an attachment |
| A person's choice as a number | a typed answer is parsed as JSON, so typing `2` gives `2` |
| Branch on the answer | `\|? { (context.data.choice.approved == true) => ..., else => ... }` |
| Per-item cleanup | `\|* each(f in frames) => Discard(...)`, where `index` is the item's position |

`halo compare` (src/compare.ts) judges two *versions of a .halo file* pairwise on recorded runs. It isn't an in-run tool, so it isn't part of this.

`Data.get(data: context.data.attempts, path: "{{best.index}}")` can already take an attempt by index, but it isn't good enough to recommend: an index that's out of range (a picker answering `3` for three attempts, or nothing at all) gives `null`, and the run carries on with `null` as the winning draft; and the model's answer is spliced into a path string.

## Design

### `System.Item(list, index: n)`

Takes item `n` (from 0) of a list.

```halo
|> Picker.choose("Which attempt is best?", context.data.attempts) as best
|> System.Item(context.data.attempts, index: context.data.best.index) as winner
```

- The list is the first positional argument, or the flowing value when there's none. The index is `index:` or the second positional argument.
- The index must be a whole number from 0 to the list's length minus 1. A whole number written as text (`"1"`, as a model or a button may send it) counts. Anything else, including a missing index, an out-of-range one or a negative one, **fails the run** with a message naming the index and the list's length. Picking the wrong attempt silently is the failure that matters here, so there is no `null` and no negative indexing.
- Built into `System`, beside `System.Value` and `System.Pick`: nothing to declare, deterministic, no effect. `halo plan` shows it as a control step with no effects.
- `halo validate` checks what it can see: a missing index; a written index that isn't a whole number ≥ 0; a written index past the end of a written list.
- `halo test` needs no mock for it (it runs in-process), and a mocked picker drives it.

### `Data.diff_text(before, after, context_lines?)`

A line diff, for reading:

```halo
tool Rows : Data()
|> Rows.diff_text(before: draft, after: context.data.winner) as changes
```

Returns `{ changed, added, removed, patch }`: `patch` is a unified diff (`--- before` / `+++ after`, `@@` hunks, `context_lines` around each change, default 3), `added`/`removed` count lines. It reuses `unifiedDiff` from `src/diff.ts` (which `halo evolve` uses), so there is one diff in the codebase.

- Text is compared as it is. Anything else (an agent's JSON answer, a list) is compared as JSON with sorted keys and two-space indent, so key order is never a change and a structured value still gives a readable patch. `Data.diff` stays the structural one.
- A missing or `null` side is empty text, so `diff_text(before: null, after: x)` shows `x` as all added.
- Limits: each side at most 5,000,000 characters, and the changed region at most 4,000,000 line pairs (the LCS table; two unrelated 2,000-line texts). Past them it fails with `TOOL_ARGUMENT` rather than use the memory.
- On `Data` rather than `System` because `Data` is where reshaping and `diff` already live, an agent equipped with `Data` can call it, and its effect (`read`) is declared like every other `Data` method.

Rejected: making `Data.diff` diff strings line by line. It returns `{ changes: [{ path: ".", type: "changed" }] }` for two strings today, so that would break pipelines that read it.

### A person chooses

Approvals can't pause inside a fan-out, so the choice goes after it, at the top level of the pipeline that's run:

```halo
|! yield("The picker suggests attempt {{best.index}}: {{best.why}}. Reply approve, or another attempt's number.", [context.data.attempts]) as choice
|? (context.data.choice.approved != false)
|? {
     (context.data.choice.approved == true) => System.Value(context.data.best.index),
     else => System.Value(context.data.choice)
   } as chosen
|> System.Item(context.data.attempts, index: context.data.chosen) as winner
```

A typed `2` is the number 2 (no `approved` field, so the `else` arm); `approve` keeps the suggestion; `no` stops the run at the gate. `System.Item` checks the number before anything acts on it.

### The shared mutable target

A Docker fork is the only thing a fan-out copies. An MCP server, a Figma file, a Google Doc, a database, a `KV` store, a local `Bash()` and an E2B or Daytona sandbox are one thing that every branch sees and changes at the same time. Attempts that edit "the hero frame" overwrite each other, the picker compares attempts that aren't what they say, and "delete the losers" can delete the winner's work.

The guide recommends, in order:

1. **Attempts return values; the pipeline writes.** The agents in the fan-out answer with text or JSON and hold no write tools. Nothing shared changes until the choice is made.
2. **One target per attempt, made by the pipeline.** When an attempt must exist somewhere (a frame on a canvas, a draft document), the pipeline creates it, one per attempt, and keeps the list of ids it made. The writes target ids the pipeline holds, never a shared one.
3. **The pipeline, not an agent, cleans up and publishes.** Deny destructive and publishing tools to the attempt agents (`DenyTools`). After the choice, the pipeline deletes the other attempts by position in its own list, and writes to the final destination once.

`examples/patterns/best-of-n-frames.halo` does all three with an MCP-shaped design tool.

## Not yet

- **Fencing an agent to its own target.** A prompt that says "work only inside frame 12:3" is an instruction, not a fence. Tool argument rules (`Fixed`, `Match`) take literals and `Env` values, not a value of the branch, so a per-attempt fence for an agent that writes isn't possible. The examples avoid it by keeping writes in the pipeline.
- **Asking a person inside a fan-out** (e.g. one approval per attempt). Another workstream.
- **A cleanup helper** such as `System.Item(list, except: n)`. Deleting "every other attempt" is a called pipeline with a branch on `index` (shown in the frames example); a helper can come if that proves common.
- **Word-level diffs.** `diff_text` is per line; prose with one paragraph per line diffs per paragraph.
- **Comparing images.** A diff of two images isn't meaningful; image attempts are compared by a picker with a vision model, or by a person shown them as `yield` attachments.
- **Forks for other targets** (copying a Figma page or a database per branch). Provider-specific; out of scope.
