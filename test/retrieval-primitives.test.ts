import { test, expect, describe } from "bun:test";
import { parse, validate } from "../src/parser/index";
import { HaloRuntime } from "../src/runtime/runtime";
import { chunkText } from "../src/runtime/retrieval/chunk";
import { Bm25, lexicalTokens } from "../src/runtime/retrieval/bm25";
import { fuse, pack, rescore } from "../src/runtime/retrieval/fusion";
import { toPassage, type Passage } from "../src/runtime/retrieval/passage";
import { LOCAL_PROVIDERS } from "../src/runtime/providers/index";
import type { ToolCall, ToolServices } from "../src/runtime/tools";

const HANDBOOK = `# Handbook

Welcome to Acme. This handbook covers billing and support.

## Billing

### Refunds

Refunds go back to the original payment method within five business days. Dr. Smith approves refunds over $500. Ask for one in the app.

### Invoices

Invoices are emailed on the first of each month. See Fig. 3 for the layout.

- Download a PDF from Settings.
- Forward it to your accountant.

## Support

Chat is open 9-5. Phone support is available on the Pro plan only!

\`\`\`
# not a heading, it is code
\`\`\`
`;

/** Every passage's text is the exact slice of the source its span names. */
function expectSpansExact(text: string, passages: Passage[]) {
  for (const p of passages) {
    expect(p.span).toBeDefined();
    expect(text.slice(p.span!.start, p.span!.end)).toBe(p.text);
    expect(p.text).toBe(p.text.trim());
    expect(p.text.length).toBeGreaterThan(0);
  }
}

