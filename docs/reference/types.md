# Types & Schemas

Models answer in text. If an answer is entirely JSON, optionally inside a `` ```json `` fence, Halo parses it into an object, so gates and later stages can read fields like `context.data.review.score`. A `schema` declares the shape a pipeline must return.

## Schemas

```halo
schema Address { city: String, zip: String }

schema UserProfile {
  id: String,
  age: Integer,
  tags: Array<String>,
  isPremium: Boolean,
  address: Address,
}

agent Extractor [openai/gpt-4o-mini, temp: 0]
  system "Extract a user profile. Reply with JSON only."

pipeline ExtractProfile(text: String) -> UserProfile:
  text |> Extractor.extract()
```

Field types:

| Type | Accepts |
|---|---|
| `String` | a string |
| `Number` | a finite number |
| `Integer` | a whole number |
| `Boolean` | `true` / `false` |
| `Array`, `List`, `Array<T>` | a list (every item checked against `T`) |
| `Object`, `JSON` | an object |
| `Any`, `Result` | anything (not checked) |
| `Result<T>` | the pipeline's output, checked as `T`: `-> Result<Reply>` is checked the same as `-> Reply` |
| `Image` | an image (PNG, JPEG, GIF, WebP); see [Files](/guide/files) |
| `Document` | a document: PDF, Word, PowerPoint, Excel, email, CSV, Markdown, HTML, JSON or text |
| `Audio` | a recording: MP3, WAV, M4A, AAC, Ogg, FLAC, WebM |
| `Video` | a video: MP4, MOV, WebM, or a YouTube link |
| `Passage` | a piece of a document with where it came from, as retrieval steps return it: an object with `id` and `text`, and optionally `source`, `doc`, `span`, `heading`, `score`, `scores`, `tags`, `metadata` (see [Retrieval](/stdlib/retrieval)) |
| another schema's name | an object matching that schema |

A field is required unless its type ends in `?` (see below). Extra fields are allowed.

A type name that's a near miss of a built-in type or a declared schema (`Numbr`, `Profil`) is a validation error. Any other undeclared name (`Report`, `GitHub.Issue`) is a warning: it documents the value but isn't checked.

## Optional fields

A `?` after a type means the value may be missing or `null`. If it is there, it still has to match.

```halo
schema Finding { id: String, file: String?, line: Integer? }
```

`{ "id": "a" }` and `{ "id": "a", "file": null }` both pass; `{ "id": "a", "line": "ten" }` fails. The `?` ends the whole type, so in `"a" | "b"?` it makes the pair optional. It works anywhere a type does: `Array<String?>`, a pipeline parameter (`lang: String?`), or a return type (`-> Verdict?`).

A parameter written `T?` may be left out: `halo run`, `halo serve` and the validator don't ask for it, an MCP client sees it as not required, and inside the pipeline it reads as `null` (not as the text of its name).

## Sets of strings

A quoted string is a type that accepts exactly that string, and `|` joins types. A set of strings is an enum:

```halo
schema Severity = "low" | "medium" | "high"

schema Finding { id: String, severity: Severity, kind: "bug" | "risk" }
```

`schema Name = <type>` gives a name to any type. A wrong value says what was allowed, and names a near miss in case or spacing:

```
severity should be one of "low", "medium", "high", got "High" (did you mean "high"?)
```

A pipeline can return the name (`-> Severity`). A model's plain-text answer is read as the type, so `high`, `"high"` and `high` followed by a newline all give `"high"`. A validator error says when a string you write in a call (`Review(sev: "urgent")`) isn't one the parameter takes.

Put a space after each `|`: `"a" | "b"`. `"a"|"b"` reads as a mistyped pipe operator.

## Unions of schemas

```halo
schema Approved { kind: "approved", notes: String? }
schema Rejected { kind: "rejected", reason: String }
schema Verdict = Approved | Rejected
```

A value is one of the members. Every member needs a field of the same name that holds a different fixed string (here `kind`); the validator says so when it is missing. Halo reads that field to pick the member, so the error is about the right one:

```
missing field "reason"
output should be Approved or Rejected (kind: "approved" | "rejected"), got kind "maybe"
```

A union can also be written where a type goes (`-> Approved | Rejected`, `items: Array<Verdict>`), and can mix other types (`Integer | String`: a text answer of `42` is read as the integer). Reading a field of a union-typed parameter isn't checked by the validator, since only some members have it.

## Enforcement

When a pipeline is declared `-> SchemaName`, the runtime checks the output once the pipeline completes. A string output is parsed as JSON first.

A built-in return type is checked the same way. A model answers in text, so plain text is read as the declared type first: `-> Number` accepts `"42"`, `-> Boolean` accepts `"true"`, and `-> Array<String>` accepts a JSON list. `-> String` rejects an object or a list. If the output doesn't match, the run throws a `SchemaValidationError` (code `SCHEMA_VALIDATION`) with the problem, for example `missing field "isPremium"`. If it matches, the output is returned parsed.

`@retry` does not retry schema failures. To have the model fix an answer that misses the type, add `@correct(n)`: when the agent's stage is the last one, its answer is checked against the `->` type at the call, and a miss goes back to the model with the problem (see [Directives](./compiler-directives.md#correct)). For bad JSON that is not even parsed, add a `Require(JSON)` policy too.

Halted and paused runs aren't checked. Neither are `-> Result`, `-> Any`, or a return type that isn't declared.

`Result` is what a pipeline returns. Bare, it is anything. With a type, `Result<T>`, it is checked as `T`, so `-> Result<Reply>` and `-> Reply` mean the same. `Result<T>` takes exactly one type. It has no error type (`Result<Reply, String>` is an error), because a run that fails ends in an error, not a value: its status is `"failed"` and `error` says why.

## Parameters

Parameter types (`text: String`, `items: List`, `user: UserProfile`) are checked by the validator, not at runtime:

- Reading a field a schema doesn't have from a schema-typed parameter (`user.height`, `{{user.height}}`, `context.input.user.height`) is an error.
- Passing a value to another pipeline that can't be its parameter's type is an error, when the validator can tell the value's type: a literal (`Double(n: "three")`), or one of the caller's own parameters or their fields (`Double(n: user.name)`). A whole number can go to a `Number`, and a `Number` to an `Integer`, but a written `1.5` can't go to an `Integer`. `Object`, `JSON` and `Map` match any schema.

Values that come from models and tools aren't known until the pipeline runs, so they aren't checked here. The CLI requires that every parameter is given, except those written `T?`.

A parameter of type `Agent` takes the name of an agent: see [Agent parameters](/guide/architecture/multi-agent-swarms#one-pipeline-different-agents).

An `Image`, `Document`, `Audio` or `Video` parameter takes a file, which a model the value reaches is sent, as itself or as what the model can read: see [Files](/guide/files). Its fields (`photo.size`, `doc.pages`, `call.duration`) are known to the validator. There is no `Embedding` type.
