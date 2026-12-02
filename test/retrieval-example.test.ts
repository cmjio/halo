import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, validate } from "../src/parser/index";
import { HaloRuntime, type MockRequest } from "../src/runtime/runtime";
import type { Passage } from "../src/runtime/retrieval/passage";

/** examples/patterns/hybrid-retrieval.halo, end to end: a real (hashed-vector) index and real files, with only the models mocked. */

const tmp = mkdtempSync(join(tmpdir(), "halo-retrieval-example-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const BILLING = `# Billing

## Refunds

Refunds go back to the original payment method within five business days. Ask for one in the app.

## Invoices

Invoices are emailed on the first of each month.
`;
const SUPPORT = `# Support

Chat is open from nine to five. Phone support is for the Pro plan only.
`;
mkdirSync(join(tmp, "handbook"));
writeFileSync(join(tmp, "handbook", "billing.md"), BILLING);
writeFileSync(join(tmp, "handbook", "support.md"), SUPPORT);

const source = readFileSync(`${import.meta.dir}/../examples/patterns/hybrid-retrieval.halo`, "utf8").replace("./handbook", join(tmp, "handbook"));
const quiet = { log() {}, warn() {} };

function runtime(mocks: Record<string, unknown>) {
  const ast = parse(source);
  expect(ast.errors).toEqual([]);
  expect(validate(ast).filter((d) => d.severity === "error")).toEqual([]);
  const rt = new HaloRuntime({ env: {}, vectorPath: ":memory:", indexPath: ":memory:", threadPath: ":memory:", logger: quiet }).load(ast);
  rt.mockAll(mocks as never);
  return rt;
}

/** A stand-in for the re-ranker: scores a passage by the share of the question's words it has. */
const ranker = (best: number) => (r: MockRequest) => {
  const passages = (r.named.passages ?? r.args[0]) as Passage[];
  const words = String(r.named.query).toLowerCase().split(/\W+/).filter((w) => w.length > 2);
  const scored = passages.map((p) => ({ p, s: words.filter((w) => p.text.toLowerCase().includes(w)).length / words.length }));
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, Number(r.named.keep)).map(({ p, s }, i) => ({ ...p, score: i === 0 ? best : s, scores: { ...p.scores, rerank: i === 0 ? best : s } }));
};

test("Ingest indexes files once; Preview shows exact spans", async () => {
  // Handbook and Docs are real here: only the agents and the re-ranker are mocked.
  const rt = runtime({ Ranker: ranker(0.9) });
  const first = await rt.run("Ingest", { path: "billing.md" });
  expect(first.output).toMatchObject({ doc: "billing.md", status: "added" });
  expect((first.output as { passages: number }).passages).toBeGreaterThan(1);
  expect((await rt.run("Ingest", { path: "billing.md" })).output).toMatchObject({ status: "unchanged", embedded: 0 });
  const preview = (await rt.run("Preview", { path: "billing.md" })).output as Passage[];
  expect(preview.length).toBeGreaterThan(1);
  for (const p of preview) expect(BILLING.slice(p.span!.start, p.span!.end)).toBe(p.text);
  expect(preview.map((p) => p.heading?.join(" > "))).toContain("Billing > Refunds");
  await rt.close();
});

test("Ask: three phrasings, both retrievers, fused, re-ranked, and an answer from the passages", async () => {
  const prompts: string[] = [];
  const rt = runtime({
    Rewriter: ["How long do refunds take?", "refund time", "when is my money returned"],
    Ranker: ranker(0.9),
    Support: (r: MockRequest) => (prompts.push(r.prompt!), "About five business days [handbook/billing.md]."),
  });
  await rt.run("Ingest", { path: "billing.md" });
  await rt.run("Ingest", { path: "support.md" });
  const retrieved = (await rt.run("Retrieve", { question: "How long do refunds take?" })).output as Passage[];
  expect(retrieved[0]!.doc).toBe("billing.md");
  expect(retrieved[0]!.text).toContain("five business days");
  expect(retrieved[0]!.scores).toMatchObject({ rrf: expect.any(Number), rerank: 0.9 });
  expect(retrieved.length).toBeLessThanOrEqual(5);
  const answered = await rt.run("Ask", { question: "How long do refunds take?" });
  expect(answered.status).toBe("completed");
  expect(answered.output).toBe("About five business days [handbook/billing.md].");
  expect(prompts[0]).toContain("Question: How long do refunds take?");
  expect(prompts[0]).toContain("five business days");
  await rt.close();
});

test("Ask halts, with no answer, when the best passage scores low", async () => {
  const rt = runtime({ Rewriter: ["a", "b", "c"], Ranker: ranker(0.05), Support: "should not be asked" });
  await rt.run("Ingest", { path: "billing.md" });
  const result = await rt.run("Ask", { question: "How long do refunds take?" });
  expect(result.status).toBe("halted");
  expect(result.output).not.toBe("should not be asked");
  await rt.close();
});