describe("chunkText", () => {
  test("every strategy returns exact spans", () => {
    for (const by of ["tokens", "sentences", "headings", "lines"] as const) {
      for (const [size, overlap] of [[10, 0], [25, 5], [60, 20], [200, 0]] as const) {
        const out = chunkText(HANDBOOK, { by, size, overlap, unit: "chars", source: "handbook.md" });
        expect(out.length).toBeGreaterThan(0);
        expectSpansExact(HANDBOOK, out);
        for (const p of out) {
          // Never over the limit unless a single indivisible piece is (a heading line is whole in headings mode only under size).
          expect(p.text.length).toBeLessThanOrEqual(Math.max(size, 0) || 1);
        }
      }
    }
  });

  test("spans stay exact on CRLF text, emoji and long words", () => {
    const text = "First line.\r\nSecond line with an emoji \u{1F600}\u{1F600}\u{1F600} inside.\r\n\r\nAveryveryveryverylongwordwithoutanyspaceshere and more.\r\n";
    for (const by of ["tokens", "sentences", "lines"] as const) {
      const out = chunkText(text, { by, size: 12, unit: "chars" });
      expectSpansExact(text, out);
      for (const p of out) expect(/[\uD800-\uDBFF]$/.test(p.text) || /^[\uDC00-\uDFFF]/.test(p.text)).toBe(false);
    }
  });

  test("windows advance, and overlap never exceeds what was asked", () => {
    const text = Array.from({ length: 60 }, (_, i) => `w${i}`).join(" ");
    const out = chunkText(text, { by: "tokens", size: 10, overlap: 3, unit: "chars" });
    for (let i = 1; i < out.length; i++) {
      const prev = out[i - 1]!.span!;
      const cur = out[i]!.span!;
      expect(cur.start).toBeGreaterThan(prev.start);
      expect(cur.end).toBeGreaterThan(prev.end);
      expect(Math.max(0, prev.end - cur.start)).toBeLessThanOrEqual(3);
    }
    // Every word is somewhere.
    const covered = new Set(out.flatMap((p) => p.text.split(/\s+/)));
    for (let i = 0; i < 60; i++) expect(covered.has(`w${i}`)).toBe(true);
  });

  test("overlap carries whole words into the next window", () => {
    const out = chunkText("aaa bbb ccc ddd eee fff", { by: "tokens", size: 11, overlap: 7, unit: "chars" });
    expect(out.map((p) => p.text)).toEqual(["aaa bbb ccc", "bbb ccc ddd", "ccc ddd eee", "ddd eee fff"]);
  });

  test("sentences: abbreviations and decimals don't end one", () => {
    const text = "Dr. Smith paid $3.50 for it. It was fine! Really?";
    const out = chunkText(text, { by: "sentences", size: 200, unit: "chars" });
    expect(out.map((p) => p.text)).toEqual([text]);
  });

  test("sentence atoms are not cut when they fit", () => {
    const text = "Dr. Smith paid $3.50 for it. It was fine! Really?";
    expect(chunkText(text, { by: "sentences", size: 30, unit: "chars" }).map((p) => p.text)).toEqual(["Dr. Smith paid $3.50 for it.", "It was fine! Really?"]);
    // A newline before a list marker ends a sentence, and so does a blank line; "e.g." doesn't.
    expect(chunkText("- one\n- two\n\nSee e.g. this. Done.", { by: "sentences", size: 14, unit: "chars" }).map((p) => p.text)).toEqual(["- one\n- two", "See e.g. this.", "Done."]);
    expect(chunkText("- one\n- two", { by: "sentences", size: 5, unit: "chars" }).map((p) => p.text)).toEqual(["- one", "- two"]);
  });

  test("headings: sections, heading paths, and code fences", () => {
    const out = chunkText(HANDBOOK, { by: "headings", size: 1000, unit: "chars", source: "handbook.md" });
    expectSpansExact(HANDBOOK, out);
    const paths = out.map((p) => (p.heading ?? []).join(" > "));
    // "# Handbook" has body text, "## Billing" has none (so it isn't a passage), and the fenced "#" line is not a heading.
    expect(paths).toEqual(["Handbook", "Handbook > Billing > Refunds", "Handbook > Billing > Invoices", "Handbook > Support"]);
    expect(out[1]!.text.startsWith("### Refunds")).toBe(true);
    expect(out[3]!.text).toContain("# not a heading, it is code");
  });

  test("headings: a section over size is split by sentences, the first part keeps its heading line", () => {
    const out = chunkText(HANDBOOK, { by: "headings", size: 60, unit: "chars" });
    expectSpansExact(HANDBOOK, out);
    const refunds = out.filter((p) => p.heading?.join(">") === "Handbook>Billing>Refunds");
    expect(refunds.length).toBeGreaterThan(1);
    expect(refunds[0]!.text.startsWith("### Refunds")).toBe(true);
    expect(refunds[1]!.text.startsWith("###")).toBe(false);
    for (const p of out) expect(p.text.length).toBeLessThanOrEqual(60);
  });

  test("lines pack whole lines", () => {
    const out = chunkText("alpha\nbeta\n\ngamma\ndelta", { by: "lines", size: 12, unit: "chars" }).map((p) => p.text);
    expect(out).toEqual(["alpha\nbeta", "gamma\ndelta"]);
  });

  test("ids are stable, and differ by version and doc", () => {
    const a = chunkText(HANDBOOK, { by: "headings", size: 1000, unit: "chars", doc: "d" });
    const b = chunkText(HANDBOOK, { by: "headings", size: 1000, unit: "chars", doc: "d" });
    const c = chunkText(HANDBOOK, { by: "headings", size: 1000, unit: "chars", doc: "d", version: "v2" });
    const d = chunkText(HANDBOOK, { by: "headings", size: 1000, unit: "chars", doc: "e" });
    expect(a.map((p) => p.id)).toEqual(b.map((p) => p.id));
    expect(a[0]!.id).not.toBe(c[0]!.id);
    expect(a[0]!.id).not.toBe(d[0]!.id);
    expect(new Set(a.map((p) => p.id)).size).toBe(a.length);
  });

  test("empty text, and bad options", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("   \n\n ", { by: "sentences" })).toEqual([]);
    expect(() => chunkText("x", { size: 0 })).toThrow(/size/);
    expect(() => chunkText("x", { size: 5, overlap: 5 })).toThrow(/overlap/);
    expect(() => chunkText("x", { by: "pages" as never })).toThrow(/by must be/);
    expect(() => chunkText("x".repeat(100_001), { by: "tokens", size: 1, unit: "chars" })).toThrow(/too small/);
  });

  test("tokens are estimated as four characters", () => {
    const text = Array.from({ length: 100 }, () => "word").join(" ");
    const out = chunkText(text, { by: "tokens", size: 5 });
    for (const p of out) expect(p.text.length).toBeLessThanOrEqual(20);
    expect(out.length).toBeGreaterThan(10);
  });

  test("fuzz: random text, every strategy and size: exact spans, within size, in order, nothing lost", () => {
    let seed = 12345;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
    const bits = ["alpha", "beta", "gamma", "Dr.", "e.g.", "3.5", "end.", "Why?", "yes!", "\n", "\n\n", "# Title", "## Sub", "- item", "1) step", "\u{1F600}", "x".repeat(30), "\r\n", "```", "  "];
    for (let round = 0; round < 60; round++) {
      const text = Array.from({ length: 5 + rnd(80) }, () => bits[rnd(bits.length)]!).join(rnd(3) ? " " : "");
      for (const by of ["tokens", "sentences", "headings", "lines"] as const) {
        const size = 5 + rnd(60);
        const overlap = rnd(size);
        const out = chunkText(text, { by, size, overlap, unit: "chars" });
        expectSpansExact(text, out);
        for (const p of out) expect(p.text.length).toBeLessThanOrEqual(size);
        for (let i = 1; i < out.length; i++) expect(out[i]!.span!.start).toBeGreaterThanOrEqual(out[i - 1]!.span!.start);
        // Every non-space character of the text is inside some passage (headings-only sections aside).
        if (by !== "headings") {
          const covered = new Uint8Array(text.length);
          for (const p of out) covered.fill(1, p.span!.start, p.span!.end);
          for (let i = 0; i < text.length; i++) if (/\S/.test(text[i]!)) expect([by, round, i, covered[i]]).toEqual([by, round, i, 1]);
        }
      }
    }
  });

  test("copies tags and metadata onto each passage", () => {
    const out = chunkText("one two three", { by: "tokens", tags: ["faq"], metadata: { lang: "en" }, source: "a.md" });
    expect(out[0]).toMatchObject({ tags: ["faq"], metadata: { lang: "en" }, source: "a.md", doc: "a.md" });
  });
});

