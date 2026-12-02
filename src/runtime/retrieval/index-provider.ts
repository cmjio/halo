/**
 * `store Handbook : Index(...)`: documents chunked into passages and searched by BM25, by vector,
 * or both fused. See retrieval/index-store.ts for how it is stored.
 *
 *   store Handbook : Index(embeddings: "openai/text-embedding-3-small", chunk: "headings", size: 800, overlap: 80)
 *
 * Settings (the recipe; changing one starts a new version, see recipeVersion): `chunk:` (or `by:`),
 * `size:`, `overlap:`, `unit:`, `embeddings:` (a "provider/model", or leave out for built-in hashed
 * vectors), `dimensions:`, `lexical:` (default true). Also `namespace:` (default the store's name),
 * `apiKey:` and `embeddingsUrl:` as for VectorStore.
 */

import { HaloError } from "../errors.js";
import { createEmbeddingClient, isHashed } from "../embeddings.js";
import type { JsonSchema, ProviderInfo, ToolCall, ToolProvider, ToolServices } from "../tools.js";
import { argError, chunkSettings, optNumber, optString, stringList, textInput } from "./args.js";
import { chunkLimits } from "./chunk.js";
import { hashedEmbedder, recipeVersion, type Embedder, type IndexRecipe, type SearchMode } from "./index-store.js";
import { toPassages } from "./passage.js";

const METHODS = ["ingest", "search", "expand", "forget", "docs", "count", "versions", "prune"];
/** Argument names `ingest` reads itself; any others are stored as the document's metadata. */
const INGEST_ARGS = new Set(["doc", "text", "passages", "source", "tags", "path"]);

function recipeOf(call: ToolCall): IndexRecipe {
  const settings = chunkSettings((k) => call.config(k), `${call.tool.name}`);
  const limits = chunkLimits(settings);
  const model = call.config("embeddings");
  const dimensions = optNumber(call.config("dimensions"), `${call.tool.name} dimensions`);
  if (dimensions !== undefined && !(Number.isInteger(dimensions) && dimensions > 0)) throw argError(`${call.tool.name}: dimensions must be a positive whole number`);
  const lexical = call.config("lexical");
  if (lexical !== undefined && typeof lexical !== "boolean") throw argError(`${call.tool.name}: lexical must be true or false`);
  return {
    chunk: limits.by,
    size: settings.size ?? 256,
    overlap: settings.overlap ?? 0,
    unit: settings.unit ?? "tokens",
    embeddings: isHashed(model) ? "hashed" : optString(model, `${call.tool.name} embeddings`)!,
    ...(dimensions !== undefined && !isHashed(model) ? { dimensions } : {}),
    lexical: lexical !== false,
  };
}

/** The embedder for a recipe, made when first needed so a lexical search or a count needs no key. */
function embedderOf(call: ToolCall, services: ToolServices, recipe: IndexRecipe): () => Embedder {
  if (recipe.embeddings === "hashed") return () => hashedEmbedder;
  let made: Embedder | undefined;
  return () =>
    (made ??= (() => {
      const client = createEmbeddingClient({
        model: recipe.embeddings,
        apiKey: optString(call.config("apiKey"), "apiKey"),
        baseUrl: optString(call.config("embeddingsUrl"), "embeddingsUrl"),
        dimensions: recipe.dimensions,
        fetch: services.fetch,
        env: services.env,
      });
      return { model: client.model, embed: (texts, purpose) => client.embed(texts, { purpose, signal: call.signal }) };
    })());
}

