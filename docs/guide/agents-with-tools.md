# Agents with Tools

By default a pipeline decides every tool call. Give an agent call `tools:` and the agent chooses its own calls instead: it asks for a tool, sees the result, and asks for another, until it answers. Halo uses each provider's native tool calling. Every call the agent asks for is checked against its [tool policies](../stdlib/policies.md#tool-rules) before it runs.

```halo
policy FixerTools : AllowTools("Code.*", "Tests.run")
  & DenyTools("Code.delete")
  & DenyArgs("Code.write", "path", "\\.test\\.")
  & DenyArgs("Tests.run", "command", "^(?!bun test[\\w ./-]*$)")

tool Code  : Workspace("{{workdir}}", write: true)
tool Tests : Bash(cwd: "{{workdir}}", timeout_ms: 120000)

agent Fixer [anthropic/claude-sonnet-4-5, temp: 0.0, max_steps: 40]
  system "You fix a TypeScript project until its acceptance tests pass. Run them with Tests.run."
  equips Code, Tests
  requires FixerTools

pipeline FixUntilGreen(workdir: String, spec: String) -> Result:
  workdir
    |> Fixer.fix("Make the acceptance tests pass. The spec:", spec, tools: [Code, Tests]) as report
    |> Tests.run(command: "bun test acceptance.test.ts 2>&1 | tail -40") as result
    |<> loop(Fixer, (context.data.result.exitCode != 0), max: 3)
    |> System.Value(context.data.report)
```

The fixer runs the tests, reads files, edits them, and runs the tests again, choosing each step itself. The policy keeps it inside the project's files, away from the tests, and limits the shell to `bun test`. Both `DenyArgs` rules here use the three-argument form, which checks one named argument (`path`, `command`); `DenyArgs(tool, regex)` checks every argument value, each on its own. The pipeline then runs the tests itself and sends the fixer back if they still fail. This is `FixUntilGreen` in the repository's `examples/engineering/software-team.halo`.

## Giving an agent a computer

The fixer above runs commands on your machine, fenced by policies. To have an agent run code somewhere it can't reach your files at all, give it a sandbox instead: `sandbox: "auto"` in its brackets gives it a fresh Docker container or cloud sandbox for each run, with its own `Remote` tool. See [Coding Agents That Run Their Code](./coding-agents.md).

## Choosing the tools

| Written | Offers |
|---|---|
| `Agent.task(tools: [A, B])` | The methods of `A` and `B` |
| `tools: auto` in the agent's brackets, or on a call | Every tool the agent `equips`, except `VectorStore` and `File` stores |
| `tools: none` on a call | No tools for that call |

Each tool must be declared and in the agent's `equips`. `halo validate` reports a name that isn't, and so does the runtime. Equipped `VectorStore` and `File` stores still add context to the prompt as before (see [Stores](../stdlib/stores.md)).

Without `tools:`, an agent call is one model request, as it always was. `tool: T` still means "call `T` first, then give the agent its result" (see [Core Concepts](./concepts.md)).

The model sees each method as a function named `Tool__method` (for example `Code__edit`), with the provider's description and the method's arguments as JSON Schema. Built-in providers describe their methods; `halo tools` lists them. An MCP tool's methods come from its server when the call starts. A provider registered with `registerToolProvider(name, provider)` and no third `info` argument can't be offered, and the call fails with `TOOL_CONFIG` (see [Custom Tools](./integrations/custom-tools.md)). Methods that a policy hides are not offered at all.

## The tool loop