describe("BM25", () => {
  const docs = ["refund policy for annual plans", "error ERR-4012 when the card is declined", "how to reset your password", "refunds and refunded orders; refund refund refund"];
  const bm = new Bm25(docs.map(lexicalTokens));

  test("tokens: codes split, plurals fold, one letter dropped, digits kept", () => {
    expect(lexicalTokens("ERR-4012 refunds, Policies & a taxes step 2")).toEqual(["err", "4012", "refund", "policy", "tax", "step", "2"]);
  });

  test("ranks by term frequency and rarity, deterministically", () => {
    const hits = bm.search(lexicalTokens("refund"), 10);
    expect(hits.map((h) => h.row)).toEqual([3, 0]);
    expect(bm.search(lexicalTokens("ERR-4012"), 10)[0]!.row).toBe(1);
    expect(bm.search(lexicalTokens("nothing matches this"), 10)).toEqual([]);
    expect(bm.search(lexicalTokens("refund"), 10)).toEqual(hits);
  });

  test("a rare term outweighs a common one, and length is normalised", () => {
    const b = new Bm25([["the", "cat", "the", "dog"], ["the", "zebra"], ["the", "the", "the", "the", "the", "the", "zebra"]]);
    const hits = b.search(["the", "zebra"], 3);
    expect(hits[0]!.row).toBe(1);
  });

  test("allow filters, limit cuts, empty index is empty", () => {
    expect(bm.search(lexicalTokens("refund"), 10, (r) => r !== 3).map((h) => h.row)).toEqual([0]);
    expect(bm.search(lexicalTokens("refund"), 1)).toHaveLength(1);
    expect(new Bm25([]).search(["x"], 5)).toEqual([]);
  });

  test("IDF is never negative: a term in every document still scores", () => {
    const b = new Bm25([["a1", "x"], ["a1", "y"]]);
    expect(b.search(["a1"], 5).every((h) => h.score > 0)).toBe(true);
  });
});

const P = (id: string, extra: Partial<Passage> = {}): Passage => ({ id, text: `text of ${id}`, source: `${id}.md`, doc: `${id}.md`, ...extra });

