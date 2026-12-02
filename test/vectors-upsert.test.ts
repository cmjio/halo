import { test, expect, describe, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../src/parser/index";
import { HaloRuntime } from "../src/runtime/runtime";
import { LocalVectorStore } from "../src/runtime/vectors";
import { BUILTIN_PROVIDERS } from "../src/runtime/tools";

const tmp = mkdtempSync(join(tmpdir(), "halo-upsert-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("VectorStore upsert with key:", () => {
  test("replaces the entry with that key, in one namespace only", () => {
    const store = new LocalVectorStore(":memory:");
    const a = store.upsert("n", "faq-1", "refunds take five days", ["faq"], { source: "docs" });
    expect(a.replaced).toBe(0);
    const b = store.upsert("n", "faq-1", "refunds take seven days", ["faq"]);
    expect(b.replaced).toBe(1);
    expect(b.id).not.toBe(a.id);
    store.upsert("other", "faq-1", "another namespace keeps its own", []);
    expect(store.count("n")).toBe(1);
    expect(store.count("other")).toBe(1);
    expect(store.search("n", "refunds").map((h) => h.content)).toEqual(["refunds take seven days"]);
  });

  test("a search before and after sees the replacement (the cached index follows)", () => {
    const store = new LocalVectorStore(":memory:");
    store.upsert("n", "k", "alpha text", []);
    store.insert("n", "beta text", []);
    expect(store.search("n", "alpha").map((h) => h.content)[0]).toBe("alpha text");
    store.upsert("n", "k", "gamma text", []);
    const after = store.search("n", "alpha gamma").map((h) => h.content);
    expect(after).toContain("gamma text");
    expect(after).not.toContain("alpha text");
  });

  test("dense namespaces too, and a model mismatch changes nothing", () => {
    const store = new LocalVectorStore(":memory:");
    const v = (x: number[]) => ({ model: "m", vector: Float32Array.from(x) });
    store.upsert("n", "k", "one", [], {}, v([1, 0]));
    store.upsert("n", "k", "two", [], {}, v([0, 1]));
    expect(store.count("n")).toBe(1);
    expect(store.search("n", "x", {}, v([0, 1]))[0]!.content).toBe("two");
    expect(() => store.upsert("n", "k", "bad", [], {}, { model: "other", vector: Float32Array.from([1, 0]) })).toThrow(/holds m embeddings/);
    expect(store.count("n")).toBe(1);
  });

  test("insert never replaces, and an older file (no key column) opens and gains one", () => {
    const path = join(tmp, "old.sqlite");
    const old = new Database(path, { create: true });
    old.run("CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, namespace TEXT NOT NULL, content TEXT NOT NULL, tags TEXT NOT NULL, metadata TEXT NOT NULL, embedding BLOB NOT NULL, created_at TEXT NOT NULL)");
    old.close();
    const store = new LocalVectorStore(path);
    store.insert("n", "first", [], { key: "k" });
    store.insert("n", "second", [], { key: "k" });
    expect(store.count("n")).toBe(2);
    store.upsert("n", "k", "third", []);
    // Entries made before upsert had keys have none to match, so they stay.
    expect(store.count("n")).toBe(3);
    store.upsert("n", "k", "fourth", []);
    expect(store.count("n")).toBe(3);
    store.close();
  });
});

describe("VectorStore.upsert in a pipeline", () => {
  const run = async (src: string, pipeline: string, args: Record<string, unknown> = {}) => {
    const ast = parse(src);
    expect(ast.errors).toEqual([]);
    const rt = new HaloRuntime({ env: {}, vectorPath: ":memory:", threadPath: ":memory:", logger: { log() {}, warn() {} } }).load(ast);
    try {
      return await rt.run(pipeline, args);
    } finally {
      await rt.close();
    }
  };

  const SRC = `store Notes : VectorStore(namespace: "n")
pipeline Keyed(a: String) -> Result:
  a
    |> Notes.upsert(key: "k", source: "t") as first
    |> Notes.upsert(key: "k", source: "t") as second
    |> Notes.count()

pipeline Unkeyed(a: String) -> Result:
  a
    |> Notes.upsert()
    |> Notes.upsert()
    |> Notes.count()

pipeline Result1(a: String) -> Result:
  a |> Notes.upsert(key: "k", source: "t")
`;

  test("with key: replaces; without one it still adds, as it always did", async () => {
    expect((await run(SRC, "Keyed", { a: "x" })).output).toBe(1);
    expect((await run(SRC, "Unkeyed", { a: "x" })).output).toBe(2);
  });

  test("the entry reports what it replaced, and keeps its key in the metadata as before", async () => {
    expect((await run(SRC, "Result1", { a: "x" })).output).toMatchObject({ stored: true, replaced: 0, metadata: { key: "k", source: "t" } });
  });

  test("a backend without upsert (Postgres, for now) adds, as before", async () => {
    const added: unknown[][] = [];
    const store = { insert: (...args: unknown[]) => (added.push(args), { id: added.length, content: args[1], tags: [], metadata: args[3], createdAt: "now" }), search: () => [], delete: () => 0, count: () => 0 };
    const call = {
      tool: { name: "Notes", provider: "VectorStore", args: [], namedArgs: {}, argList: [] },
      method: "upsert",
      positional: ["text"],
      named: { key: "a" },
      config: () => undefined,
      viaAgent: false,
      signal: new AbortController().signal,
    };
    const out = await BUILTIN_PROVIDERS.VectorStore!(call as never, { fetch, vectors: () => store, sql: () => { throw new Error("unused"); } } as never);
    expect(out).toMatchObject({ stored: true, metadata: { key: "a" } });
    expect(added).toHaveLength(1);
  });
});