1. Halo sends the conversation (system prompt, the call's prompt, and every turn so far) with the offered tools.
2. If the model answers without asking for tools, that answer is the call's result. Output policies, schemas and `@correct` apply to it as usual.
3. Otherwise Halo runs the calls it asked for, in order. Each is checked against the agent's policies (its tool rules, and its `Block` and `Redact` rules on the arguments, since a tool call is part of its answer), may wait for a person's approval, and then runs. Its result becomes a tool message in the conversation.
4. Halo asks the model again. After `max_steps` requests that asked for tools, the next request tells the model it has used its steps and asks for an answer with tools turned off.

| Setting | Where | Default |
|---|---|---|
| `max_steps` | The agent's brackets, or the call | 10 |
| `tool_result_chars` | The agent's brackets, or the call | 16000 |

A tool result is turned into text (JSON for anything that isn't a string). The agent's input policies read all of it, because it is input to the model: `Redact` replaces what it matches (before the cut, so a secret that straddles it is masked whole rather than shown in part), the text is cut at `tool_result_chars`, and a `Block` match in what is left replaces the whole result with a note saying it was withheld. A tool's error message goes back to the model the same way (redacted, cut at `tool_result_chars`). The `tool` event (and so Studio's telemetry) gets the result with the agent's `Redact` and `Block` policies applied in the same way. [Recordings](./plan-and-replay.md#recordings) keep it the same way, so no secret the model never saw ends up in `.halo`; a replay applies the policies again and gets the same text. A search result (`Workspace.search`, `Git.grep`) also loses any line those policies would change, rather than showing it redacted: whether a line matched is enough to spell a secret out one guess at a time.

A tool call an agent chooses gets only the arguments the model gave. The pipeline's flowing value is never added to it.

### When something goes wrong

The run doesn't fail because one tool call did. The model gets a message instead and decides what to do next:

| What happened | The model sees |
|---|---|
| It named a function that doesn't exist | `Error: there is no tool named "…". You can call: …` |
| A policy refused the call | `Refused by policy "…": …. Don't try this call again.` |
| A person declined it | `A person declined this call: <reason>. Don't try it again; …` |
| The tool threw | `Error: <message>` |

Cancellation, timeouts on the run, and pauses still stop the call.

### Cost

Each step is a separate model request, counted in `context.meta.cost` and by `MaxSpend` like any other. Every request resends the whole conversation, so a long tool conversation costs more than its number of steps times one call. `halo plan` estimates the worst case as `max_steps + 1` requests that each grow by a full reply (see [Plan and Replay](./plan-and-replay.md)).

### With other directives

- `@correct(n)`: when a policy rejects the final answer, Halo adds a message saying why to the same conversation and asks again. The agent keeps what its tools told it.
- `|<> loop(Agent, ...)`: going back to the agent's stage starts a new conversation. The loop's feedback (the check that failed and the agent's previous answer) is in the new prompt.
- `@retry` and `@timeout` apply to each model request in the conversation.

## Model providers

| Provider | Tool calling |
|---|---|
| OpenAI, OpenRouter, Together | `tools` as functions, results as `tool` messages |
| Anthropic | `tool_use` and `tool_result` blocks |
| Google Gemini | `functionDeclarations`; signed parts are sent back unchanged |
| Ollama | `tools` on `/api/chat` |
| Replicate | Not supported. An agent with tools on a Replicate model fails with `TOOL_CONFIG` |

Whether a model can call tools also depends on the model. OpenRouter, Together and Ollama serve many that can't, and their API then returns an error. Ollama has no way to turn tools off for the last request, so a model there may still ask for tools after `max_steps`: those calls are ignored, and its text is the answer.

A custom adapter sets `supportsTools = false` if its API can't call tools; otherwise it must send `req.tools` and parse tool calls in `parseResponse` (see [Custom Tools](./integrations/custom-tools.md#model-providers)).

## Approvals

`ApproveTools(...)` and `ApproveEffects(...)` make a call wait for a person (see [tool rules](../stdlib/policies.md#tool-rules)):

```halo
policy Careful : AllowTools("Files.*") & ApproveEffects(write)

tool Files : Workspace("./notes", write: true)

agent Clerk [openai/gpt-4o]
  equips Files
  requires Careful

pipeline Tidy(task: String) -> Result:
  task |> Clerk.work(tools: [Files])
```

Before an approved call runs, Halo asks, in this order:

1. A mock for `"Files.write?"` or `"approval"`, in tests.
2. The `onInterrupt` handler. Its request has `channel: "approval"`, a `message` like `Allow Clerk to call Files.write with {...}? (policy Careful)`, and `named: { target, args, policy, agent }`.
3. With no handler, the run **pauses**: `status: "paused"`, waiting for `"approval"`. The conversation so far and the calls still to run are saved with the paused run.

The question always shows the **whole call**: the target and every character of its arguments, never cut. A call whose arguments are longer than 20,000 characters is not asked about at all (a person can't review that much): it is refused with `arguments too long to review`, the tool doesn't run, and the model is told, so it can make the call again with less. A bidi or zero-width character in the arguments (such as `U+202E`, which can reorder how a command reads) is shown as `⟨U+202E⟩` in the question; the call that runs is unchanged. Other long text Halo shows in a question is cut visibly, with `[... N more characters cut, M in all]`.

These answers approve: `true`, the words `y`, `yes`, `approve`, `approved`, `allow`, `ok`, `okay`, and objects with `approved: true`, `action: "approve"`, or `status: "approved"`. Anything else declines, and the model is told so, with the reason if there is one: an object's `reason`, `comment`, or `text` (what the CLI and approval links make of typed text), or a plain string. A bare `no`, `reject`, `deny` or `decline` gives no reason. So typing `no, write to drafts/ instead` tells the model why.

Answering a paused run continues the same conversation: the approved call runs, then any other calls from that turn, and the model is not asked again for that turn. Calls that ran before the pause in the same turn don't run again.

```ts
const paused = await runtime.run("Tidy", { task: "merge the duplicate notes" });
// paused.status === "paused", paused.context.meta.paused.waitingFor === "approval"
const done = await runtime.signal(paused.runId, "approval", "approve");
```

| Where | How a person answers |
|---|---|
| `halo run` in a terminal | It asks `Allow? [y/N, or say why not]`. `y` approves; anything else declines, and pressing Enter alone declines |
| `halo run` without a terminal | The run pauses and prints `halo resume <file> <runId> --payload approve` |
| `halo run --auto-approve`, `halo test` | Every call is approved without asking |
| `halo serve` | A signed approval link, Studio, a Slack button, or `POST /api/runs/<id>/signal` with an answer such as `{"answer": "approve"}` (an empty one is refused; see [Serving pipelines](./production/serving.md#human-approval)) |
| The library | `onInterrupt`, or `runtime.signal(runId, "approval", answer)` |

### Where a run can pause

A run can pause for an approval when the agent is called by the pipeline that was started:

| The agent is | Pauses? |
|---|---|
| A stage: `\|> Clerk.work(...)` | Yes |
| A branch of `\|* { Clerk.work(...), Other.work(...) }` | Yes. The other branches finish first |
| The call of `\|* each(x in list) => Clerk.work(...)` | Yes. The other items finish first |
| A branch arm: `\|? { (cond) => Clerk.work(...), else => ... }` | Yes. Resuming continues the same arm |
| Inside a pipeline that another pipeline calls (also from a fan-out) | No |

In a fan-out or `each`, a branch that waits doesn't stop the others. When every branch has finished or is waiting, the run pauses. The saved run keeps each finished branch's result, and each waiting branch's conversation. The pause asks about one waiting branch, the lowest-numbered. Answering it continues **only that branch**: finished branches aren't run again, their models aren't asked again, and their tools aren't called again. If other branches are still waiting, the run pauses again for the next one, with a new pause (and a new approval link). When none are left, the stage ends with every branch's result, in order, and the run goes on.

Since each answer releases whichever branch the run is asking about, an answer has to say which pause it is for. Approval links and Slack buttons do. `POST /api/runs/<id>/signal` takes `pauseId` (`paused.pauseId` in `GET /api/runs/<id>`, which also gives the branch as `paused.branch`), and refuses with `409` an answer for a pause that's over, or a fan-out's or `each`'s branch approval sent without one, so a second click, or a tab left open, can't approve the next branch. `runtime.signal(runId, "approval", answer, { pauseId })` does the same in the library.

```halo
pipeline Tidy(task: String) -> Result:
  task |* { Clerk.work(tools: [Files]), Clerk.review(tools: [Files]) }
```

```ts
const paused = await runtime.run("Tidy", { task: "merge the duplicate notes" });
// Branch 0 waits for approval; branch 1 has finished.
const next = await runtime.signal(paused.runId, "approval", "approve");
// next.status is "paused" again if branch 1 also waits, else "completed"
```

A branch that fails still fails the run, as before, even if another branch waits. If the `|* { }` or `each` changed while the run waited (a different number of branches, or a different list), the resumed run fails with `RESUME_MISMATCH`.

The run still can't pause, and the call fails with `APPROVAL_NEEDED` when nothing can ask at once, for:

- a call inside a **pipeline called from another pipeline**. `halo validate` warns about these: call the agent from the calling pipeline instead;
- a question a **tool asks itself** (a browser's [wallet](../stdlib/wallet.md)) inside a branch;
- a fan-out or `each` whose branches each have their own **Docker sandbox** (a `Remote` tool). Those can't be kept while a run waits.

`halo run` in a terminal asks at once, one question at a time, even when several branches ask together. `halo serve`, `halo mcp`, and `halo run` without a terminal pause.

If the process dies after an answer but before the stage ends, picking the run up again (`resumeRuns` in [`halo serve`](./production/serving.md#runs-cut-short), or `runtime.continueRun`) keeps the finished branches. The branch that was answered asks again, and a call it had already made runs again with the same idempotency key, as for a top-level agent.

## Testing with mocks

A mock for an agent with tools gets three more fields on its request: `tools` (the `"Tool.method"` names offered), `messages` (the conversation so far), and `step` (1 for the first request, then 2, ...). To call tools, return `useTool(target, args)`, or a list of them. Anything else is the answer.

```ts
import { test, expect } from "bun:test";
import { HaloRuntime, parse, useTool, type MockRequest } from "halo";

test("the clerk reads, then answers", async () => {
  const runtime = new HaloRuntime().load(parse(source)).mockAll({
    "Clerk.work": (req: MockRequest) =>
      req.step === 1 ? useTool("Files.read", { path: "notes.md" }) : "Merged 2 notes.",
    "Files.read": { path: "notes.md", content: "a\nb\n", lines: 2 },
    approval: "approve",
  });
  const result = await runtime.run("Tidy", { task: "merge duplicates" });
  expect(result.output).toBe("Merged 2 notes.");
});
```

- The tools themselves run for real unless you mock them too (`"Files.read"`, or `"Files"` for every method). Their calls are still checked against the agent's policies, so a test shows what a policy refuses.
- `"Files.write?"` answers approvals for that target, and `approval` answers every other one. The specific key wins.
- Under `halo test` (and `--mock`), every agent answers with text on its first request, so no tools are called.

`test/agent-tools.test.ts` in the repository has more: refusals, `DenyArgs`, pausing for approval and resuming, and requests on the wire for each provider.

## Events

Every call an agent asks for emits an `agent_tool` event:

| Field | Value |
|---|---|
| `agent`, `target` | Who asked, and the `"Tool.method"` it asked for |
| `args` | The arguments, with the agent's `Redact` policies applied (or withheld if a `Block` matches) |
| `decision` | `allowed`, `approved`, `declined`, `refused`, or `error` |
| `detail` | The refusal, the error, or the person's reason |

The event comes after the call finishes. A call that ran also emits the usual `tool` event (its output redacted by the agent's policies), and is recorded in `context.meta.calls` with `agent` set to the agent that chose it. Each model request emits an `llm` event. A refused call is a policy violation: it is in `context.meta.violations` with `phase: "tool"`, and emits a `violation` event. A declined call is not a violation.
