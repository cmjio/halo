# A2A (Agent2Agent)

[A2A](https://a2a-protocol.org/latest/specification/) is an open protocol for agents built on different frameworks to talk to each other. Halo speaks **A2A 1.0 over JSON-RPC** in both directions: a Halo instance can be an A2A agent that Google ADK, LangGraph or any other A2A client calls, and a pipeline can call another A2A agent.

| You want | Use |
|---|---|
| Another **Halo** instance's pipelines, with types, effects and cost in `halo plan` | [Halo to Halo](./halo-to-halo.md): it keeps what A2A treats as opaque |
| An agent built on **something else**, or something else's agent calling Halo | A2A, on this page |
| A tool server (files, search, an API) | [MCP](./mcp.md) |

A2A is for agents that are peers: you hand one a task, it works on it (maybe for a while, maybe asking you something), and it hands back artifacts. It is not a way to call a function.

## Serving: Halo as an A2A agent

Turn it on in `halo.json`:

```json
{
  "token": "Env.HALO_SERVE_TOKEN",
  "publicUrl": "https://finance.agents.corp.example",
  "a2a": {
    "enabled": true,
    "name": "Finance Desk",
    "description": "Close and reconciliation, for other departments' agents",
    "entry": "Ask"
  }
}
```

`halo serve` then prints `A2A  <url>/a2a  (agent card <url>/.well-known/agent-card.json)`. Without `"enabled": true` there is no agent card and `/a2a` answers 404.

| Setting | Meaning |
|---|---|
| `enabled` | Turn A2A on. Default off |
| `name`, `description`, `provider`, `documentationUrl` | What the card says. The name defaults to `discovery.instance.name`, else `halo` |
| `entry` | The pipeline that receives a message that doesn't name a skill (see below) |
| `publicSkills` | List pipelines in the card anyone can fetch. Default `false` |
| `answerGates` | Let an A2A caller answer a human approval. Default `false` (see below) |
| `streaming` | Answer `SendStreamingMessage` and `SubscribeToTask`. Default `true` |
| `blockMs` | The longest a blocking `SendMessage` waits before answering with the task as it stands. Default 120000, at most 200000 |
| `lenient` | Treat a request with no `A2A-Version` header as 1.0 instead of refusing it (the specification says no header means a 0.3 client, which Halo doesn't speak) |

Callers use the same tokens as the rest of the API: the operator's, a user's, or a [peer's](./halo-to-halo.md#peers). What a caller may see and call is what it already may: peers get only what `discovery.expose` lists. `answerGates`, `entry` and the rest apply to everyone.

### The agent card

`GET /.well-known/agent-card.json` needs no token. It says who this is, that it speaks `JSONRPC` 1.0 at `/a2a`, that it takes bearer tokens, and that it can stream and give an extended card. By default its `skills` list is empty and it names no pipeline, tool, cost or effect.

`GetExtendedAgentCard` (with a token) returns the card with the skills **that caller** may call. A pipeline is a skill: its id and name are the pipeline's name, its description is the `//` comment above it plus one sentence on what it can do (its effects, its worst-case cost, and whether it can stop for a person here), and its `examples` show the parameters as JSON.

### Sending a message

A message needs a `messageId`, a role, and parts. Which pipeline runs, and with what:

- **The skill** is `metadata.skill` (on the request or on the message), else `a2a.entry`, else the only skill the caller may call. Otherwise the call is refused and lists the skill ids it may use. A skill that doesn't exist and one a peer may not call give the same error.
- **The arguments** are a `data` part that is an object (its keys are the pipeline's parameters), else the message's text, which fills the first parameter. A parameter that isn't a string reads the text as JSON.
- **Files** come as `raw` parts (base64) and fill `Image` and `Document` parameters in order. `url` parts are refused: Halo doesn't fetch what a caller points it at.

```json
{ "jsonrpc": "2.0", "id": 1, "method": "SendMessage",
  "params": { "message": { "messageId": "m-1", "role": "ROLE_USER",
                           "parts": [{ "text": "When does the November close finish?" }] } } }
```

The call blocks until the task finishes or needs something, and answers with a `Task`. `configuration.returnImmediately: true` answers at once; poll with `GetTask`. Sending the same `messageId` again returns the same task, so a retry never runs a pipeline twice. (That is per caller: another caller's `messageId` is its own.)

### Tasks

A task is a run. Its id is the run id, so it shows in Studio and `/api/runs` like any other run, owned by whoever called.

| The run | The task |
|---|---|
| Running | `TASK_STATE_WORKING` |
| Completed | `TASK_STATE_COMPLETED`, with one artifact `output` |
| A gate closed (`\|? (...)` didn't hold) | `TASK_STATE_REJECTED`, with the condition |
| Failed | `TASK_STATE_FAILED`, with the error |
| Stopped or cancelled | `TASK_STATE_CANCELED` |
| Paused at `\|! yield` or an approval | `TASK_STATE_INPUT_REQUIRED` |
| Paused at `~> listen(T)` | `TASK_STATE_INPUT_REQUIRED`, asking for what `T` expects |
| Paused for an account to be connected | `TASK_STATE_AUTH_REQUIRED` |

The artifact is the pipeline's output: a string is one text part, an object or list is one `data` part (`application/json`), and a file is a `raw` part with its bytes. Every task carries `metadata.halo` with the run id, the pipeline, and the cost.

`ListTasks` pages through the caller's own tasks (most recently updated first, `pageSize` 1 to 100, artifacts left out unless asked for). `GetTask` takes `historyLength`. `CancelTask` stops a running task, and answers a paused one with a rejection.

### Human approvals are not the caller's to give

A pipeline that stops at `|! yield` or a tool approval is waiting for a person **at this instance**. An agent that calls over A2A is not that person. So the task is `INPUT_REQUIRED` with a message that says whose answer it needs, and:

- a follow-up message to it does not answer it. The reply says it still waits for a person here;
- the approval link is never put in anything an A2A response carries to a peer. An operator or user caller may find it in `metadata.halo.approveUrl`;
- `a2a.answerGates: true` lets an operator's or a user's follow-up answer it, for a deployment where the calling agent *is* the approver's tool. A peer never can, whatever this says.

A pause at `~> listen(T)` is different: it waits for an event, not a person's judgement, and a follow-up message answers it (its `data` object, else its text, is the payload).

### Streaming

`SendStreamingMessage` and `SubscribeToTask` answer with Server-Sent Events. The first event is the `Task`; then a `statusUpdate` as the run moves through its stages, an `artifactUpdate` (the output, `lastChunk: true`) just before `COMPLETED`, and a final `statusUpdate`. A comment line goes out every 15 seconds so proxies keep it open. The stream ends after a terminal state, and after `INPUT_REQUIRED` or `AUTH_REQUIRED` for `SendStreamingMessage`; `SubscribeToTask` on a paused task stays open until it is answered. A client that disconnects does not cancel the run: a task lives independently of any stream.

### Versions and errors

The `A2A-Version` header (or an `A2A-Version` query parameter) must be `1.0`. Anything else, or none, answers `VersionNotSupportedError` (-32009), unless `lenient`. A task that isn't yours reads exactly like one that doesn't exist (`TaskNotFoundError`, -32001). Push notifications aren't supported (-32003); a task in a terminal state takes no more messages (`UnsupportedOperationError`, -32004). Errors carry a `google.rpc.ErrorInfo` in `error.data`, as the specification asks.

## Calling: a pipeline that uses an A2A agent

```halo
tool Benefits : A2A(url: "https://hr-agents.corp.example", skill: "benefits-faq",
                    effects: "read", maxCost: 0.25, apiKey: Env.HR_AGENT_TOKEN)

pipeline Ask(question: String) -> Result:
  question |> Benefits.ask() as answer
```

A2A treats the other agent as a black box, so **you** say what a call to it may do. `effects:` is required (`read`, `write`, `external`, `wallet`) and there is no default: a remote can't be trusted to describe itself. `halo plan` shows the call with that effect, as needing approval (the agent may ask for input), and with `maxCost:` as its worst case. A2A reports no cost, so Halo can't enforce `maxCost:`; it is what the plan counts, and the fence (`halo compare`, `halo evolve`) treats a change to `effects`, `url`, `skill` or `maxCost` as a change to what the pipeline can do.

| Setting | Meaning |
|---|---|
| `url:` | The agent's address (https, or this machine). Its card is at `/.well-known/agent-card.json` |
| `effects:` | What a call may do. Required |
| `skill:` | The skill to ask for. Checked against the card |
| `maxCost:` | What the plan counts as the call's worst case. Without it, the plan's worst case is unknown |
| `apiKey:` | A bearer token, usually `Env.NAME` |
| `pin:` | `true` (default): the card is pinned in `halo.lock` |
| `timeout_ms:`, `max_ms:` | Per request (60000) and the whole call (600000) |
| `hold_ms:` | How long to wait while the agent asks for input, before pausing this run (120000) |
| `poll_ms:` | How often to ask for the task (1000, backing off to 5000) |
| `idempotent:` | The remote dedupes on `messageId`, so Halo may retry after sending. Default `false` |
| `insecure:` | Allow plain `http` to a host that isn't this machine |

The methods are `ask` and `send`. A string (or the flowing value) is the message's text; an object is a `data` part; `message:`, `data:`, `skill:` and `context:` set them by name; files go as `raw` parts.

### Pin the card

```
$ halo a2a lock
✓ HR Benefits Agent v1.4.0 at https://hr-agents.corp.example (A2A 1.0): 2 skills pinned
    benefits-faq  Benefits FAQ
    leave-balance  Leave balance
```

`halo a2a lock` fetches each card and pins what your token rests on: where the agent is reached (every interface's binding, version, address and tenant) and how it authenticates (its security schemes). The card is read **before every call** (with its ETag, so a repeat costs a 304), and a call whose card no longer matches is refused before anything is sent, with `A2A_DRIFT`. A card can't send your token somewhere new: the interface it names must be https (or this machine) and on the same origin as the card itself.

A new description, name, capability or skill doesn't refuse calls. `halo a2a diff` shows all of it, and `--ci` fails when calls would be refused or a skill has been removed.

```
halo a2a show <url>       a live card: interfaces, capabilities, security, skills, and what Halo speaks
halo a2a lock             pin the cards (--check: exit 1 when a pin is missing or stale)
halo a2a diff             compare pins with the live cards (--ci, --json)
```

### What a call does

1. Checks the pin and sends nothing if the card changed.
2. Sends `SendMessage` with `A2A-Version: 1.0`, the bearer token, and the call's idempotency key as the `messageId`, with `returnImmediately: true`.
3. Polls `GetTask` until the task is finished or needs something.
4. Maps the task: `COMPLETED` gives the artifacts (one text part is a string, one data part is its value, files are media, and a `url` part is plain data that is never fetched). `FAILED`, `REJECTED`, `CANCELED` and `AUTH_REQUIRED` fail the call with `A2A_FAILED`, `A2A_REJECTED`, `A2A_CANCELED` and `A2A_AUTH_REQUIRED`, with the agent's message clipped to 500 characters.

**The agent's text is untrusted**, like a web page: it is a tool result, not an instruction, and its question to you is shown in quotes as the remote agent's.

When the task is `INPUT_REQUIRED` the call waits `hold_ms`, then pauses this run with the agent's question. The answer you give is **the text to send back** (it goes as a follow-up message to the same task and context). A rejection (`reject`, `cancel`, `deny`, `decline`, `false`) cancels the remote task and fails with `A2A_DECLINED`. A stage that can't pause (inside a fan-out, `each` or a called pipeline) keeps waiting until `max_ms`.

Halo never retries a call after the message was sent, unless you set `idempotent: true` (a remote may dedupe on `messageId`, but the specification only says it may).

### Errors

| Code | Meaning |
|---|---|
| `A2A_DRIFT` | The card's interfaces or security changed since the pin. Nothing was sent |
| `A2A_VERSION` | The agent doesn't speak A2A 1.x over JSON-RPC |
| `A2A_ORIGIN` | The card named an interface on another origin, or one that isn't https |
| `A2A_AUTH` | No token, or the agent refused it (the token is never in the message) |
| `A2A_FAILED`, `A2A_REJECTED`, `A2A_CANCELED` | The task ended that way |
| `A2A_AUTH_REQUIRED` | The agent needs authorization this call can't give; credentials go out of band |
| `A2A_DECLINED` | You rejected the agent's question |
| `A2A_TIMEOUT` | `max_ms` passed. The message has the task id |
| `A2A_<REASON>` | A JSON-RPC error from the agent, named as the specification names it (`A2A_TASK_NOT_FOUND`, ...) |

## What isn't built

- Push notifications, gRPC and the HTTP+JSON binding, and A2A 0.3 (Halo speaks 1.0 over JSON-RPC).
- Streaming in the client: Halo polls.
- Signed agent cards (`signatures`): they are neither made nor checked.
- Extensions: none are declared or sent.
- Several replicas of one instance share no task state yet, so a task is looked up on the server that ran it. See [Serving pipelines](../production/serving.md#state-without-a-disk).
