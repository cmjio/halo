# Retrieval

Retrieval is a few pipeline steps over one value, the **passage**: a piece of a document with where it came from. Cut documents into passages, index them, search two ways, fuse the lists, re-rank, and hand what's left to an agent. Each step is an ordinary call, so you can mock it in `halo test`, see it in `halo plan`, and swap it without touching the others.

```halo
store Handbook : Index(chunk: "headings", size: 800, overlap: 80)
tool Ranker : Rerank("cohere/rerank-v3.5")

pipeline Retrieve(question: String) -> Array<Passage>:
  question
    |* { Handbook.search(query: question, mode: "dense", limit: 20), Handbook.search(query: question, mode: "lexical", limit: 20) } as lists
    |> System.Fuse(method: "rrf")
    |> Ranker.rerank(query: question, keep: 5)
    |> System.Pack(budget: 1500)
```

A complete example, with ingestion, query rewriting and an answering agent, is [`examples/patterns/hybrid-retrieval.halo`](https://github.com/cmjio/halo/blob/main/examples/patterns/hybrid-retrieval.halo). The design, and what isn't built yet, is in [`proposals/halo-retrieval.md`](https://github.com/cmjio/halo/blob/main/proposals/halo-retrieval.md).

## Passage

`Passage` is a built-in type, so a pipeline can say `-> Array<Passage>`.

| Field | Meaning |
|---|---|
| `id` | Stable for the same document, span and index version. |
| `text` | The passage text. |
| `source` | Where it came from: a path or URL. |
| `doc` | The document's key, which `ingest` and `forget` use. |
| `span` | `{ start, end }`: where it sits in the document, in characters (JavaScript string indices). `text` is exactly `document.slice(start, end)`. |
| `heading` | The heading path (`["Billing", "Refunds"]`), when the chunker knows it. |
| `score` | The score from the latest step that ranked it. |
| `scores` | Every step's score by name: `{ dense, lexical, rrf, rerank }`. A gate can read the re-ranker's score after later steps have changed `score`. |
| `tags`, `metadata` | Copied from the document at ingest. |

Anything with a `text` (or a string `content`, as a `VectorStore` hit has) is accepted where passages are expected. Its `id` is kept if it is a string, and otherwise derived from its source, position and text. That is how results from an outside engine (MCP, REST, SQL) join the same steps.

## Chunking: `Documents.chunk`

`chunk` splits text into passages and stores nothing. It takes `text:`, or what `extract` returns:

```halo
tool Docs : Documents(root: "./handbook")

pipeline Preview(path: String) -> Array<Passage>:
  path
    |> Docs.extract() as doc
    |> Docs.chunk(context.data.doc, by: "headings", size: 800, overlap: 80)
```

| `by:` | Splits on |
|---|---|
| `"tokens"` (default) | Windows of whole words. |
| `"sentences"` | Sentence ends (`.`, `!`, `?`, with common abbreviations like `Dr.` and `e.g.` skipped), blank lines and list items, packed up to `size:`. |
| `"headings"` | Markdown headings (`#` to `######`, not inside code fences). A section over `size:` is split by sentences, and the passages of one section share its `heading`. A heading with nothing under it is not a passage of its own. |
| `"lines"` | Non-empty lines, packed up to `size:`. |

`size:` (default 256) and `overlap:` (default 0) count estimated tokens, four characters each, unless you give `unit: "chars"`. An estimate, not a tokenizer's count. Overlap carries whole trailing words, sentences or lines into the next passage, never more than you asked for, so it is 0 when a sentence is bigger than the overlap. A sentence or line longer than `size:` is cut at word boundaries. A passage never ends in the middle of a surrogate pair (an emoji).

For a different split (clauses of a contract, say), any stage that returns objects with `text` works, and `Index.ingest(passages: ...)` stores them as given.

PDF pages and CSV/JSON rows aren't chunk strategies yet: `extract` doesn't keep page boundaries.

## `Index`

A store for documents, kept in a local SQLite file (`.halo/index.sqlite`, or `indexPath` in `RuntimeConfig`). `VectorStore` stays for short entries and memory.

```halo
store Handbook : Index(embeddings: "openai/text-embedding-3-small", chunk: "headings", size: 800, overlap: 80)
```

The declaration is the **recipe**:

| Setting | Meaning |
|---|---|
| `chunk:` (or `by:`), `size:`, `overlap:`, `unit:` | The chunker, as above. Defaults: `"tokens"`, 256, 0, `"tokens"`. |
| `embeddings:` | `"provider/model"` as for [`VectorStore`](./embeddings.md). Leave it out for the built-in hashed vectors: local, free, and word-based rather than meaning-based. |
| `dimensions:`, `apiKey:`, `embeddingsUrl:` | As for `VectorStore`. |
| `lexical:` | Keep the BM25 index (default `true`). With `false`, only `mode: "dense"` works. |
| `namespace:` | Keeps indexes in one file apart. Defaults to the store's name. |

| Method | Arguments | Returns |
|---|---|---|
| `ingest` | `doc:` (the key), and `text:` or `passages:` (or the input: a string, or `extract`'s result, whose `source` is then the default `doc`); `source:`, `tags:`; other named arguments are stored as metadata | `{ doc, status: "added" \| "changed" \| "unchanged", passages, embedded, version }` |
| `search` | `query:`, `mode:` (`"hybrid"` by default, `"dense"`, `"lexical"`), `limit` (10), `tags:`, `exclude_tags:`, `min_score`, `k` (60), `candidates` | `Array<Passage>`, best first |
| `expand` | the passages, and `to:` (`"section"` or `"doc"`) or `neighbors:` (a number) | `Array<Passage>` |
| `forget` | `doc:` or `tags:` | `{ removed, passages }` |
| `docs` | none | `[{ doc, hash, source, tags, passages }]` |
| `count` | none | the number of passages |
| `versions`, `prune` | none | the recipe versions in the file; delete all but the current one |

### Ingestion is incremental

Each document is stored with a hash of what was given (text or passages, source, tags, metadata). `ingest` with the same content does nothing and embeds nothing. A changed document's passages are replaced in one transaction, after the new ones are embedded, so a failed embedding changes nothing. Run an `Ingest` pipeline on every push: unchanged files are skipped. `forget` removes a document from every version of the index.

There is no `sync` over a folder or `path:` yet. Read each file with `Documents.extract` and pipe it in, as in the example (`|* each` over a list of files works too).

### Search

- **`"lexical"`** is BM25 (k1 = 1.2, b = 0.75). Tokens are lowercase letters and digits, so `ERR-4012` matches `err` and `4012`, with plurals folded (`refunds` matches `refund`). A passage's heading path is searched along with its text. Exact words and codes match exactly. Nothing is embedded, so it needs no key.
- **`"dense"`** is cosine similarity over the passage vectors. A passage with no similarity (cosine 0 or below) isn't a candidate.
- **`"hybrid"`** runs both, taking `candidates` from each (default the larger of 50 and five times `limit`), and fuses them by reciprocal rank fusion: a passage scores Σ 1/(k + rank) over the lists it is in. Only ranks matter, so a cosine score and a BM25 score need no common scale. `scores` holds `dense`, `lexical` and `rrf`.

The tag filters apply inside both retrievers, before the cut. `min_score` applies to the final `score`: the cosine, the BM25 score, or the RRF score, which is small (at most about 2/(k+1)), so for a hybrid search use a re-ranker's score as a gate instead.

Ties break by the order passages were stored, so the same data always answers the same way.

The BM25 index and the vector matrix are built in memory from the stored passages on the first search after a change, and a write by another process is noticed. At 100,000 passages that is a second or two, and memory use is passages × dimensions × 4 bytes plus the text.

### Recipes are versions

The index is stored under a version: a hash of the recipe (chunker settings, embedding model and `dimensions:`, `lexical:`). Change `size:` and the next `ingest` builds a new version beside the old one; a search uses the version the declaration names, so until you re-ingest it finds nothing. Old versions stay (a branch with another chunk size doesn't disturb main's); `versions` lists them and `prune` deletes all but the current one. This replaces `VECTOR_MODEL_MISMATCH` for `Index`: vectors of two models are never compared.

### Small-to-big: `expand`

Search small passages, then give the agent more around them:

```halo
    |> Handbook.search(query: question, limit: 5)
    |> Handbook.expand(to: "section")
```

`neighbors: 1` adds the passages either side, `to: "section"` the whole section (every passage sharing the hit's heading path, so it needs the `"headings"` chunker), and `to: "doc"` the whole document. Hits whose windows overlap merge into one passage, whose text is the document's own text over the union of their spans and whose score is the best of them. A passage that isn't in this index passes through unchanged.

## Re-ranking

```halo
tool Ranker : Rerank("cohere/rerank-v3.5")                         // COHERE_API_KEY
tool Ranker : Rerank("voyage/rerank-2")                             // VOYAGE_API_KEY
tool Ranker : Rerank("jina/jina-reranker-v2-base-multilingual")    // JINA_API_KEY
tool Ranker : Rerank("bge-reranker", url: "http://localhost:8080")  // any server with a /rerank endpoint
```

`Ranker.rerank(query:, keep:)` sends the query and each passage's text, and returns the best `keep` passages with the service's score in `scores.rerank` (and `score`). The passages can be the flowing value or `passages:`. At most 1,000 passages go in one call. `url:` is the base (`{url}/rerank` is called); `apiKey:` is for a server that wants one. These services share one request shape (`model`, `query`, `documents`, `top_n`, or `top_k` for Voyage) and answer with a list of `{ index, relevance_score }`; a reply that isn't that is an error, not a silent reorder.

The text goes to the service, so `halo plan` marks `rerank` as `external` and names the host. The cost isn't counted in the run's cost.

**A model or a pipeline as the re-ranker.** For anything else (an LLM judge, your own scoring pipeline), produce the scores and apply them with `System.Rescore`:

```halo
pipeline Retrieve(question: String) -> Array<Passage>:
  question
    |> Handbook.search(query: question, limit: 20) as hits
    |> Grader.score(context.data.hits) as grades          // an agent answering [0.2, 0.9, ...]
    |> System.Rescore(context.data.hits, scores: context.data.grades, keep: 5)
```

## `System.Fuse`, `System.Pack`, `System.Rescore`

| Call | Does |
|---|---|
| `System.Fuse(lists?, method: "rrf", k: 60, limit: n)` | Merges a list of passage lists (what `\|* { ... }` or `\|* each` returns) into one, a passage once (by `id`). `"rrf"` as above; `"max"` keeps each passage's best `score`. Each step's own scores stay in `scores`. A single list is just de-duplicated. |
| `System.Pack(passages?, budget: n, order: "score", unit: "tokens")` | Keeps passages in the order given while they fit the budget (estimated tokens, or `unit: "chars"`). One that doesn't fit is skipped and smaller ones after it still can. `order: "source"` puts the kept ones back in document order. |
| `System.Rescore(passages?, scores:, name: "rerank", keep: n)` | Applies scores from a re-ranker: a list of numbers (one per passage, in order), or of `{ id, score }` or `{ index, score }`. Sorts best first, sets `scores[name]` and `score`. With the second form, a passage the scorer didn't mention is dropped. |

With no list argument they use the value flowing through the pipeline. None changes its input.

## Testing and plan

- **`halo test` and `--mock`** mock `Index` and `Rerank` like any tool: `"Handbook.search": [...]` answers a search with passages you give it. A `"live"` mock (see [Testing](../dx/testing-and-mocks.md)) runs the index for real, with hashed vectors and no network. `System.Fuse`, `Pack` and `Rescore` are pure and always run.
- **`halo plan`** lists each `Index` and `Rerank` call, says whether it embeds (and with what, and where the text goes) and, for `ingest`, how the text is cut.
- **A retrieval-quality fixture** is in `test/retrieval-index.test.ts`: a small, crafted corpus where a vector-only search misses an error code and a keyword-only search misses a paraphrase, so hybrid beats both (recall@3 1.0 against 0.71 each). It shows what fusion is for; it is not a benchmark, and says nothing about your corpus.

## Not built yet

Chunking PDF pages and CSV/JSON rows; `sync` over a folder; several representations per passage (`represent`); an `equips` that runs a retriever pipeline and numbers and cites the passages; per-passage policy checks and `redact:` at ingest; scopes' `tags`; embedding and re-ranking costs in `MaxSpend`; recorded passages in `halo replay`, `compare` and `evolve`; `--golden` in `halo test`; `Index` on Postgres; `Rerank(agent: ...)`; `halo index`. See the [proposal](https://github.com/cmjio/halo/blob/main/proposals/halo-retrieval.md) for the plan.
