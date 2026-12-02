# Best of N

For a hard change, one attempt by a coding agent is a coin toss. Several attempts, each run and tested, and then a choice between them, is much less of one. The catch is that attempts in one shared sandbox trample each other's files. A Docker sandbox solves that by **forking**: each branch of a fan-out gets its own copy of the sandbox, all starting from the same files, and afterwards the run carries on with the one you keep.

The finished file is [`examples/patterns/best-of-n.halo`](https://github.com/cmjio/halo/blob/main/examples/patterns/best-of-n.halo). For writing, designs and other work whose attempts are values rather than files, see [Beyond code](#beyond-code).

```halo
policy Budget : MaxSpend(3.00)
policy StayInside : DenyTools("Lab.apply", "Lab.download", "Lab.keep")

tool Lab : Remote("docker", from: ".", hosts: ["pypi.org", "*.pythonhosted.org", "registry.npmjs.org"])

agent Dev [anthropic/claude-sonnet-4-5, preset: Coder, sandbox: Lab]
  requires Budget, StayInside

agent Picker [anthropic/claude-sonnet-4-5, temp: 0.0]
  system """
    You compare attempts at the same coding task. Prefer an attempt whose tests passed, then the
    smallest change, then the clearest code. Attempts are numbered from 0.
    Reply with JSON: {"index": 0, "why": "..."}
  """
  requires Budget

pipeline BestOfThree(task: String) -> Result:
  task
    |* each(style in ["the smallest change that works", "a thorough fix with a new test", "a fix that also tidies the code around it"], concurrency: 3) => Dev.work("{{task}}. Take this approach: {{style}}. Run the tests.") as attempts
    |> Picker.choose("Task: {{task}}. Which attempt should we keep?", context.data.attempts) as best
    |> Lab.keep(fork: context.data.best.index) as kept
    |> Lab.diff()
```

## What happens

1. **The fan-out forks.** `|* each` runs `Dev.work` three times at once. The first time a branch uses `Lab`, Halo saves the sandbox as it was when the fan-out started (`docker commit`) and starts the branch's own container from it. Here the run hadn't used `Lab` yet, so each branch starts from a fresh copy of the project (`from: "."`). Had an earlier stage installed dependencies, every branch would start with them installed.
2. **Each attempt works alone.** The three agents edit, install and run tests in three containers. One branch's `rm -rf build` can't touch another's.
3. **The branches end.** When the fan-out finishes, each branch's sandbox is saved, and its container stops. `context.data.attempts` holds the three agents' answers.
4. **You choose.** `Lab.keep(fork: n)` makes branch `n`'s sandbox the run's. The next call to `Lab` starts a container from it, so `Lab.diff()` shows what that attempt changed, compared with the project as it was copied in.

`|* { A(), B() }` forks the same way, one branch per call. A fan-out inside a branch forks from that branch. A branch that never used the sandbox has nothing to keep, and `keep` says so.

## Choosing well

The picker is only as good as what it's shown. Give it evidence, not just each attempt's description of itself:

- Ask each attempt to end with the test command it ran and the result (the `Coder` preset does this).
- Better still, check for yourself: run the tests in each branch as part of the branch, so the result comes from the sandbox rather than from the agent. A pipeline called once per attempt can do both:

```halo
pipeline Attempt(task: String, style: String) -> Result:
  task
    |> Dev.work("{{task}}. Take this approach: {{style}}. Run the tests.") as report
    |> Lab.run(command: "npm test 2>&1 | tail -20") as tests
    |> System.Value([context.data.report, context.data.tests])

pipeline BestOfThreeChecked(task: String) -> Result:
  task
    |* each(style in ["minimal", "thorough", "tidy"], concurrency: 3) => Attempt(task: task, style: style) as attempts
    |> Picker.choose("Task: {{task}}. Which attempt should we keep?", context.data.attempts) as best
    |> Lab.keep(fork: context.data.best.index)
    |> Lab.diff()
```

Each attempt is now the agent's report paired with the tests' real result (`exitCode`, `stdout`), so the picker compares what the sandbox says, not just what the agents claim. A called pipeline runs inside the branch that called it, so `Dev` and the `Lab.run` after it use the same fork.

- Make the decision a person's when it matters: put `Lab.diff()` in a `|! yield` before anything is applied (see [Coding Agents](./coding-agents.md#getting-the-work-back)).

## What it costs

- **Models:** N attempts cost about N times one attempt. `MaxSpend` caps the whole run, across all branches.
- **Time:** the attempts run at once (`concurrency:`), so the run takes about as long as the slowest one.
- **Disk:** each branch's snapshot is an image layer holding what that branch changed, on top of the image. Fork snapshots are removed when the run ends; `halo sandboxes` shows any left by a run that crashed, and `halo sandboxes prune` removes them.

## Limits

- Forks need Docker or unkernel. E2B and Daytona sandboxes don't fork: every branch of a fan-out uses the run's one sandbox, so attempts would share files. Use `Remote("docker")` (not `"auto"`) for best-of-N. An unkernel fork costs 20 to 50 MB of disk and a second or two, and the branches share Halo's one thread, so CPU-bound attempts take turns.
- `keep` follows the most recent fan-out at the same level. Call it before the next fan-out.

## Trying it offline

```json
{
  "Dev.work": "Done; tests pass.",
  "Picker.choose": { "index": 1, "why": "Passed, and added a regression test." },
  "Lab.keep": { "fork": 1, "snapshot": "halo-sandbox:mock" },
  "Lab.diff": { "files": [{ "path": "csv.py", "status": "modified" }], "patch": "..." }
}
```

```bash
halo test examples/patterns/best-of-n.halo --arg task="Handle quoted commas" --mocks mocks.json
```

## Beyond code

Forks, `keep` and `diff` are for files in a Docker sandbox. For most other work, a piece of writing, a design, a generated image, each attempt is a value: the agent's answer, in `context.data.attempts`. Two helpers do for values what `keep` and `diff` do for a sandbox:

| For code in a sandbox | For values |
|---|---|
| `Lab.keep(fork: n)` | `System.Item(context.data.attempts, index: n)`: item `n` of the list |
| `Lab.diff()` | `Rows.diff_text(before: original, after: attempt)`, with `tool Rows : Data()`: a patch to read |
| `\|! yield` with the patch | `\|! yield` with the attempts or their diffs, then a branch on the answer |

### Writing

The finished file is [`examples/patterns/best-of-n-writing.halo`](https://github.com/cmjio/halo/blob/main/examples/patterns/best-of-n-writing.halo).

```halo
policy Budget : MaxSpend(0.50)
policy Answer : Require(JSON)

tool Rows : Data()

agent Writer [anthropic/claude-sonnet-4-5, preset: Writer, temp: 0.9]
  requires Budget

agent Picker [anthropic/claude-sonnet-4-5, temp: 0.0]
  system """
    You compare rewrites of the same draft. Prefer the one that is clearest for its reader,
    then the one that keeps every fact in the draft, then the shortest. Rewrites are numbered from 0.
    Reply with JSON: {"index": 0, "why": "..."}
  """
  requires Budget, Answer

pipeline BestRewrite(draft: String) -> Result:
  draft
    |* each(angle in ["plainer and shorter", "more concrete, with one example", "warmer, for a first-time reader"], concurrency: 3) => Writer.rewrite("Rewrite this draft. Make it {{angle}}. Keep every fact.\n\n{{draft}}") as attempts
    |* each(attempt in context.data.attempts) => Rows.diff_text(before: draft, after: attempt) as diffs
    |> Picker.choose("The draft:\n{{draft}}\n\nWhich rewrite should replace it?", context.data.attempts) as best
    |! yield("The picker suggests rewrite {{best.index}}: {{best.why}}\nReply approve to keep it, 0, 1 or 2 to take another, or no.", attachments: context.data.diffs.patch) as choice
    |? (context.data.choice.approved != false)
    |? {
         (context.data.choice.approved == true) => System.Value(context.data.best.index),
         else => System.Value(context.data.choice)
       } as chosen
    |> System.Item(context.data.attempts, index: context.data.chosen) as winner
```

- **The attempts are values.** Three rewrites run at once and land in `context.data.attempts`, in the order of the `each` list. Nothing outside the run changes until someone has chosen.
- **`Rows.diff_text`** compares two values line by line and returns `{ changed, added, removed, patch }`, where `patch` is a unified diff (`--- before`, `+++ after`, `@@` hunks with three lines of context; `context_lines:` changes that). Text is compared as it is. Anything else, such as an agent's JSON answer, is compared as JSON with sorted keys, so key order never counts as a change. A `null` side counts as empty. For a path-by-path list of what changed in JSON, use `Rows.diff(before, after)` instead.
- **Every attempt against the original:** `|* each(attempt in ...) => Rows.diff_text(...)` gives one diff per attempt, and `diffs[n]` belongs to `attempts[n]`. To compare two attempts with each other, give both: `Rows.diff_text(before: context.data.attempts.0, after: context.data.attempts.1)`.
- **`System.Item(list, index: n)`** takes item `n`, counting from 0. The index must be a whole number in range. One written as text (`"1"`) counts, because a model or a Slack button may send it that way. Anything else fails the run with a message that names the index and the list's length: a picker that forgot `index`, or answered `3` when there were three attempts. The run never carries on with nothing as the winner. `halo validate` checks an index written in the file.
- The picker's `Require(JSON)` policy makes an answer that isn't JSON a violation, not a winner.

A line diff of prose works per paragraph when each paragraph is one line, which is how models usually write.

### Letting a person choose

The `|! yield` shows the picker's suggestion with the three diffs attached. The answer decides what happens next:

| The person answers | `context.data.choice` | What happens |
|---|---|---|
| `approve` (or `yes`, `ok`) | `{ approved: true, ... }` | the picker's suggestion is kept |
| `2` | `2` | attempt 2 is kept: typed answers are read as JSON, so a number is a number |
| `no` | `{ approved: false, ... }` | the gate stops the run (status `halted`) |
| `7` | `7` | `System.Item` fails the run: there is no attempt 7 |

An answer can come from the terminal under `halo run`, from `halo resume <file> <runId> --payload 2`, or from `runtime.signal(runId, "yield", 2)` (see [Human-in-the-Loop](./architecture/human-in-the-loop.md)).

**Ask after the fan-out, at the top level.** A run can only pause at a stage of the pipeline you ran. A `yield` inside a fan-out branch, an `each`, or a called pipeline can't pause it: unless a handler (like the terminal prompt) answers right away, it fails. So the attempts run, the fan-out ends, and the question comes next.

To have a person choose without a picker, drop the picker and the branch:

```halo
    |! yield("Reply with the number of the rewrite to keep (0, 1 or 2).", attachments: context.data.diffs.patch) as choice
    |> System.Item(context.data.attempts, index: context.data.choice) as winner
```

`halo test` answers every `yield` with an approval, not a number, so give that file a mock answer: `"yield": 1`.

### Designs, documents, and anything else that lives somewhere

A fan-out copies one thing: a Docker sandbox. An MCP server, a Figma file, a Google Doc, a database, a `KV` or `SQLite` store, a `Bash()` shell on this machine, a browser, and an E2B or Daytona sandbox are each **one shared, mutable target**. Every branch sees and changes it at the same time. Three attempts told to "redesign the hero frame" draw over each other, the picker compares attempts that aren't what they say, and "delete the losers" can delete the winner's work.

Three rules avoid it:

1. **Attempts return values; the pipeline writes.** The agents in the fan-out answer with text or JSON and don't equip the tools that write. Nothing shared changes until there's a choice.
2. **One target per attempt, made by the pipeline.** When each attempt has to exist somewhere a person can look at it (a frame on a page, a draft document), the pipeline creates them, one per attempt, and keeps the list of ids it got back. Every later write names an id from that list, never a shared one.
3. **The pipeline cleans up and publishes, after the choice.** It deletes the other attempts by their position in its own list, and writes to the final destination once. If an attempt's agent must equip a tool that can write, deny it the destructive and publishing methods (`DenyTools("Canvas.delete_node", "Canvas.publish")`).

Telling an agent "work only inside frame 12:3" is an instruction, not a fence. Tool rules (`Fixed`, `Match`) take values written in the file, not a different value in each branch, so they can't keep each attempt to its own frame. That is why rule 1 comes first.

[`examples/patterns/best-of-n-frames.halo`](https://github.com/cmjio/halo/blob/main/examples/patterns/best-of-n-frames.halo) follows all three with a design tool reached over MCP. The tool names (`create_frame`, `delete_node`) stand in for your server's:

```halo
tool Canvas : MCP(url: "https://figma-mcp.example/mcp", apiKey: Env.FIGMA_MCP_KEY)

pipeline BestFrame(brief: String, page: String) -> Result:
  brief
    // Designers answer with specs; they equip no tools
    |* each(direction in ["bold type, no imagery", "product screenshot on the right", "illustration with a short headline"], concurrency: 3) => Designer.design("Brief: {{brief}}\nDirection: {{direction}}") as specs
    // One frame per attempt, made by the pipeline: frames[n] holds specs[n]
    |* each(spec in context.data.specs, concurrency: 1) => Canvas.create_frame(page: page, name: "Attempt {{index}}", spec: spec) as frames
    |> Picker.choose("Brief: {{brief}}. Which design should we keep?", context.data.specs) as best
    |! yield("The picker suggests Attempt {{best.index}}: {{best.why}}\nThe frames are Attempt 0, 1 and 2 on the page {{page}}. Reply approve to keep it, 0, 1 or 2 to keep another, or no.") as choice
    |? (context.data.choice.approved != false)
    |? {
         (context.data.choice.approved == true) => System.Value(context.data.best.index),
         else => System.Value(context.data.choice)
       } as chosen
    // Checked before anything is deleted
    |> System.Item(context.data.frames, index: context.data.chosen) as winner
    |* each(frame in context.data.frames) => Discard(frame: frame, position: index, keep: context.data.chosen)
    |> System.Value(context.data.winner)

pipeline Discard(frame: Result, position: Number, keep: Number) -> Result:
  frame
    |? {
         (position != keep) => Canvas.delete_node(id: frame.id),
         else => System.Value(frame)
       }
```

- The person looks at the real frames on the page before answering, and nothing is deleted until they have.
- `System.Item` checks the chosen index *before* the deletes, so a bad answer stops the run with all three frames still there.
- `Discard` deletes by position (`index` in an `each` is the item's position), so it only ever deletes ids the pipeline itself created.
- `halo plan` lists `Canvas.create_frame` and `Canvas.delete_node` with effect unknown, under "Acts on the world without asking": an MCP server only says what its tools do at run time. Read that line before running a file like this one against a real file.

### Images

Generated images are attempts like any other: a list of `Image` values. Images in what an agent is given are sent to its model, so a picker on a model that reads images can compare them (see [Types](../reference/types.md)). A text diff of two images means nothing; let the picker or a person compare them, and use `System.Item` to take the one chosen.

### Trying them offline

`halo test` mocks every tool, `Data` included. `Data` runs in-process, so mark it `"live"` to see real diffs:

```json
{
  "Rows": "live",
  "Writer.rewrite": "Ship on Friday, sleep on Friday night.",
  "Picker.choose": { "index": 1, "why": "Concrete, and keeps the draft's promise." }
}
```

```bash
halo test examples/patterns/best-of-n-writing.halo --arg draft="Our app helps teams ship." --mocks mocks.json
```

The picker's mock has to be JSON with an `index`. Without it, `Require(JSON)` stops the run at the picker, which is what should happen with a real model too. The frames example's header has its mocks.

## Next

- [Coding Agents That Run Their Code](./coding-agents.md): the sandbox, a project in, a diff out.
- [Forks](../stdlib/remote.md#forks) in the Remote reference.
