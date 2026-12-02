# Guardrails & Safety

A system prompt can be talked around, but policy rules can't. They run in the runtime, in code, on every call to an agent that `requires` them.

```halo
policy Untrusted : Block(PromptInjection) & Redact(PII, APIKey)
policy Budget    : MaxSpend(5.00)
policy Shape     : Require(JSON) & MaxWords(400) & Block(Markdown)

@correct(2)
agent SupportBot [openai/gpt-4o-mini]
  system "You answer customer questions. Reply with JSON."
  requires Untrusted, Budget, Shape

pipeline Answer(question: String) -> Result:
  question |> SupportBot.answer()
```

On each `SupportBot` call:

1. **Budget.** If the run has already spent $5.00, the call fails before anything is sent.
2. **Input.** Emails, phone numbers, SSNs, cards, and API keys in the prompt (and in the results of tools it calls) are replaced with `[REDACTED:…]`. A prompt-injection pattern fails the call.
3. **Output.** The answer, and the arguments of any tool call it makes, are redacted the same way. It must parse as JSON, stay under 400 words, and contain no Markdown. If it doesn't, `@correct(2)` sends the model its rejected answer and the reason, up to two more times. After that, the run throws a `PolicyViolation`.

Every violation is added to `context.meta.violations` and emitted as a `violation` event. `halo run` prints each one.

The full rule and category list is in [Policies](../../stdlib/policies.md). The detectors are pattern-based, so treat them as one layer of defense, not a guarantee.

## Where agents run code

Policies decide what an agent may ask for. Where its commands run decides how much a mistake, or a successful injection, can reach. From least to most separated:

| Where | Reaches | Use for |
|---|---|---|
| `Bash`, `Workspace` | This machine, as you | Your own scripts, under tight `DenyArgs` |
| `Remote("user@host")` | That machine, as that login | A server the agent should operate |
| `Remote("docker")` | A container: none of your files, environment or secrets; a shared kernel | Model-written code, on a laptop or in CI |
| `Remote("docker", isolation: "vm")` | A container with its own kernel (gVisor or Kata) | Code you trust less, on your own hardware |
| `Remote("unkernel")` | Linux in WebAssembly inside Halo's own process: no host kernel, files or environment, but the engine is the wall and Halo's keys are in the same process | Model-written code where there's no Docker; not code from strangers |
| `Remote("e2b")`, `Remote("daytona")` | A VM on someone else's machine | Code from strangers |

Two rules close the gaps around a sandbox:

```halo
policy Deps       : AllowHosts("pypi.org", "*.pythonhosted.org")
policy StayInside : DenyTools("DevSandbox.apply", "DevSandbox.download")

agent Dev [anthropic/claude-sonnet-4-5, preset: Coder, sandbox: "docker"]
  requires Deps, StayInside
```

- **`AllowHosts`** is the network guardrail: the sandbox can reach those hosts and nothing else, so it can install packages but can't send your code or secrets anywhere. Every refused connection is a violation, like a refused tool call.
- **`DenyTools` on `apply` and `download`** keeps the sandbox's work inside it until the pipeline, after a person has looked at the diff, writes it back.

A real machine has no sandbox around it, so its limits are the ones you write. `AllowCommands(Box, "systemctl status *", "df -h")` lets an agent run those commands and no others: each command is checked as one simple command's words (`; && | $(...)` are refused, not allowed through) and sent as exactly the words that were checked. `reuse: true` shares one connection per run through a private socket, and every call to the machine is recorded in the run's trace: the host, the login, the command, the exit code and a hash of the output. A rule on a command can't see what a program does with its arguments (`find -exec`, `git -c`, `less`), so on a host you care about also restrict the key itself. See [A machine over SSH](../../stdlib/remote.md#a-machine-over-ssh).

See [Coding Agents That Run Their Code](../coding-agents.md) and [Remote Computers](../../stdlib/remote.md).

## Scopes: narrower limits for one task

An agent's policies and its sandbox's declaration are fixed in the source. When an orchestrator hands one task to a subagent, it can narrow them further for that call with `within`:

```halo
|* each(t in context.data.plan) => Task(task: t.task) within t.scope
```

A scope (`tools`, `files`, `hosts`, `secrets`, `budget`, `isolation`) can only narrow what the code allows: a planner that asks for another host, a path outside the sandbox's files, or a secret the tool doesn't take is refused before the task starts. Each scoped task gets a fresh sandbox of its own, a budget of its own, and an entry in the trace recording the limits it ran under. See [Scopes](./scopes.md).

## What is not enforced

`Tone(...)`, `Anonymize(...)` and `MaxDensity(...)` would each need a model to judge the content. The runtime **ignores** them, and `halo validate` warns about every one; run `halo validate --strict` in CI to make those warnings fail the build. A rule that can never be checked, such as `Require(Approver)`, a topic block like `Block(Competitors)`, or a misspelling like `maxspend(...)`, is an error, so the file doesn't load. See [Not enforced](../../stdlib/policies.md#not-enforced).

## Other safety features

- **Secrets stay out of prompts.** `Env.X` works only in tool declarations, and `{{Env.X}}` is never filled in.
- **Shell quoting.** Values inserted into `Bash` commands are shell-quoted.
- **Read-only SQL.** `PostgreSQL` refuses writes unless the tool is declared with `readOnly: false`. A [`SQLite`](../../stdlib/sqlite.md) tool opens its file read-only unless it's declared with `write: true`. Its reads run with SQLite's `query_only` setting on, and SQL with `{{placeholders}}` in it is refused, so values have to go in `params:`.
- **Gates and approvals.** `|? (cond)` stops a run, and `|! yield` waits for a human (see [Human-in-the-Loop](./human-in-the-loop.md)).
- **Audit trail.** `context.trace` is a SHA-256 hash chain of every stage, of what each stage's tool calls did (their targets, arguments and results), and of the [scope](./scopes.md) each scoped call ran in. `verifyTrace(trace)` checks the chain, which catches an edited entry unless every later hash was recomputed too.

## Custom checks

Policies can't be extended from TypeScript. To add your own check, register a tool provider and call it in a stage after the agent:

```ts
runtime.registerToolProvider("CompetitorCheck", async ({ positional: [text] }) => {
  if (/AcmeCorp|GlobalTech/.test(String(text))) throw new Error("Output mentions a competitor");
  return text; // pass the text through unchanged
});
```

```halo
tool  NoCompetitors : CompetitorCheck()
agent Marketer [anthropic/claude-haiku-4-5]

pipeline Tagline(product: String) -> Result:
  product |> Marketer.write_tagline() |> NoCompetitors.check()
```

`halo validate` warns that `CompetitorCheck` is an unknown provider. Pass `{ toolProviders: ["CompetitorCheck"] }` to `compile()` or `validate()` to tell it about the provider.
