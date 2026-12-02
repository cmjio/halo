# Stages: a pipeline built like a multi-stage Dockerfile

| | |
|---|---|
| Status | Partly built: optional fields, enums, unions, `@correct` on a schema miss, `Agent` parameters, and `requires` on a pipeline (with the typed return). Not built: `--stage`, `@cache`, constraints, a `stage` keyword. See [As built](#as-built). |
| Date | 2 December 2026 |
| Builds on | `pipeline` calls, `@private`, `use`, policies (`AllowTools`, `AllowEffects`, `MaxSpend`), `schema`, `@cascade`, `@correct`, `halo plan`, `halo replay --live-changed` |

This lives outside `docs/` because everything under `docs/` is published to halolang.com.

## As built

The design below is the draft. These are the differences in what shipped (tests in `test/types-and-stages.test.ts`, a worked program in `examples/patterns/typed-stages.halo`, docs in `docs/reference/types.md` and the multi-agent guide):

- **No `stage` keyword.** A stage is a `pipeline` with `requires`: `pipeline Research(...) -> Findings requires Untrusted:`. This was the open question's cheaper answer, and it needs no new soft keyword. Nothing makes a pipeline private for you; add `@private` if it shouldn't be an entry point.
- **The typed boundary is a validator rule.** A called pipeline already returned only its output. What is new: a pipeline with `requires` that another pipeline calls must have a return type the runtime checks (a declared schema or built-in, not nothing, `Any`, a bare `Result`, or an undeclared name). An entry point nothing calls may say less.
- **`MaxSpend` in a `requires` is the run's total spend**, like `MaxSpend` on an agent. The draft said it would compare against the stage's own cost. It doesn't: the run's spend accounting (including calls in flight) is run-wide, and a per-pipeline budget needs its own design. `halo plan` counts a fence's `MaxSpend` in its spend cap.
- **A fence covers agent calls only.** A tool a pipeline calls itself isn't an agent's call, so policies don't apply to it. `@shadow` candidates aren't fenced either (their answer is never used).
- **`Agent` parameters are copies made by the linker, `validate`, and `HaloRuntime.load`** (`src/parser/specialize.ts`, idempotent). Copies are named `Review[who=Skeptic]`, are marked `@private`, and store results under the name the call was written with. Strings in a template that mention `who` as `{{who...}}` or `context.data.who...` are rewritten; other uses of the parameter name are not.
- **Unions need a space after `|`.** `"a"|"b"` lexes as a mistyped pipe operator (`|"`); the error says to add a space. A `?` ends the whole type: `"a" | "b"?` is an optional pair.
- **Unions of schemas require the tag** (the draft's open question): a validator error when members can't be told apart. At runtime, a union with no tag falls back to trying each member.
- **Hosted interfaces** carry a schema that stands for a type under the key `"="`, so enums and unions survive publishing.
- **Not built:** `halo run --stage`, `@cache`, constraints (`String(max: 200)`), provider-side structured outputs from the schema, and pausing inside a called pipeline.

## Summary

A multi-stage Dockerfile builds in steps. Each step starts from its own base, so it has only the tools it needs. The last image copies a few named files from the earlier steps and leaves the compilers behind. Halo has the same problem: the agent that reads untrusted text (a web page, an issue, an email) should not hold the tools that write to the world, and the agent that writes should only ever see a checked, typed result.

This proposal does two things, and they depend on each other:

1. **Stages.** A `stage` is a reusable group of `|>` steps with a declared fence (the policies it runs under), typed inputs, a typed output, and agents that the caller fills in. Only the typed output crosses the boundary, like `COPY --from`.
2. **Richer schemas.** `enum`, optional fields and unions. They are the contract at that boundary. A stage's output is the one thing the next stage trusts, so it has to be able to say what it means.

| Dockerfile | Halo |
|---|---|
| `FROM node AS build` | `stage Research(...) -> Findings requires Untrusted:` |
| `ARG` | the stage's parameters, including `Agent` parameters |
| `COPY --from=build /out .` | the stage's return value, checked against a declared schema. Nothing else leaves |
| base image, `USER`, dropped capabilities | `requires`: policies added to every agent call inside the stage |
| `docker build --target test` | `halo run file.halo --stage Review` |
| layer cache | `@cache` on a stage that only reads |

## What exists today

- A pipeline can call a pipeline. The callee gets a fresh `context` with only its parameters, and its cost, tokens, calls and violations are added to the caller's `meta` (`pipelineCall` in `src/runtime/runtime.ts`). Nesting stops at 16 levels, and at a cap on total calls.
- `@private` hides a pipeline from `serve`, `run`, MCP and other files, while `halo test` can still run it.
- Stacked policies narrow. Every `AllowTools` and `AllowEffects` must allow a call (`src/runtime/policies.ts`).
- A schema is a list of `{ name, type: string }` fields. `src/runtime/schema.ts` re-parses the type string on every check. A missing field is an error, and an unknown type name isn't checked.
- `src/serve/mcp-server.ts` already treats a trailing `?` on a parameter type as "optional". The grammar's `typeRef` (`grammars/Halo.g4`) has no `?`, and `schema.ts` doesn't check one.
- `@cascade` already moves to the next model when an answer misses the pipeline's schema. `@correct(n)` only reacts to policy rejections.
- `halo replay --live-changed` already fingerprints each stage, so it can tell which ones a change touched.

### Gaps

- **A stage group hard-codes its agents.** `WriteTests` calls `QA`. To run the same review steps with `SecurityAuditor`, `BackendReviewer` and `FrontendReviewer`, you copy the pipeline three times. This is the copy-paste the proposal targets.
- **No fence per call site.** An agent's tools come from its own `equips`. The same `Coder` can't be read-only in one step and read-write in another without declaring two agents.
- **The hand-off is untyped by default.** `-> Result` is allowed, and a pipeline's whole output flows on. Nothing says "this is the only thing that leaves".
- **Schemas can't say what models get wrong.** A field that must be `"low"`, `"medium"` or `"high"` is a `String`. An absent `age` is the same error as a wrong one. A verdict that is either an approval or a rejection needs two schemas and a guess.
- **No way to run or cache one stage.** `halo run` starts at an entry point.

## Goals

- Reuse a group of steps with different agents, with no runtime lookup of "which agent". `halo plan` and `halo compare` must still see every tool an agent can reach.
- Let a call site narrow what an agent may do, using the policies that already exist.
- Make the typed hand-off between stages the one thing that crosses.
- Cover the shapes models return: a closed set of strings, a field that may be absent, one of several shapes.
- Keep every existing program running unchanged.

## Non-goals

- Functions, variables or classes. A stage is a pipeline with a fence, not a callable with a body.
- Agents chosen at run time. An `Agent` parameter is filled by a name written in the source, so the linker can resolve it. Without that, `halo plan` can't say what a run might do.
- Provider-side enforcement of schemas. Mapping a schema to JSON Schema is in scope (see 7). Using it for native structured outputs is a follow-up.
- Pausing inside a stage (see Open questions).

## Design

### 1. The `stage` declaration

```halo
stage Review(findings: Findings, who: Agent) -> Verdict requires Untrusted:
  findings
    |> who.review("Approve or reject each finding.") as v
```

A stage is a pipeline with four differences:

- It is never an entry point. It behaves as `@private` does: not served, not run with `halo run` (without `--stage`), not importable with `use` unless exported like any other declaration.
- Its return type is required, and must be a declared schema or a built-in other than `Any` or bare `Result`. The validator says so.
- It can have `requires`, like an agent can.
- Parameters can be typed `Agent`.

`stage` joins the soft keywords (`use` and `with` are the precedent), so a name like `stage` as a call argument or `as` binding still works.

### 2. What crosses the boundary

A called pipeline already starts with a fresh context. A stage adds a rule about its exit: the caller receives the return value and nothing else, and the value has been checked against its declared type before it leaves. Cost, tokens, calls and violations still roll up into the caller's `meta`, because they describe what happened, not what the next stage may read.

The effect is the same as copying only the build output into the final image. The `Publish` stage in section 6 never sees the web page the `Research` stage read. It sees a `Findings` value that passed its schema.

This narrows the injection channel and doesn't close it. A free `String` field can still carry instructions. The field that decides what a write does (a severity, a repo, a label) should be an enum or a bounded value, and section 7 gives you the types for that.

### 3. The fence: `requires`

A stage's `requires` policies are added to the policies of every agent call made inside it, directly or through a pipeline it calls. They add to what the agent already requires and can only narrow, because stacked `AllowTools`, `AllowEffects` and `DenyTools` already work that way.

```halo
policy Untrusted : AllowEffects(read) & MaxSpend(0.10)
policy Publisher : AllowTools("Tracker.create_issue") & MaxSpend(0.02)
```

The same `Analyst` can search the web under `Untrusted` and has no way to file an issue there, even though a different stage lets another agent do it.

`MaxSpend` inside a stage's `requires` compares against that stage's own cost. A called pipeline already runs in its own `meta`, which is added to the caller afterwards, so the number is there. The run-wide accounting for parallel calls still applies on top.

### 4. Agent parameters

```halo
stage Review(findings: Findings, who: Agent) -> Verdict requires Untrusted:
  findings |> who.review("Approve or reject each finding.")

pipeline Weekly(topic: String) -> Receipt:
  topic
    |> Research(topic, who: Analyst) as found
    |* { Review(found, who: Skeptic) as a, Review(found, who: Lawyer) as b }
```

The argument must be a declared agent's name, or an `Agent` parameter of the stage that calls it. The linker makes one copy of the stage per distinct agent, so:

- `halo plan`, `halo compare` and the tool fence see ordinary stages with ordinary agents. Nothing is looked up at run time.
- Mocks use the names people see: `Skeptic.review`, not `Review.who.review`. The existing `names` table covers the trace and error labels, shown as `Review[who=Skeptic]`.
- Each fan-out call needs an `as` binding. Two `Review` calls otherwise both write `context.data.Review`.

An agent used this way still brings its own model, `equips`, `requires` and `system`. The caller chooses the agent. The stage chooses the fence and the task.

### 5. Running one stage: `--stage`

`halo run file.halo --stage Review --arg findings=@findings.json` runs one stage by itself, the way `docker build --target` stops at one step. `halo test` already runs `@private` pipelines, and stages follow the same rule. `--stage` is for a real run with real models and a recording.

### 6. Example: three stages, five agents

```halo
schema Severity = "low" | "medium" | "high" | "critical"

schema Finding {
  id: String
  severity: Severity
  file: String?
  summary: String
}
schema Findings { items: Array<Finding> }

schema Verdict = Approved | Rejected
schema Approved { kind: "approved", notes: String? }
schema Rejected { kind: "rejected", reason: String }

schema Receipt { issues: Array<String> }

policy Untrusted : AllowEffects(read) & MaxSpend(0.10)
policy Publisher : AllowTools("Tracker.create_issue") & MaxSpend(0.02)

tool Web     : WebSearch()
tool Tracker : REST("api.example.com")

agent Analyst [anthropic/claude-sonnet-4-5] equips Web
agent Skeptic [openai/gpt-4o-mini]
agent Lawyer  [anthropic/claude-haiku-4-5]
agent Clerk   [anthropic/claude-haiku-4-5] equips Tracker

stage Research(topic: String, who: Agent) -> Findings requires Untrusted:
  topic |> who.investigate("List findings about {{topic}}.", tools: [Web])

stage Review(findings: Findings, who: Agent) -> Verdict requires Untrusted:
  findings |> who.review("Approve or reject these findings.")

stage Publish(findings: Findings) -> Receipt requires Publisher:
  findings |> Clerk.file("File one issue per finding.", tools: [Tracker])

pipeline Weekly(topic: String) -> Receipt:
  topic
    |> Research(topic, who: Analyst) as found
    |* { Review(found, who: Skeptic) as a, Review(found, who: Lawyer) as b } as verdicts
    |! yield(msg: "File these?", [context.data.found, context.data.verdicts]) as ok
    |? (context.data.ok.approved == true)
    |> Publish(context.data.found)
```

- `Research` reads the web and can write nothing. `Publish` writes and has never seen a web page.
- The two reviewers are the same stage with different agents, in parallel.
- The approval sits **between** stages, in the top-level pipeline. A stage is a called pipeline, and an approval inside a called pipeline can't pause today (`agents-with-tools.md`: "Only a top-level agent stage can pause"). Putting the human step between stages avoids the limit, and it is the right place anyway.

### 7. Richer schemas

#### Enums and literals

```halo
schema Severity = "low" | "medium" | "high" | "critical"

schema Finding {
  severity: Severity
  kind: "bug" | "risk"          // inline, no name needed
}
```

A quoted string is a type that accepts exactly that string. `|` joins types. A schema that is only a union of literals is an enum. This reuses the `schema` keyword, so there is no new declaration word, and a program that declares `schema Severity { ... }` keeps working.

```
severity should be one of "low", "medium", "high", "critical", got "urgent"
```

#### Optional fields

`T?` means the field may be missing or `null`. If it is present it must match `T`.

```halo
schema Finding { file: String?, line: Integer? }
```

Today a missing field is always an error. A schema without any `?` behaves exactly as it does now. `?` on a parameter type already means "optional" in the MCP input schema, so the two surfaces agree.

#### Unions of schemas

```halo
schema Verdict = Approved | Rejected
schema Approved { kind: "approved", notes: String? }
schema Rejected { kind: "rejected", reason: String }
```

Every member must have a field of the same name whose type is a distinct literal, which is the tag. The check reads the tag, picks the member and validates against it, so the error names the right member instead of saying "no member matched".

```
output should be Approved or Rejected (kind: "approved" | "rejected"), got kind "maybe"
```

The validator can use the tag too: a branch over `context.data.v.kind` that misses a member and has no `else` gets a warning.

#### Constraints (later)

`String(max: 200)`, `Number(0..1)`, `Array<T>(max: 20)`. These matter most on the fields that feed a write. They are phase 3 and cost nothing to leave out of the first release.

#### Models getting it wrong

`@cascade` already moves up a model when an answer misses the schema. `@correct(n)` should do the same job it does for policies: when the output fails its schema, tell the agent the exact message above and ask again. Enums are the commonest thing a model gets slightly wrong (`"High"`, `"urgent"`), and the message names the fix.

#### Everything that reads a type

A field's `type` is a string that several places re-parse, so the string stays and a parsed form is added next to it:

| Where | Change |
|---|---|
| `grammars/Halo.g4`, `src/parser/generated` | `typeRef` takes `T?`, `A \| B`, and string literals. `schemaDecl` takes `= typeRef`. Regenerate with `generate-grammar.sh` |
| `src/parser/types.ts` | `SchemaDeclaration` gets an optional parsed `TypeExpr` and a union form. `SchemaField.type` stays a string |
| `src/runtime/schema.ts` | `parseType` splits only on `<`. It needs a real type parser, then `check` handles literal, optional and union |
| `src/parser/validate.ts` | `checkTypeName` splits on `[<>,\s]+` and would warn on `\|` and quoted values. Union tags and exhaustiveness checks go here |
| `src/serve/mcp-server.ts` | `haloTypeToJsonSchema`: a literal union becomes `enum`, a schema union becomes `anyOf` |
| `src/registry/hosted.ts`, `src/linker/hosted.ts` | The built-in type sets used to serialize a hosted interface |
| `src/lsp/*` | Completions and hover for the new forms |

### 8. Caching a stage

```halo
@cache
stage Research(topic: String, who: Agent) -> Findings requires Untrusted:
  ...
```

The key is a hash of the stage's source, its arguments, and each agent's model, `system` and parameters. `halo replay --live-changed` already keeps per-call fingerprints, so the inputs to this hash exist.

A cached stage returns its recorded output without calling a model or a tool, and the trace says so. It is opt-in, and allowed only on a stage whose plan has no `write` or `external` effects. `halo plan` already classifies each call, so the validator can refuse `@cache` on `Publish`. A stage that reads the clock or the web must say how long a result lives (`@cache(1h)`).

## Compatibility and migration

- `stage` and `Agent` are soft keywords and built-in type names. A program that declares `schema Agent { ... }` keeps its own, as media types already allow.
- A schema with no `?`, no `|` and no literal behaves as before.
- Pipelines that call pipelines don't change. `stage` is for new code, and `halo migrate` has nothing to rewrite.
- A hosted package's published interface gains the new type forms, so a consumer on an older Halo should get a clear "needs a newer Halo" instead of an unknown-type warning.

## Rollout

0. **Richer schemas.** `?`, literals, enums, unions, the JSON Schema mapping, and `@correct` on a schema miss. This is useful alone, and every later step relies on it.
1. **`stage`.** The declaration, the typed boundary, `requires` as a fence, `--stage`.
2. **`Agent` parameters.** Linker copies, mock and trace names, `halo plan` through stages.
3. **`@cache`**, then constraints.

## Open questions

- **A keyword, or `@private pipeline`?** Steps 1 and 3 could be `@private pipeline ... requires` with no new word. A keyword reads better and lets the validator insist on the return type. It also adds one more soft keyword.
- **Pausing inside a stage.** Needs a nested context that can be saved and resumed. Until then, approvals go between stages.
- **Fence precedence.** `requires` only narrows. Is there ever a reason for a stage to *grant* a tool an agent doesn't equip? Probably not: zero trust means the agent declares what it can ever use.
- **Other parameter kinds.** `tool` and `store` slots would let one stage run against a staging and a production `Tracker`. Same linker mechanism, so the second kind is cheap once `Agent` works.
- **Union without a tag.** Should a union of schemas with no shared literal field be allowed, matched by shape? It is easier to write and harder to explain when two members both fit.
- **Cache and secrets.** Does a stage's cache key include `Env.*`, since a changed key can change a read tool's answer? Leaning: no, and `@cache(ttl)` is how you say a result may be stale.
