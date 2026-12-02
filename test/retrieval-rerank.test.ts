import { test, expect, describe } from "bun:test";
import { parse, validate } from "../src/parser/index";
import { plan } from "../src/plan";
import { BUILTIN_PROVIDER_INFO } from "../src/runtime/provider-info";
import { HaloRuntime } from "../src/runtime/runtime";
import { BUILTIN_PROVIDERS, type ToolCall, type ToolServices } from "../src/runtime/tools";
import type { Passage } from "../src/runtime/retrieval/passage";

const P = (id: string, text = `text of ${id}`): Passage => ({ id, text, source: `${id}.md`, doc: `${id}.md` });
const PASSAGES = [P("a", "refunds take five days"), P("b", "login help"), P("c", "shipping times")];

interface Req {
  url: string;
  headers: Record<string, string>;
  body: any;
}

/** A /rerank endpoint: scores a document by how many of the query's words it contains. */
function fakeRerank(shape: "results" | "data" = "results", reply?: (req: Req) => unknown) {
  const calls: Req[] = [];
  const f = (async (url: any, init: any) => {
    const body = JSON.parse(init.body);
    const req = { url: String(url), headers: init.headers, body };
    calls.push(req);
    if (reply) {
      const r = reply(req);
      if (r instanceof Response) return r;
      return new Response(JSON.stringify(r), { headers: { "content-type": "application/json" } });
    }
    const words = new Set(String(body.query).toLowerCase().split(/\W+/));
    const scored = (body.documents as string[]).map((d, index) => ({ index, relevance_score: d.toLowerCase().split(/\W+/).filter((w) => words.has(w)).length / 10 }));
    const top = scored.sort((x, y) => y.relevance_score - x.relevance_score).slice(0, body.top_n ?? body.top_k ?? scored.length);
    return new Response(JSON.stringify({ [shape]: top }), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

function call(decl: [unknown?, Record<string, unknown>?], named: Record<string, unknown>, positional: unknown[] = []): ToolCall {
  const [first, declNamed = {}] = decl;
  return {
    tool: { name: "Ranker", provider: "Rerank", args: [], namedArgs: {}, argList: [] },
    method: "rerank",
    positional,
    named,
    config: (n) => (typeof n === "number" ? (n === 0 ? first : undefined) : declNamed[n]),
    viaAgent: false,
    signal: new AbortController().signal,
  };
}

const services = (fetch: typeof globalThis.fetch, env: Record<string, string> = {}) => ({ fetch, env }) as unknown as ToolServices;
const rerank = BUILTIN_PROVIDERS.Rerank!;

describe("Rerank", () => {
  test("Cohere: request shape, key from the environment, results sorted with scores.rerank", async () => {
    const { fetch, calls } = fakeRerank();
    const out = (await rerank(call(["cohere/rerank-v3.5"], { query: "how long do refunds take", passages: PASSAGES, keep: 2 }), services(fetch, { COHERE_API_KEY: "co-key" }))) as Passage[];
    expect(calls[0]!.url).toBe("https://api.cohere.com/v2/rerank");
    expect(calls[0]!.headers.Authorization).toBe("Bearer co-key");
    expect(calls[0]!.body).toEqual({ model: "rerank-v3.5", query: "how long do refunds take", documents: ["refunds take five days", "login help", "shipping times"], top_n: 2 });
    expect(out.map((p) => p.id)).toEqual(["a", "b"]);
    expect(out[0]).toMatchObject({ score: 0.2, scores: { rerank: 0.2 }, text: "refunds take five days", doc: "a.md" });
  });

  test("Voyage asks with top_k and answers in data; Jina uses its own host and key", async () => {
    const v = fakeRerank("data");
    await rerank(call(["voyage/rerank-2"], { query: "refunds", passages: PASSAGES, keep: 1 }), services(v.fetch, { VOYAGE_API_KEY: "vk" }));
    expect(v.calls[0]!.url).toBe("https://api.voyageai.com/v1/rerank");
    expect(v.calls[0]!.body).toMatchObject({ model: "rerank-2", top_k: 1 });
    expect(v.calls[0]!.body.top_n).toBeUndefined();
    const j = fakeRerank();
    await rerank(call(["jina/jina-reranker-v2-base-multilingual"], { query: "refunds", passages: PASSAGES }), services(j.fetch, { JINA_API_KEY: "jk" }));
    expect(j.calls[0]!.url).toBe("https://api.jina.ai/v1/rerank");
    expect(j.calls[0]!.headers.Authorization).toBe("Bearer jk");
    expect(j.calls[0]!.body.top_n).toBe(3);
  });

  test("any server with a /rerank endpoint: url:, the model as written, no key needed", async () => {
    const { fetch, calls } = fakeRerank();
    const out = (await rerank(call(["bge-reranker", { url: "http://localhost:8080/" }], { query: "login", passages: PASSAGES }), services(fetch))) as Passage[];
    expect(calls[0]!.url).toBe("http://localhost:8080/rerank");
    expect(calls[0]!.headers.Authorization).toBeUndefined();
    expect(calls[0]!.body.model).toBe("bge-reranker");
    expect(out[0]!.id).toBe("b");
    // A key goes out when given.
    await rerank(call(["bge-reranker", { url: "http://x", apiKey: "k1" }], { query: "login", passages: PASSAGES }), services(fetch));
    expect(calls[1]!.headers.Authorization).toBe("Bearer k1");
  });

  test("the passages can be the flowing value; plain strings and outside objects are passages too", async () => {
    const { fetch } = fakeRerank();
    const out = (await rerank(call(["x/y", { url: "http://s" }], { query: "refunds" }, [["refunds are quick", { text: "other", source: "mcp" }]]), services(fetch))) as Passage[];
    expect(out[0]).toMatchObject({ text: "refunds are quick", score: 0.1 });
    expect(out[1]).toMatchObject({ source: "mcp" });
  });

  test("no passages: nothing to ask", async () => {
    const { fetch, calls } = fakeRerank();
    expect(await rerank(call(["cohere/m"], { query: "q", passages: [] }), services(fetch, { COHERE_API_KEY: "k" }))).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test("refuses what it can't do, and says why", async () => {
    const { fetch } = fakeRerank();
    const env = { COHERE_API_KEY: "k" };
    await expect(rerank(call(["cohere/m"], { passages: PASSAGES }), services(fetch, env))).rejects.toThrow(/needs query/);
    await expect(rerank(call(["cohere/m"], { query: "q", passages: PASSAGES }), services(fetch, {}))).rejects.toThrow(/COHERE_API_KEY/);
    await expect(rerank(call(["mystery-model"], { query: "q", passages: PASSAGES }), services(fetch, env))).rejects.toThrow(/known provider/);
    await expect(rerank(call([undefined], { query: "q", passages: PASSAGES }), services(fetch, env))).rejects.toThrow(/needs a model/);
    await expect(rerank(call(["cohere/m"], { query: "q", passages: Array.from({ length: 1001 }, (_, i) => P(`p${i}`)) }), services(fetch, env))).rejects.toThrow(/more than one request/);
    await expect(rerank(call(["cohere/m"], { query: "q", passages: [{ source: "no text" }] }), services(fetch, env))).rejects.toThrow(/no text/);
    const c = call(["cohere/m"], { query: "q", passages: PASSAGES });
    c.method = "other";
    await expect(rerank(c, services(fetch, env))).rejects.toThrow(/no method/);
  });

  test("a bad answer is an error, not a silent reorder", async () => {
    const env = { COHERE_API_KEY: "k" };
    const ask = (reply: (r: Req) => unknown) => rerank(call(["cohere/m"], { query: "q", passages: PASSAGES }), services(fakeRerank("results", reply).fetch, env));
    await expect(ask(() => new Response("rate limited", { status: 429 }))).rejects.toThrow(/failed \(429\)/);
    await expect(ask(() => new Response("<html>", { status: 200 }))).rejects.toThrow(/not JSON/);
    await expect(ask(() => ({ nothing: true }))).rejects.toThrow(/no results list/);
    await expect(ask(() => ({ results: [{ index: 7, relevance_score: 1 }] }))).rejects.toThrow(/result 0/);
    await expect(ask(() => ({ results: [{ index: 0 }] }))).rejects.toThrow(/result 0/);
    // A service that returns only some: the rest are dropped, since they weren't ranked.
    expect(((await ask(() => ({ results: [{ index: 2, relevance_score: 0.9 }] }))) as Passage[]).map((p) => p.id)).toEqual(["c"]);
  });
});

const SRC = `
store Handbook : Index(embeddings: "openai/text-embedding-3-small", chunk: "headings", size: 800)
tool Ranker : Rerank("cohere/rerank-v3.5")
agent Grader [anthropic/claude-haiku-4-5]
  system "Score each passage 0 to 1. Answer a JSON list of numbers."

pipeline Ingest(doc: String, text: String) -> Result:
  text |> Handbook.ingest(doc: doc)

pipeline Retrieve(query: String) -> Array<Passage>:
  query
    |> Handbook.search(query: query, limit: 20) as hits
    |> Ranker.rerank(query: query, keep: 3)

pipeline RetrieveWithJudge(query: String) -> Array<Passage>:
  query
    |> Handbook.search(query: query, limit: 20) as hits
    |> Grader.score(context.data.hits) as grades
    |> System.Rescore(context.data.hits, scores: context.data.grades, keep: 2)

pipeline Ask(query: String) -> Result:
  query |> Handbook.search(query: query, mode: "lexical")
`;

describe("Rerank in a pipeline, mocks and plan", () => {
  const quiet = { log() {}, warn() {} };
  const load = (src = SRC) => {
    const ast = parse(src);
    expect(ast.errors).toEqual([]);
    expect(validate(ast).filter((d) => d.severity === "error")).toEqual([]);
    return { ast, rt: new HaloRuntime({ env: {}, vectorPath: ":memory:", indexPath: ":memory:", threadPath: ":memory:", logger: quiet }).load(ast) };
  };

  test("under mocks the whole retrieval pipeline runs without a network, a key, or an index", async () => {
    const { rt } = load();
    const canned = [P("x"), P("y"), P("z")];
    rt.mockAll({ "Handbook.search": canned, "Ranker.rerank": [{ ...P("z"), score: 0.9, scores: { rerank: 0.9 } }] });
    expect(((await rt.run("Retrieve", { query: "q" })).output as Passage[]).map((p) => p.id)).toEqual(["z"]);
  });

  test("a model judge is the re-rank hook: its scores go through System.Rescore", async () => {
    const { rt } = load();
    rt.mockAll({ "Handbook.search": [P("x"), P("y"), P("z")], Grader: [0.1, 0.2, 0.9] });
    const out = (await rt.run("RetrieveWithJudge", { query: "q" })).output as Passage[];
    expect(out.map((p) => [p.id, p.scores!.rerank])).toEqual([["z", 0.9], ["y", 0.2]]);
  });

  test("Retrieve against a real index and a fake endpoint: lexical hits are re-ranked by the service", async () => {
    const calls: Req[] = [];
    const fetch = (async (url: any, init: any) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), headers: init.headers, body });
      if (String(url).endsWith("/embeddings")) return new Response(JSON.stringify({ data: body.input.map((_: string, index: number) => ({ index, embedding: [1, 0, 0] })) }));
      // The re-ranker prefers the second document it is given.
      return new Response(JSON.stringify({ results: body.documents.map((_: string, index: number) => ({ index, relevance_score: index === 1 ? 0.9 : 0.1 })) }));
    }) as unknown as typeof globalThis.fetch;
    const ast = parse(SRC);
    const rt = new HaloRuntime({ env: { OPENAI_API_KEY: "sk", COHERE_API_KEY: "co" }, vectorPath: ":memory:", indexPath: ":memory:", threadPath: ":memory:", logger: quiet, fetch }).load(ast);
    await rt.run("Ingest", { doc: "one.md", text: "refunds take five days" });
    await rt.run("Ingest", { doc: "two.md", text: "refunds for annual plans" });
    const out = (await rt.run("Retrieve", { query: "refunds" })).output as Passage[];
    const asked = calls.find((c) => c.url.endsWith("/rerank"))!;
    expect(asked.body.documents).toHaveLength(2);
    expect(out).toHaveLength(2);
    expect(out[0]!.text).toBe(asked.body.documents[1]);
    expect(out[0]!.scores).toMatchObject({ rerank: 0.9 });
    expect(out[0]!.scores).toHaveProperty("rrf");
    await rt.close();
  });

  test("halo plan names what is embedded and where text is sent", () => {
    const { ast } = load();
    const p = plan(ast, "Retrieve", { providerInfo: (provider) => BUILTIN_PROVIDER_INFO[provider] });
    const search = p.steps.find((s) => s.label === "Handbook.search")!;
    expect(search.effects).toEqual([{ target: "Handbook.search", effect: "read" }]);
    expect(search.notes.join(" ")).toContain("hybrid search: BM25 and vectors fused with RRF");
    expect(search.notes.join(" ")).toContain("openai/text-embedding-3-small (text is sent to OpenAI");
    const rr = p.steps.find((s) => s.label === "Ranker.rerank")!;
    expect(rr.effects).toEqual([{ target: "Ranker.rerank", effect: "external" }]);
    expect(rr.notes.join(" ")).toContain("sends the query and the passages' text to api.cohere.com");
    const ing = plan(ast, "Ingest", { providerInfo: (provider) => BUILTIN_PROVIDER_INFO[provider] }).steps.find((s) => s.label === "Handbook.ingest")!;
    expect(ing.effects[0]!.effect).toBe("write");
    expect(ing.notes.join(" ")).toContain("chunks by headings, up to 800 tokens (estimated)");
    const lex = plan(ast, "Ask", { providerInfo: (provider) => BUILTIN_PROVIDER_INFO[provider] }).steps.find((s) => s.label === "Handbook.search")!;
    expect(lex.notes.join(" ")).toContain("lexical search: BM25 only, nothing embedded");
  });

  test("hashed vectors say so in the plan", () => {
    const { ast } = load(`store N : Index()\npipeline P(q: String) -> Result:\n  q |> N.search(query: q)\n`);
    const step = plan(ast, "P", { providerInfo: (provider) => BUILTIN_PROVIDER_INFO[provider] }).steps[0]!;
    expect(step.notes.join(" ")).toContain("built-in hashed vectors (local, no cost)");
  });
});
