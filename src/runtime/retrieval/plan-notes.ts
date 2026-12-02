/**
 * What `halo plan` says about an Index or Rerank call, from the declaration as written: what the
 * call embeds or sends, and where. Nothing is run and no key is read.
 */

const HOSTS: Record<string, string> = { cohere: "api.cohere.com", voyage: "api.voyageai.com", jina: "api.jina.ai" };

type Get = (name: string | number) => unknown;

const hostOf = (url: string) => url.replace(/^[a-z]+:\/\//i, "").split("/")[0] ?? url;

/** Where a model embedding is sent: `embeddingsUrl:`'s host, else the provider's. */
function embedsWhere(config: Get): string {
  const model = config("embeddings");
  if (model === undefined || model === null || model === "" || model === "hashed" || model === "local") return "built-in hashed vectors (local, no cost)";
  const url = config("embeddingsUrl");
  const provider = String(model).split("/")[0]!.toLowerCase();
  const to = typeof url === "string" && url ? hostOf(url) : provider === "ollama" ? "your Ollama host" : provider === "google" || provider === "gemini" ? "Google" : provider === "openai" ? "OpenAI" : provider;
  return `${model} (text is sent to ${to}; the cost isn't counted in the run's cost)`;
}

export function retrievalNotes(provider: string, method: string, config: Get, arg: Get): string[] {
  if (provider === "Rerank") {
    if (method !== "rerank" && method !== "rank") return [];
    const spec = String(config(0) ?? config("model") ?? "");
    const url = config("url");
    const known = HOSTS[spec.split("/")[0]!.toLowerCase()];
    const to = typeof url === "string" && url ? hostOf(url) : known ?? "an unknown host (give url:)";
    return [`Rerank ${spec}: sends the query and the passages' text to ${to}, which scores them (the cost isn't counted in the run's cost)`];
  }
  if (provider !== "Index") return [];
  const lexical = config("lexical") !== false;
  const chunk = String(config("chunk") ?? config("by") ?? "tokens");
  const size = config("size") ?? 256;
  const overlap = config("overlap") ?? 0;
  const unit = config("unit") === "chars" ? "characters" : "tokens (estimated)";
  switch (method) {
    case "ingest":
      return [`Index: chunks by ${chunk}, up to ${size} ${unit}, overlap ${overlap}; embeds only new or changed documents with ${embedsWhere(config)}; a changed recipe starts a new, empty version`];
    case "search": {
      const mode = typeof arg("mode") === "string" ? (arg("mode") as string) : lexical ? "hybrid" : "dense";
      const parts = mode === "lexical" ? "BM25 only, nothing embedded" : mode === "dense" ? `vectors only; the query is embedded with ${embedsWhere(config)}` : `BM25 and vectors fused with RRF; the query is embedded with ${embedsWhere(config)}`;
      return [`Index ${mode} search: ${parts}`];
    }
    default:
      return [];
  }
}
