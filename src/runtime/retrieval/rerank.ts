/**
 * `tool Ranker : Rerank("cohere/rerank-v3.5")`: re-score passages against a query with a re-ranking
 * model, keep the best.
 *
 *   Rerank("cohere/rerank-v3.5")            POST https://api.cohere.com/v2/rerank        COHERE_API_KEY
 *   Rerank("voyage/rerank-2")               POST https://api.voyageai.com/v1/rerank      VOYAGE_API_KEY
 *   Rerank("jina/jina-reranker-v2-base-multilingual")  POST https://api.jina.ai/v1/rerank  JINA_API_KEY
 *   Rerank("bge-reranker", url: "http://localhost:8080")   POST {url}/rerank             apiKey:, if the server wants one
 *
 * The request is the one these services share: { model, query, documents: [text...], top_n } (Voyage
 * calls it `top_k`), the answer { results | data: [{ index, relevance_score }] }. Passages are
 * sent as their text; the `scores.rerank` and `score` of what comes back are the service's
 * relevance scores. For a model that isn't served this way, score with an agent and apply the
 * scores with `System.Rescore`.
 */

import { HaloError, HttpError } from "../errors.js";
import type { JsonSchema, ProviderInfo, ToolProvider } from "../tools.js";
import { argError, optNumber, optString } from "./args.js";
import { rescore } from "./fusion.js";
import { toPassages } from "./passage.js";

const KNOWN = {
  cohere: { base: "https://api.cohere.com/v2", env: ["COHERE_API_KEY", "CO_API_KEY"], top: "top_n" },
  voyage: { base: "https://api.voyageai.com/v1", env: ["VOYAGE_API_KEY"], top: "top_k" },
  jina: { base: "https://api.jina.ai/v1", env: ["JINA_API_KEY"], top: "top_n" },
} as const;

/** The most passages one request carries (Cohere's limit; ask for fewer from search first). */
export const MAX_DOCUMENTS = 1000;

export const rerankProvider: ToolProvider = async (call, services) => {
  const label = `${call.tool.name}.${call.method}`;
  if (call.method !== "rerank" && call.method !== "rank") throw new HaloError(`Rerank tool "${call.tool.name}" has no method "${call.method}" (use rerank)`, { code: "TOOL_METHOD" });
  const spec = optString(call.config(0) ?? call.config("model"), `${call.tool.name} model`);
  if (!spec) throw argError(`Tool "${call.tool.name}" needs a model, e.g. Rerank("cohere/rerank-v3.5")`);
  const url = optString(call.config("url"), `${call.tool.name} url`);
  const slash = spec.indexOf("/");
  const provider = slash > 0 ? (spec.slice(0, slash).toLowerCase() as string) : "";
  const known = (KNOWN as Record<string, (typeof KNOWN)[keyof typeof KNOWN]>)[provider];
  if (!known && !url) throw argError(`Rerank "${spec}": use a known provider (cohere/, voyage/, jina/) or give url: for a server with a /rerank endpoint`);
  const model = known ? spec.slice(slash + 1) : spec;
  const base = (url ?? known!.base).replace(/\/+$/, "");
  const env = services.env ?? Bun.env;
  const key = optString(call.config("apiKey"), "apiKey") ?? (known ? known.env.map((k) => env[k]).find(Boolean) : undefined);
  if (known && !key && !url) throw new HaloError(`Rerank "${spec}" needs ${known.env[0]} (or apiKey: in its declaration)`, { code: "MISSING_API_KEY" });

  const query = call.named.query;
  if (typeof query !== "string" || !query.trim()) throw argError(`${label} needs query: (what to rank the passages against)`);
  const passages = toPassages(call.named.passages ?? call.positional[0], `${label} passages`);
  const keep = optNumber(call.named.keep ?? call.named.top_n, `${label} keep`);
  if (!passages.length) return [];
  if (passages.length > MAX_DOCUMENTS) throw argError(`${label}: ${passages.length} passages is more than one request can carry (${MAX_DOCUMENTS}); search for fewer first`);

  const asked = keep === undefined ? passages.length : Math.min(passages.length, Math.max(1, Math.floor(keep)));
  const res = await services.fetch(`${base}/rerank`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model, query, documents: passages.map((p) => p.text), [known?.top ?? "top_n"]: asked }),
    signal: call.signal,
  });
  const body = await res.text();
  if (!res.ok) throw new HttpError(`Rerank request to ${spec} failed (${res.status}): ${body.slice(0, 500)}`, res.status, body);
  let json: { results?: unknown; data?: unknown };
  try {
    json = JSON.parse(body);
  } catch {
    throw new HaloError(`Rerank response from ${spec} is not JSON: ${body.slice(0, 200)}`);
  }
  const results = json.results ?? json.data;
  if (!Array.isArray(results)) throw new HaloError(`Rerank response from ${spec} has no results list`);
  const scores = results.map((r: { index?: unknown; relevance_score?: unknown; score?: unknown }, i) => {
    const score = r?.relevance_score ?? r?.score;
    if (!Number.isInteger(r?.index) || (r.index as number) < 0 || (r.index as number) >= passages.length || typeof score !== "number" || !Number.isFinite(score)) {
      throw new HaloError(`Rerank response from ${spec}: result ${i} is not { index, relevance_score } for one of the ${passages.length} passages`);
    }
    return { index: r.index as number, score };
  });
  // Ask for `keep`, but cut again if a server sent more.
  return rescore(passages, scores, { keep });
};

const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "object", properties, required });

export const RERANK_INFO: ProviderInfo = {
  description: "Re-scores passages against a query with a re-ranking model (Cohere, Voyage, Jina, or any server with a /rerank endpoint)",
  methods: [
    {
      name: "rerank",
      description: "Re-score passages for a query and keep the best. Returns the passages, best first, with scores.rerank. Sends the passages' text to the service.",
      params: obj({ query: { type: "string", description: "What to rank against" }, passages: { type: "array", description: "Passages from search" }, keep: { type: "number", description: "How many to keep (default all)" } }, ["query", "passages"]),
      // Sends text to a service: external, like Transcribe.
      effect: "external",
    },
  ],
};