export const indexProvider: ToolProvider = async (call, services) => {
  const recipe = recipeOf(call);
  const name = String(call.config("namespace") ?? call.tool.name);
  const index = services.index();
  const embedder = embedderOf(call, services, recipe);
  const [first] = call.positional;
  const named = call.named;
  const label = `${call.tool.name}.${call.method}`;
  // An agent using the store (`Agent.task(tool: Store, ...)`) retrieves context for its task.
  const method = call.viaAgent && !METHODS.includes(call.method) ? "search" : call.method;

  switch (method) {
    case "ingest": {
      if (named.path !== undefined) throw argError(`${label}: path: isn't supported; read the file with Documents.extract and pass its result (${call.tool.name}.ingest(doc: path, text: ...))`);
      const given = named.text === undefined && named.passages === undefined ? textInput(first) : textInput(named.text);
      if (named.text !== undefined && !given) throw argError(`${label}: text: must be a string`);
      const doc = optString(named.doc, `${label} doc`) ?? given?.source;
      if (!doc) throw argError(`${label} needs doc: (the document's key)`);
      if (!given && named.passages === undefined) throw argError(`${label} needs text: or passages:`);
      // Checked before anything is embedded.
      if (named.passages !== undefined) toPassages(named.passages, `${label} passages`);
      const metadata = Object.fromEntries(Object.entries(named).filter(([k]) => !INGEST_ARGS.has(k)));
      return index.ingest(name, recipe, embedder, {
        doc,
        text: given?.text,
        passages: named.passages as unknown[] | undefined,
        source: optString(named.source, `${label} source`) ?? given?.source,
        tags: stringList(named.tags, `${label} tags`),
        metadata: Object.keys(metadata).length ? metadata : undefined,
      });
    }
    case "search": {
      const query = named.query ?? (typeof first === "string" ? first : undefined);
      if (typeof query !== "string" || !query.trim()) throw argError(`${label} needs a query`);
      const mode = optString(named.mode, `${label} mode`) as SearchMode | undefined;
      return index.search(name, recipe, embedder, {
        query,
        mode,
        limit: optNumber(named.limit, `${label} limit`),
        candidates: optNumber(named.candidates, `${label} candidates`),
        k: optNumber(named.k, `${label} k`),
        minScore: optNumber(named.min_score ?? named.minScore, `${label} min_score`),
        tags: stringList(named.tags, `${label} tags`),
        excludeTags: stringList(named.exclude_tags ?? named.excludeTags, `${label} exclude_tags`),
      });
    }
    case "expand": {
      const to = optString(named.to, `${label} to`);
      const neighbors = optNumber(named.neighbors, `${label} neighbors`);
      if (to !== undefined && to !== "section" && to !== "doc") throw argError(`${label}: to must be "section" or "doc"`);
      if ((to === undefined) === (neighbors === undefined)) throw argError(`${label} needs to: ("section" or "doc") or neighbors: (a number), not both`);
      if (neighbors !== undefined && !(Number.isInteger(neighbors) && neighbors >= 0)) throw argError(`${label}: neighbors must be a whole number of 0 or more`);
      return index.expand(name, recipe, toPassages(named.passages ?? first, `${label} passages`), { to: to as "section" | "doc" | undefined, neighbors });
    }
    case "forget": {
      const doc = optString(named.doc, `${label} doc`);
      const tags = stringList(named.tags, `${label} tags`);
      if (doc === undefined && !tags?.length) throw argError(`${label} needs doc: or tags:`);
      return index.forget(name, { doc, tags });
    }
    case "docs":
      return index.docs(name, recipeVersion(recipe));
    case "count":
      return index.count(name, recipeVersion(recipe));
    case "versions":
      return index.versions(name).map((v) => ({ ...v, current: v.version === recipeVersion(recipe) }));
    case "prune":
      return index.prune(name, recipeVersion(recipe));
    default:
      throw new HaloError(`Index tool "${call.tool.name}" has no method "${call.method}" (use ${METHODS.join(", ")})`, { code: "TOOL_METHOD" });
  }
};

const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "object", properties, required });
const text = (description: string): JsonSchema => ({ type: "string", description });
const num = (description: string): JsonSchema => ({ type: "number", description });
const list = (description: string): JsonSchema => ({ type: "array", description, items: { type: "string" } });

export const INDEX_INFO: ProviderInfo = {
  description: "Documents chunked into passages, searched by BM25, by meaning, or both fused",
  methods: [
    {
      name: "search",
      description: "Find passages for a query. Returns [{ id, text, source, doc, span, heading, score, scores }], best first; hybrid mode fuses BM25 and vector search.",
      params: obj({ query: text("What to look for"), mode: { type: "string", enum: ["hybrid", "dense", "lexical"], description: "hybrid (default), dense (vectors only) or lexical (BM25 only)" }, limit: num("How many passages (default 10)"), tags: list("Only documents with all of these tags"), exclude_tags: list("Leave out documents with any of these tags") }, ["query"]),
      effect: "read",
    },
    {
      name: "ingest",
      description: "Add or replace one document: text (chunked by the store's recipe) or passages. A document that hasn't changed is skipped.",
      params: obj({ doc: text("The document's key"), text: text("Its text"), passages: { type: "array", description: "Passages to store as given: strings, or objects with text" }, source: text("Where it came from (default the key)"), tags: list("Tags to filter on later") }, ["doc"]),
      effect: "write",
    },
    {
      name: "expand",
      description: "Swap passages for more of their document: neighbors on either side, their whole section, or the whole document. Overlapping results merge.",
      params: obj({ passages: { type: "array", description: "Passages from search" }, to: { type: "string", enum: ["section", "doc"] }, neighbors: num("How many passages either side") }, ["passages"]),
      effect: "read",
    },
    { name: "forget", description: "Remove documents by key or tags, from every version of the index.", params: obj({ doc: text("The document's key"), tags: list("Remove documents with all of these tags") }), effect: "write" },
    { name: "docs", description: "List the documents: key, content hash, source, tags, passage count.", params: obj({}), effect: "read" },
    { name: "count", description: "Count the passages.", params: obj({}), effect: "read" },
    { name: "versions", description: "List the versions of this index in the file (one per recipe), with passage counts.", params: obj({}), effect: "read" },
    { name: "prune", description: "Delete every version of this index except the one the declaration names.", params: obj({}), effect: "write" },
  ],
};