describe("toPassage", () => {
  test("coerces a string, a VectorStore-style hit, and keeps a given id", () => {
    expect(toPassage("hello")).toMatchObject({ text: "hello", source: "", doc: "" });
    const hit = toPassage({ id: 7, content: "stored note", metadata: { source: "kb" }, score: 0.5 });
    expect(hit).toMatchObject({ text: "stored note", source: "kb", doc: "kb", score: 0.5 });
    expect(typeof hit.id).toBe("string");
    expect(toPassage({ id: "keep", text: "t" }).id).toBe("keep");
    expect(toPassage({ text: "same", source: "a" }).id).toBe(toPassage({ text: "same", source: "a" }).id);
    expect(toPassage({ text: "same", source: "a" }).id).not.toBe(toPassage({ text: "same", source: "b" }).id);
  });

  test("refuses what has no text", () => {
    expect(() => toPassage({ source: "x" }, "hits[0]")).toThrow(/hits\[0\]: no text/);
    expect(() => toPassage(7)).toThrow();
    expect(() => toPassage(null)).toThrow();
  });
});

describe("fuse", () => {
  const A = [P("a"), P("b"), P("c")];
  const B = [P("c"), P("a"), P("d")];

  test("reciprocal rank fusion: Σ 1/(k+rank), de-duplicated by id", () => {
    const out = fuse([A, B]);
    // a: 1/61 + 1/62, c: 1/63 + 1/61, b: 1/62, d: 1/63
    expect(out.map((p) => p.id)).toEqual(["a", "c", "b", "d"]);
    expect(out[0]!.score).toBeCloseTo(1 / 61 + 1 / 62, 6);
    expect(out[1]!.score).toBeCloseTo(1 / 63 + 1 / 61, 6);
    expect(out[0]!.scores).toEqual({ rrf: out[0]!.score! });
  });

  test("k changes how much rank matters", () => {
    const out = fuse([[P("x"), P("y")], [P("y")]], { k: 0 });
    // k=0: x = 1, y = 1/2 + 1 → y first.
    expect(out.map((p) => p.id)).toEqual(["y", "x"]);
  });

  test("keeps each step's own scores, taking the best when the lists disagree", () => {
    const out = fuse([[P("a", { scores: { dense: 0.9 } })], [P("a", { scores: { dense: 0.4, lexical: 7 } })]]);
    expect(out[0]!.scores).toMatchObject({ dense: 0.9, lexical: 7 });
  });

  test("ties keep first-seen order; a repeat inside one list counts once", () => {
    const out = fuse([[P("a"), P("a"), P("b")], [P("b"), P("a")]]);
    // a: 1/61 + 1/62 ; b: 1/62 + 1/61 (b's repeat? b is rank 3 in list one → 1/63).
    expect(out.map((p) => p.id)).toEqual(["a", "b"]);
    const tie = fuse([[P("x")], [P("y")]]);
    expect(tie.map((p) => p.id)).toEqual(["x", "y"]);
  });

  test("max keeps each passage's best score", () => {
    const out = fuse([[P("a", { score: 0.2 }), P("b", { score: 0.9 })], [P("a", { score: 0.5 })]], { method: "max" });
    expect(out.map((p) => [p.id, p.score])).toEqual([["b", 0.9], ["a", 0.5]]);
    expect(() => fuse([[P("a")]], { method: "max" })).toThrow(/needs scored/);
  });

  test("a single list is only de-duplicated; limit cuts; bad input is refused", () => {
    expect(fuse([P("a"), P("a"), P("b")]).map((p) => p.id)).toEqual(["a", "b"]);
    expect(fuse([A, B], { limit: 2 })).toHaveLength(2);
    expect(fuse([])).toEqual([]);
    expect(fuse(undefined)).toEqual([]);
    expect(() => fuse([A, P("x")])).toThrow(/mixes/);
    expect(() => fuse("nope")).toThrow(/list/);
    expect(() => fuse([A], { method: "avg" as never })).toThrow(/method/);
  });

  test("does not change its input", () => {
    const input = [[P("a")], [P("a")]];
    const before = JSON.stringify(input);
    fuse(input);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe("pack", () => {
  const big = P("big", { text: "x".repeat(400) }); // 100 tokens
  const s1 = P("s1", { text: "y".repeat(40), source: "b.md", span: { start: 50, end: 90 } }); // 10
  const s2 = P("s2", { text: "z".repeat(40), source: "a.md", span: { start: 10, end: 50 } });
  const s3 = P("s3", { text: "w".repeat(40), source: "a.md", span: { start: 0, end: 40 } });

  test("keeps passages while they fit; a too-big one is skipped, smaller later ones still fit", () => {
    expect(pack([big, s1, s2], { budget: 25 }).map((p) => p.id)).toEqual(["s1", "s2"]);
    expect(pack([s1, s2, s3], { budget: 20 }).map((p) => p.id)).toEqual(["s1", "s2"]);
    expect(pack([s1], { budget: 0 })).toEqual([]);
  });

  test("order: source puts the kept ones in document order", () => {
    expect(pack([s1, s2, s3], { budget: 100, order: "source" }).map((p) => p.id)).toEqual(["s3", "s2", "s1"]);
  });

  test("unit chars", () => {
    expect(pack([s1, s2, s3], { budget: 80, unit: "chars" }).map((p) => p.id)).toEqual(["s1", "s2"]);
  });

  test("needs a budget", () => {
    expect(() => pack([s1], {} as never)).toThrow(/budget/);
    expect(() => pack([s1], { budget: 5, order: "x" as never })).toThrow(/order/);
  });
});

describe("rescore", () => {
  const list = [P("a", { score: 0.9 }), P("b"), P("c")];

  test("a list of numbers aligns with the passages; sorted, scored under scores.rerank", () => {
    const out = rescore(list, [0.1, 0.8, 0.5]);
    expect(out.map((p) => p.id)).toEqual(["b", "c", "a"]);
    expect(out[0]).toMatchObject({ score: 0.8, scores: { rerank: 0.8 } });
    expect(out[2]!.scores).toEqual({ rerank: 0.1 });
  });

  test("keep, and a name", () => {
    const out = rescore(list, [0.1, 0.8, 0.5], { keep: 2, name: "judge" });
    expect(out.map((p) => p.id)).toEqual(["b", "c"]);
    expect(out[0]!.scores).toEqual({ judge: 0.8 });
  });

  test("{ id, score } and { index, score } forms; unmentioned passages are dropped", () => {
    expect(rescore(list, [{ id: "c", score: 2 }, { id: "a", score: 1 }]).map((p) => p.id)).toEqual(["c", "a"]);
    expect(rescore(list, [{ index: 1, relevance_score: 0.3 }, { index: 0, relevance_score: 0.7 }]).map((p) => p.id)).toEqual(["a", "b"]);
  });

  test("keeps earlier scores beside the new one", () => {
    const out = rescore([P("a", { scores: { rrf: 0.03 } })], [0.5]);
    expect(out[0]!.scores).toEqual({ rrf: 0.03, rerank: 0.5 });
  });

  test("refuses scores that don't line up", () => {
    expect(() => rescore(list, [1, 2])).toThrow(/2 scores for 3 passages/);
    expect(() => rescore(list, [{ id: "zzz", score: 1 }])).toThrow(/isn't among/);
    expect(() => rescore(list, [{ score: 1 }])).toThrow(/needs an id/);
    expect(() => rescore(list, [{ id: "a" }])).toThrow(/numeric score/);
    expect(() => rescore(list, "nope")).toThrow(/needs scores/);
  });
});

// ── In a pipeline: System.Fuse / Pack / Rescore, the Passage type, Documents.chunk ──

const quiet = { log() {}, warn() {} };
async function run(source: string, pipeline: string, args: Record<string, unknown> = {}, mocks: Record<string, unknown> = {}) {
  const ast = parse(source);
  expect(ast.errors).toEqual([]);
  expect(validate(ast).filter((d) => d.severity === "error")).toEqual([]);
  const rt = new HaloRuntime({ env: {}, vectorPath: ":memory:", threadPath: ":memory:", logger: quiet });
  rt.load(ast).mockAll(mocks as never);
  return rt.run(pipeline, args);
}

describe("System.Fuse, Pack and Rescore in a pipeline", () => {
  const lists = [[P("a"), P("b")], [P("b"), P("c")]];

  test("fuse a fan-out's lists, then pack", async () => {
    const result = await run(
      `store S : VectorStore(namespace: "s")
pipeline Q(q: String) -> Array<Passage>:
  q
    |* { S.search(query: "one"), S.search(query: "two") } as lists
    |> System.Fuse(method: "rrf", k: 10)
    |> System.Pack(budget: 100)
`,
      "Q",
      { q: "x" },
      { "S.search": (r: { named: { query?: string } }) => (r.named.query === "one" ? lists[0] : lists[1]) },
    );
    expect((result.output as Passage[]).map((p) => p.id)).toEqual(["b", "a", "c"]);
  });

  test("rescore applies a judge's scores", async () => {
    const result = await run(
      `agent Judge [anthropic/claude-haiku-4-5]
  system "Score each passage 0 to 1 for the question. Answer a JSON list of numbers."
store S : VectorStore(namespace: "s")
pipeline Q(q: String) -> Array<Passage>:
  q
    |> S.search(query: q) as hits
    |> Judge.score(context.data.hits) as grades
    |> System.Rescore(context.data.hits, scores: context.data.grades, keep: 2)
`,
      "Q",
      { q: "x" },
      { "S.search": [P("a"), P("b"), P("c")], Judge: "[0.2, 0.9, 0.5]" },
    );
    expect((result.output as Passage[]).map((p) => [p.id, p.score])).toEqual([["b", 0.9], ["c", 0.5]]);
  });

  test("validate: Pack needs a budget, Rescore needs scores", () => {
    const ast = parse(`pipeline Q(q: String) -> Array<Passage>:
  q |> System.Pack()

pipeline R(q: String) -> Array<Passage>:
  q |> System.Rescore()
`);
    const errors = validate(ast).filter((d) => d.severity === "error").map((d) => d.message);
    expect(errors.some((m) => m.includes("System.Pack needs a budget"))).toBe(true);
    expect(errors.some((m) => m.includes("System.Rescore needs scores"))).toBe(true);
  });

  test("Passage is a built-in type: no warning, and a wrong shape fails", async () => {
    const src = `pipeline Q(x: Array) -> Array<Passage>:
  x |> System.Value(context.input.x)
`;
    expect(validate(parse(src)).filter((d) => /Passage/.test(d.message))).toEqual([]);
    const ok = await run(`pipeline Q(x: Array) -> Array<Passage>:\n  x |> System.Fuse()\n`, "Q", { x: [P("a")] });
    expect((ok.output as Passage[])[0]!.id).toBe("a");
    await expect(run(`pipeline Q(x: Array) -> Array<Passage>:\n  x |> System.Value(context.input.x)\n`, "Q", { x: [{ id: 1 }] })).rejects.toThrow(/Passage/);
  });
});

describe("Documents.chunk", () => {
  const call = (named: Record<string, unknown>, positional: unknown[] = []): ToolCall => ({
    tool: { name: "Docs", provider: "Documents", args: [], namedArgs: {}, argList: [] },
    method: "chunk",
    positional,
    named,
    config: () => undefined,
    viaAgent: false,
    signal: new AbortController().signal,
  });
  const services = {} as ToolServices;

  test("chunks text, with spans and the source", async () => {
    const out = (await LOCAL_PROVIDERS.Documents!(call({ text: HANDBOOK, by: "headings", size: 1000, unit: "chars", source: "handbook.md" }), services)) as Passage[];
    expectSpansExact(HANDBOOK, out);
    expect(out[0]).toMatchObject({ source: "handbook.md", doc: "handbook.md", heading: ["Handbook"] });
  });

  test("takes what extract returns, and its source", async () => {
    const out = (await LOCAL_PROVIDERS.Documents!(call({ by: "lines", size: 100, unit: "chars" }, [{ source: "notes.txt", type: "text", text: "one\ntwo\nthree" }]), services)) as Passage[];
    expect(out.map((p) => p.text)).toEqual(["one\ntwo\nthree"]);
    expect(out[0]!.source).toBe("notes.txt");
  });

  test("refuses a call with no text, and bad settings", async () => {
    await expect(LOCAL_PROVIDERS.Documents!(call({}), services)).rejects.toThrow(/needs text/);
    await expect(LOCAL_PROVIDERS.Documents!(call({ text: "x", size: "big" }), services)).rejects.toThrow(/size must be a number/);
    await expect(LOCAL_PROVIDERS.Documents!(call({ text: "x", by: "pages" }), services)).rejects.toThrow(/by must be/);
  });
});
