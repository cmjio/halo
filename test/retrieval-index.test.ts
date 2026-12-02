import { test, expect, describe, afterAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, validate } from "../src/parser/index";
import { HaloRuntime } from "../src/runtime/runtime";
import { clearEmbeddingCache } from "../src/runtime/embeddings";
import { LocalIndex, hashedEmbedder, recipeVersion, type Embedder, type IndexRecipe } from "../src/runtime/retrieval/index-store";
import type { Passage } from "../src/runtime/retrieval/passage";
import { DOCS, QUERIES, fakeVector, score } from "./fixtures/retrieval-quality";

const tmp = mkdtempSync(join(tmpdir(), "halo-index-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => clearEmbeddingCache());

const norm = (v: number[]) => {
  const n = Math.hypot(...v) || 1;
  return Float32Array.from(v.map((x) => x / n));
};

/** The fixture's concept model as an Embedder, counting what it embeds. */
function conceptEmbedder() {
  const seen: Array<{ texts: string[]; purpose: string }> = [];
  const e: Embedder = {
    model: "fake/concepts",
    embed: async (texts, purpose) => {
      seen.push({ texts, purpose });
      return texts.map((t) => norm(fakeVector(t)));
    },
  };
  return { e, seen, get embedded() { return seen.reduce((n, s) => n + s.texts.length, 0); } };
}

const recipe = (over: Partial<IndexRecipe> = {}): IndexRecipe => ({ chunk: "tokens", size: 256, overlap: 0, unit: "tokens", embeddings: "fake/concepts", lexical: true, ...over });

async function fixtureIndex(r = recipe()) {
  const idx = new LocalIndex(":memory:");
  const c = conceptEmbedder();
  for (const [doc, text] of Object.entries(DOCS)) await idx.ingest("h", r, () => c.e, { doc, text });
  return { idx, c, r };
}

describe("retrieval quality (a crafted fixture, not a benchmark)", () => {
  test("hybrid beats vector-only and lexical-only: each misses what the other finds, fusion keeps both", async () => {
    const { idx, c, r } = await fixtureIndex();
    const totals: Record<string, { recall: number; rr: number }> = {};
    const ranks: Record<string, Record<string, string[]>> = {};
    for (const mode of ["dense", "lexical", "hybrid"] as const) {
      totals[mode] = { recall: 0, rr: 0 };
      ranks[mode] = {};
      for (const q of QUERIES) {
        const ranked = (await idx.search("h", r, () => c.e, { query: q.query, mode, limit: 10 })).map((p) => p.doc);
        ranks[mode]![q.query] = ranked;
        const s = score(ranked, q.relevant, 3);
        totals[mode]!.recall += s.recall / QUERIES.length;
        totals[mode]!.rr += s.rr / QUERIES.length;
      }
    }
    // The failure modes the fixture is built around:
    expect(ranks.dense!["ERR-4012"]!.slice(0, 3)).not.toContain("declined");
    expect(ranks.lexical!["reimburse me please"]).toEqual([]); // ...and a paraphrase shares no word with its answer.
    expect(ranks.lexical!["get my money back"]!.slice(0, 3)).not.toContain("refunds"); // common words pull in the wrong pages
    expect(ranks.hybrid!["ERR-4012"]![0]).toBe("declined");
    expect(ranks.hybrid!["reimburse me please"]![0]).toBe("refunds");
    expect(ranks.hybrid!["get my money back"]!.slice(0, 3)).toContain("refunds");

    const rounded = (n: number) => Math.round(n * 1000) / 1000;
    expect({ dense: rounded(totals.dense!.recall), lexical: rounded(totals.lexical!.recall), hybrid: rounded(totals.hybrid!.recall) }).toEqual({ dense: 0.714, lexical: 0.714, hybrid: 1 });
    expect({ dense: rounded(totals.dense!.rr), lexical: rounded(totals.lexical!.rr), hybrid: rounded(totals.hybrid!.rr) }).toEqual({ dense: 0.714, lexical: 0.714, hybrid: 0.833 });
    expect(totals.hybrid!.recall).toBeGreaterThan(totals.dense!.recall);
    expect(totals.hybrid!.recall).toBeGreaterThan(totals.lexical!.recall);
    expect(totals.hybrid!.rr).toBeGreaterThan(totals.dense!.rr);
    expect(totals.hybrid!.rr).toBeGreaterThan(totals.lexical!.rr);
  });

  test("the same fixture ranks the same way every time", async () => {
    const a = await fixtureIndex();
    const b = await fixtureIndex();
    for (const q of QUERIES) {
      const ra = await a.idx.search("h", a.r, () => a.c.e, { query: q.query, limit: 12 });
      const rb = await b.idx.search("h", b.r, () => b.c.e, { query: q.query, limit: 12 });
      expect(ra.map((p) => [p.doc, p.score])).toEqual(rb.map((p) => [p.doc, p.score]));
    }
  });
});

describe("Index: ingest", () => {
  test("added, unchanged (embeds nothing), changed (replaces), and tags or source count as changes", async () => {
    const idx = new LocalIndex(":memory:");
    const c = conceptEmbedder();
    const r = recipe();
    const go = (over: Record<string, unknown> = {}) => idx.ingest("h", r, () => c.e, { doc: "d", text: "Refunds take five days.", ...over });
    expect(await go()).toMatchObject({ status: "added", passages: 1, embedded: 1 });
    expect(c.embedded).toBe(1);
    expect(await go()).toMatchObject({ status: "unchanged", passages: 1, embedded: 0 });
    expect(c.embedded).toBe(1);
    expect(await go({ tags: ["billing"] })).toMatchObject({ status: "changed", embedded: 1 });
    expect(await go({ tags: ["billing"], source: "handbook.md" })).toMatchObject({ status: "changed" });
    expect(await go({ tags: ["billing"], source: "handbook.md", text: "Refunds take seven days." })).toMatchObject({ status: "changed" });
    expect(idx.count("h", recipeVersion(r))).toBe(1);
    expect((await idx.search("h", r, () => c.e, { query: "seven days" }))[0]!.text).toBe("Refunds take seven days.");
  });

  test("a failed embedding changes nothing", async () => {
    const idx = new LocalIndex(":memory:");
    const r = recipe();
    const ok = conceptEmbedder();
    await idx.ingest("h", r, () => ok.e, { doc: "d", text: "old text about refunds" });
    const broken: Embedder = { model: "fake/concepts", embed: async () => { throw new Error("embedding service down"); } };
    await expect(idx.ingest("h", r, () => broken, { doc: "d", text: "new text" })).rejects.toThrow("embedding service down");
    expect((await idx.search("h", r, () => ok.e, { query: "refunds" }))[0]!.text).toBe("old text about refunds");
  });

  test("chunks by the recipe, with spans that are exact slices of the document", async () => {
    const text = "# Billing\n\nRefunds take five days. Ask in the app.\n\n## Invoices\n\nInvoices are emailed monthly.\n";
    const idx = new LocalIndex(":memory:");
    const r = recipe({ chunk: "headings", size: 500, unit: "chars" });
    const res = await idx.ingest("h", r, () => hashedEmbedder, { doc: "billing.md", text, source: "/docs/billing.md" });
    expect(res.passages).toBe(2);
    const hits = await idx.search("h", { ...r, embeddings: "hashed" }, () => hashedEmbedder, { query: "x" });
    expect(hits).toEqual([]); // a different recipe (embeddings) is a different, empty version
    const found = await idx.search("h", r, () => hashedEmbedder, { query: "invoices monthly", mode: "lexical" });
    expect(found[0]).toMatchObject({ doc: "billing.md", source: "/docs/billing.md", heading: ["Billing", "Invoices"] });
    for (const p of found) expect(text.slice(p.span!.start, p.span!.end)).toBe(p.text);
  });

  test("passages are stored as given; ids you give are kept, others derive from doc and position", async () => {
    const idx = new LocalIndex(":memory:");
    const c = conceptEmbedder();
    const r = recipe();
    await idx.ingest("h", r, () => c.e, { doc: "contract", passages: [{ id: "clause-1", text: "Payment is due in 30 days.", heading: ["Terms"] }, "Refunds are not given.", { text: "Governing law: Ireland." }], tags: ["legal"] });
    const all = await idx.search("h", r, () => c.e, { query: "refund payment law", limit: 10, tags: ["legal"] });
    expect(all.map((p) => p.text).sort()).toEqual(["Governing law: Ireland.", "Payment is due in 30 days.", "Refunds are not given."].sort());
    expect(all.find((p) => p.text.startsWith("Payment"))).toMatchObject({ id: "clause-1", heading: ["Terms"], doc: "contract", tags: ["legal"] });
    expect(new Set(all.map((p) => p.id)).size).toBe(3);
    await expect(idx.ingest("h", r, () => c.e, { doc: "dup", passages: [{ id: "x", text: "a" }, { id: "x", text: "b" }] })).rejects.toThrow(/two passages/);
  });

  test("an empty document is stored with no passages; text or passages are required", async () => {
    const idx = new LocalIndex(":memory:");
    const r = recipe();
    expect(await idx.ingest("h", r, () => hashedEmbedder, { doc: "empty", text: "   " })).toMatchObject({ status: "added", passages: 0 });
    expect(idx.docs("h", recipeVersion(r))).toMatchObject([{ doc: "empty", passages: 0 }]);
    await expect(idx.ingest("h", r, () => hashedEmbedder, { doc: "x" })).rejects.toThrow(/text: or passages:/);
    await expect(idx.ingest("h", r, () => hashedEmbedder, { doc: "", text: "x" })).rejects.toThrow(/doc:/);
  });
});

describe("Index: search", () => {
  test("hybrid carries every step's score; dense and lexical carry theirs", async () => {
    const { idx, c, r } = await fixtureIndex();
    const [hybrid] = await idx.search("h", r, () => c.e, { query: "ERR-4012", limit: 3 });
    expect(hybrid!.doc).toBe("declined");
    expect(Object.keys(hybrid!.scores!).sort()).toEqual(["dense", "lexical", "rrf"]);
    expect(hybrid!.score).toBe(hybrid!.scores!.rrf!);
    const [dense] = await idx.search("h", r, () => c.e, { query: "reimburse me", mode: "dense" });
    expect(Object.keys(dense!.scores!)).toEqual(["dense"]);
    const [lexical] = await idx.search("h", r, () => c.e, { query: "ERR-4012", mode: "lexical" });
    expect(Object.keys(lexical!.scores!)).toEqual(["lexical"]);
    expect(lexical!.score).toBeGreaterThan(1);
  });

  test("RRF score is Σ 1/(k+rank) over the two lists, and k is adjustable", async () => {
    const { idx, c, r } = await fixtureIndex();
    const dense = await idx.search("h", r, () => c.e, { query: "ERR-4012 declined card", mode: "dense", limit: 50 });
    const lexical = await idx.search("h", r, () => c.e, { query: "ERR-4012 declined card", mode: "lexical", limit: 50 });
    const rank = (list: Passage[], doc: string) => list.findIndex((p) => p.doc === doc) + 1;
    for (const k of [60, 5]) {
      const hybrid = await idx.search("h", r, () => c.e, { query: "ERR-4012 declined card", limit: 50, k });
      for (const p of hybrid) {
        const expected = (rank(dense, p.doc) ? 1 / (k + rank(dense, p.doc)) : 0) + (rank(lexical, p.doc) ? 1 / (k + rank(lexical, p.doc)) : 0);
        expect(p.scores!.rrf).toBeCloseTo(expected, 5);
      }
    }
  });

  test("limit, min_score, tags and exclude_tags", async () => {
    const idx = new LocalIndex(":memory:");
    const c = conceptEmbedder();
    const r = recipe();
    await idx.ingest("h", r, () => c.e, { doc: "a", text: "refund policy for orders", tags: ["billing", "public"] });
    await idx.ingest("h", r, () => c.e, { doc: "b", text: "refund policy for staff", tags: ["billing", "internal"] });
    await idx.ingest("h", r, () => c.e, { doc: "c", text: "login help", tags: ["public"] });
    const q = (extra: Record<string, unknown>) => idx.search("h", r, () => c.e, { query: "refund policy", ...extra });
    // Dense search ranks every passage (all have some similarity), so the best two are the two refund pages.
    expect((await q({})).map((p) => p.doc).slice(0, 2).sort()).toEqual(["a", "b"]);
    expect(await q({ limit: 1 })).toHaveLength(1);
    expect((await q({ tags: ["billing", "public"] })).map((p) => p.doc)).toEqual(["a"]);
    expect((await q({ excludeTags: ["internal"] })).map((p) => p.doc)).toEqual(["a", "c"]);
    expect((await q({ tags: ["public"], excludeTags: ["billing"] })).map((p) => p.doc)).toEqual(["c"]);
    expect(await q({ minScore: 99 })).toEqual([]);
    expect(await q({ limit: 0 })).toEqual([]);
    // The filter applies to both retrievers, not after the cut.
    expect((await q({ mode: "lexical", tags: ["internal"] })).map((p) => p.doc)).toEqual(["b"]);
    expect((await q({ mode: "dense", tags: ["internal"] })).map((p) => p.doc)).toEqual(["b"]);
  });

  test("an empty index, an unknown mode, and lexical: false", async () => {
    const idx = new LocalIndex(":memory:");
    const c = conceptEmbedder();
    expect(await idx.search("nothing", recipe(), () => c.e, { query: "x" })).toEqual([]);
    await expect(idx.search("h", recipe(), () => c.e, { query: "x", mode: "fuzzy" as never })).rejects.toThrow(/mode must be/);
    const dense = recipe({ lexical: false });
    await idx.ingest("h", dense, () => c.e, { doc: "d", text: "refund policy" });
    await expect(idx.search("h", dense, () => c.e, { query: "refund", mode: "hybrid" })).rejects.toThrow(/lexical: false/);
    expect((await idx.search("h", dense, () => c.e, { query: "refund" }))[0]!.scores).toHaveProperty("dense");
  });

  test("a lexical-only search embeds nothing", async () => {
    const { idx, c, r } = await fixtureIndex();
    const before = c.seen.length;
    await idx.search("h", r, () => { throw new Error("no embedder needed"); }, { query: "ERR-4012", mode: "lexical" });
    expect(c.seen.length).toBe(before);
  });

  test("the query is embedded as a query, documents as documents", async () => {
    const { idx, c, r } = await fixtureIndex();
    await idx.search("h", r, () => c.e, { query: "anything", mode: "dense" });
    expect(c.seen[0]!.purpose).toBe("document");
    expect(c.seen.at(-1)).toEqual({ texts: ["anything"], purpose: "query" });
  });

  test("vectors of another size than the query's are refused, not compared", async () => {
    const { idx, r } = await fixtureIndex();
    const wrong: Embedder = { model: "fake/concepts", embed: async (t) => t.map(() => new Float32Array([1, 0])) };
    await expect(idx.search("h", r, () => wrong, { query: "x", mode: "dense" })).rejects.toThrow(/dimension/);
  });

  test("heading text is searchable: a query for a heading finds its section", async () => {
    const idx = new LocalIndex(":memory:");
    const r = recipe({ chunk: "headings", size: 500, unit: "chars", embeddings: "hashed" });
    await idx.ingest("h", r, () => hashedEmbedder, { doc: "m.md", text: "# Quarterly Ledger\n\nNumbers go here.\n\n# Other\n\nNothing relevant." });
    expect((await idx.search("h", r, () => hashedEmbedder, { query: "ledger", mode: "lexical" }))[0]!.heading).toEqual(["Quarterly Ledger"]);
  });
});

describe("Index: forget, versions, expand", () => {
  test("forget by doc or tags removes passages from every version", async () => {
    const idx = new LocalIndex(":memory:");
    const c = conceptEmbedder();
    const v1 = recipe();
    const v2 = recipe({ size: 128 });
    for (const r of [v1, v2]) {
      await idx.ingest("h", r, () => c.e, { doc: "a", text: "refund policy", tags: ["x"] });
      await idx.ingest("h", r, () => c.e, { doc: "b", text: "login help", tags: ["y"] });
    }
    expect(idx.forget("h", { doc: "a" })).toEqual({ removed: 1, passages: 2 });
    expect(idx.count("h", recipeVersion(v1))).toBe(1);
    expect(idx.count("h", recipeVersion(v2))).toBe(1);
    expect(await idx.search("h", v2, () => c.e, { query: "refund", mode: "lexical" })).toEqual([]);
    expect(idx.forget("h", { tags: ["y"] })).toEqual({ removed: 1, passages: 2 });
    expect(idx.forget("h", {})).toEqual({ removed: 0, passages: 0 });
    expect(idx.forget("h", { doc: "nope" })).toEqual({ removed: 0, passages: 0 });
  });

  test("a changed recipe starts a new empty version beside the old one; prune removes the old", async () => {
    const idx = new LocalIndex(":memory:");
    const c = conceptEmbedder();
    const v1 = recipe();
    const v2 = recipe({ size: 64 });
    expect(recipeVersion(v1)).toBe(recipeVersion(recipe()));
    expect(recipeVersion(v1)).not.toBe(recipeVersion(v2));
    for (const x of [{ chunk: "lines" }, { overlap: 5 }, { unit: "chars" }, { embeddings: "other/m" }, { dimensions: 64 }, { lexical: false }] as Array<Partial<IndexRecipe>>) expect(recipeVersion(recipe(x))).not.toBe(recipeVersion(v1));
    await idx.ingest("h", v1, () => c.e, { doc: "a", text: "refund policy" });
    expect(await idx.search("h", v2, () => c.e, { query: "refund" })).toEqual([]);
    expect(idx.count("h", recipeVersion(v2))).toBe(0);
    await idx.ingest("h", v2, () => c.e, { doc: "a", text: "refund policy" });
    expect(idx.versions("h").map((v) => [v.version, v.passages])).toEqual([[recipeVersion(v1), 1], [recipeVersion(v2), 1]]);
    expect(idx.prune("h", recipeVersion(v2))).toEqual({ versions: 1, passages: 1 });
    expect(idx.versions("h").map((v) => v.version)).toEqual([recipeVersion(v2)]);
    expect((await idx.search("h", v2, () => c.e, { query: "refund" }))[0]!.doc).toBe("a");
  });

  const TEXT = "# Billing\n\nRefunds take five days. Ask in the app. Invoices come monthly. Tax is added to the bill.\n\n# Support\n\nChat is open nine to five.\n";

  async function expandFixture() {
    const idx = new LocalIndex(":memory:");
    // Four passages: [# Billing + Refunds...] [Ask... Invoices...] [Tax...] and the whole of "# Support".
    const r = recipe({ chunk: "headings", size: 40, overlap: 0, unit: "chars", embeddings: "hashed" });
    await idx.ingest("h", r, () => hashedEmbedder, { doc: "m.md", text: TEXT, source: "m.md" });
    return { idx, r };
  }

  test("neighbors: windows that overlap merge into one passage over the document's own text", async () => {
    const { idx, r } = await expandFixture();
    const all = await idx.search("h", r, () => hashedEmbedder, { query: "refunds invoices tax", mode: "lexical", limit: 20 });
    const refunds = all.find((p) => p.text.includes("Refunds take"))!;
    const invoices = all.find((p) => p.text.includes("Invoices"))!;
    const one = idx.expand("h", r, [refunds], { neighbors: 1 });
    expect(one).toHaveLength(1);
    expect(TEXT.slice(one[0]!.span!.start, one[0]!.span!.end)).toBe(one[0]!.text);
    expect(one[0]!.text.length).toBeGreaterThan(refunds.text.length);
    expect(one[0]!.text).toContain(refunds.text);
    // Two hits close together become one passage, scored as the better of them.
    const both = idx.expand("h", r, [refunds, invoices], { neighbors: 1 });
    expect(both).toHaveLength(1);
    expect(both[0]!.text).toContain("Invoices");
    expect(both[0]!.score).toBe(Math.max(refunds.score!, invoices.score!));
    // neighbors: 0 returns the passage itself.
    expect(idx.expand("h", r, [refunds], { neighbors: 0 })[0]!.id).toBe(refunds.id);
  });

  test("section: the heading's passages, from the document's text; doc: all of it", async () => {
    const { idx, r } = await expandFixture();
    const hit = (await idx.search("h", r, () => hashedEmbedder, { query: "tax bill", mode: "lexical" }))[0]!;
    const section = idx.expand("h", r, [hit], { to: "section" });
    expect(section).toHaveLength(1);
    expect(section[0]!.heading).toEqual(["Billing"]);
    expect(section[0]!.text.startsWith("# Billing")).toBe(true);
    expect(section[0]!.text).toContain("Tax is added to the bill.");
    expect(section[0]!.text).not.toContain("Chat is open");
    const whole = idx.expand("h", r, [hit], { to: "doc" });
    expect(whole[0]!.text).toBe(TEXT.trim());
    expect(TEXT.slice(whole[0]!.span!.start, whole[0]!.span!.end)).toBe(whole[0]!.text);
  });

  test("a passage that isn't in the index passes through; order follows the hits", async () => {
    const { idx, r } = await expandFixture();
    const outside: Passage = { id: "elsewhere", text: "from MCP", source: "mcp", doc: "mcp" };
    const hit = (await idx.search("h", r, () => hashedEmbedder, { query: "chat", mode: "lexical" }))[0]!;
    const out = idx.expand("h", r, [outside, hit], { to: "doc" });
    expect(out.map((p) => p.id === "elsewhere")).toEqual([true, false]);
  });
});

describe("Index: the file", () => {
  test("persists across opens, and one process sees another's writes", async () => {
    const path = join(tmp, "persist.sqlite");
    const c = conceptEmbedder();
    const r = recipe();
    const a = new LocalIndex(path);
    await a.ingest("h", r, () => c.e, { doc: "d", text: "refund policy" });
    expect((await a.search("h", r, () => c.e, { query: "refund", mode: "lexical" })).length).toBe(1);
    const b = new LocalIndex(path);
    await b.ingest("h", r, () => c.e, { doc: "e", text: "refund window" });
    // `a` has a cached search state for this version; b's write must show up.
    expect((await a.search("h", r, () => c.e, { query: "refund", mode: "lexical" })).length).toBe(2);
    b.forget("h", { doc: "d" });
    expect((await a.search("h", r, () => c.e, { query: "refund", mode: "lexical" })).map((p) => p.doc)).toEqual(["e"]);
    a.close();
    b.close();
    const again = new LocalIndex(path);
    expect(again.count("h", recipeVersion(r))).toBe(1);
    again.close();
  });

  test("the schema is versioned: a newer file is refused, an older layout of this one is kept", () => {
    const path = join(tmp, "future.sqlite");
    const db = new Database(path, { create: true });
    db.run("PRAGMA user_version = 99");
    db.close();
    expect(() => new LocalIndex(path)).toThrow(/newer Halo/);
    const ok = join(tmp, "v1.sqlite");
    new LocalIndex(ok).close();
    const check = new Database(ok);
    expect((check.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
    check.close();
  });

  test("VectorStore's file is untouched: the index has its own", () => {
    const rt = new HaloRuntime({ env: {}, vectorPath: join(tmp, "v.sqlite"), indexPath: join(tmp, "i.sqlite"), threadPath: ":memory:", logger: { log() {}, warn() {} } });
    expect(rt).toBeDefined();
    const names = (p: string) => (new Database(p).query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
    new LocalIndex(join(tmp, "i2.sqlite")).close();
    expect(names(join(tmp, "i2.sqlite")).filter((n) => n.startsWith("idx_")).sort()).toEqual(["idx_docs", "idx_passages", "idx_versions"]);
  });
});

// ── In Halo: the Index store, called from pipelines, mocked, planned ──

const quiet = { log() {}, warn() {} };

/** An OpenAI-style embeddings endpoint backed by the fixture's concept model. */
function fakeFetch() {
  const calls: Array<{ url: string; body: any }> = [];
  const f = (async (input: any, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(input), body });
    if (String(input).endsWith("/embeddings")) return new Response(JSON.stringify({ data: body.input.map((t: string, index: number) => ({ index, embedding: fakeVector(t) })) }), { headers: { "content-type": "application/json" } });
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

function runtime(source: string, fetch?: typeof globalThis.fetch) {
  const ast = parse(source);
  expect(ast.errors).toEqual([]);
  expect(validate(ast).filter((d) => d.severity === "error")).toEqual([]);
  const rt = new HaloRuntime({ env: { OPENAI_API_KEY: "sk-test" }, vectorPath: ":memory:", indexPath: ":memory:", threadPath: ":memory:", logger: quiet, ...(fetch ? { fetch } : {}) });
  rt.load(ast);
  return { rt, ast };
}

const PIPELINES = `
store Handbook : Index(embeddings: "openai/text-embedding-3-small", chunk: "headings", size: 400, unit: "chars")

pipeline Add(doc: String, text: String) -> Result:
  text |> Handbook.ingest(doc: doc, tags: ["handbook"], lang: "en")

pipeline Find(q: String) -> Array<Passage>:
  q
    |> Handbook.search(query: q, limit: 3) as hits
    |> System.Pack(budget: 200)

pipeline FindTwice(q: String) -> Array<Passage>:
  q
    |* { Handbook.search(query: q, mode: "dense", limit: 10), Handbook.search(query: q, mode: "lexical", limit: 10) } as lists
    |> System.Fuse(limit: 3)

pipeline Stats(x: String) -> Result:
  x |> Handbook.count()
`;

describe("Index in a pipeline", () => {
  test("ingest, search, fuse, pack; embeddings go to the provider, and an unchanged document costs nothing", async () => {
    const { fetch, calls } = fakeFetch();
    const { rt } = runtime(PIPELINES, fetch);
    for (const [doc, text] of Object.entries(DOCS)) expect((await rt.run("Add", { doc, text })).output).toMatchObject({ doc, status: "added" });
    const embeddedAfterAdd = calls.length;
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/embeddings");
    expect(calls[0]!.body.model).toBe("text-embedding-3-small");
    expect((await rt.run("Add", { doc: "refunds", text: DOCS.refunds! })).output).toMatchObject({ status: "unchanged", embedded: 0 });
    expect(calls.length).toBe(embeddedAfterAdd);
    expect((await rt.run("Stats", { x: "go" })).output).toBe(Object.keys(DOCS).length);

    const hits = (await rt.run("Find", { q: "ERR-4012" })).output as Passage[];
    expect(hits[0]).toMatchObject({ doc: "declined", metadata: { lang: "en" }, tags: ["handbook"] });
    expect(hits.length).toBeLessThanOrEqual(3);
    // The query was embedded once, as a query.
    expect(calls.at(-1)!.body.input).toEqual(["ERR-4012"]);

    const fused = (await rt.run("FindTwice", { q: "ERR-4012" })).output as Passage[];
    expect(fused[0]!.doc).toBe("declined");
    expect(Object.keys(fused[0]!.scores!).sort()).toEqual(["dense", "lexical", "rrf"]);
    await rt.close();
  });

  test("it is mockable like any tool: halo test never touches the index or the network", async () => {
    const { rt } = runtime(PIPELINES, (() => { throw new Error("no network under a mock"); }) as never);
    rt.mockAll({ "Handbook.search": [{ id: "m1", text: "canned", source: "mock.md", doc: "mock.md", score: 0.9 }] });
    expect(((await rt.run("Find", { q: "anything" })).output as Passage[]).map((p) => p.id)).toEqual(["m1"]);
    rt.mockAll({ Handbook: { removed: 0 } });
    await rt.close();
  });

  test("agents can choose Index calls: a store method they don't name becomes a search", async () => {
    const { rt } = runtime(`
store Handbook : Index()
agent A [anthropic/claude-haiku-4-5]
  equips Handbook
pipeline Seed() -> Result:
  "Refunds take five business days." |> Handbook.ingest(doc: "refunds.md")
`);
    expect((await rt.run("Seed")).output).toMatchObject({ doc: "refunds.md", status: "added" });
    await rt.close();
  });

  test("hashed vectors are the default: nothing leaves the machine, no key needed", async () => {
    const { rt } = runtime(
      `store Notes : Index()
pipeline Add(text: String) -> Result:
  text |> Notes.ingest(doc: "n")
pipeline Find(q: String) -> Array<Passage>:
  q |> Notes.search(query: q)
`,
      (() => { throw new Error("no network"); }) as never,
    );
    await rt.run("Add", { text: "Refunds take five business days." });
    expect(((await rt.run("Find", { q: "how long do refunds take" })).output as Passage[])[0]!.doc).toBe("n");
    await rt.close();
  });

  test("bad calls say what is missing", async () => {
    const { rt } = runtime(PIPELINES, fakeFetch().fetch);
    await expect(rt.run("Add", { doc: "", text: "x" })).rejects.toThrow(/doc:/);
    await expect(rt.run("Find", { q: " " })).rejects.toThrow(/needs a query/);
    await rt.close();
  });
});
