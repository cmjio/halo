// Best of N beyond code: System.Item, Data.diff_text, and the writing and frames examples.
import { test, expect, describe, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse, validate } from "../src/parser/index";
import { plan } from "../src/plan";
import { DiffTooLarge, lineDiff, unifiedDiff } from "../src/diff";
import { HaloRuntime, type MockRequest, type RuntimeConfig } from "../src/runtime/runtime";

const root = resolve(`${import.meta.dir}/..`);
const tmp = mkdtempSync(join(tmpdir(), "halo-bon-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const quiet = { log() {}, warn() {} };

function rt(src: string, mocks: Record<string, unknown> = {}, config: RuntimeConfig = {}) {
  const ast = parse(src);
  expect(ast.errors).toEqual([]);
  return new HaloRuntime({ env: {}, vectorPath: ":memory:", threadPath: ":memory:", checkpointDir: tmp, logger: quiet, ...config }).load(ast).mockAll(mocks);
}

const errors = (src: string) =>
  validate(parse(src))
    .filter((d) => d.severity === "error")
    .map((d) => d.message);

describe("System.Item", () => {
  const item = (call: string, args: Record<string, unknown> = {}) => rt(`pipeline S(xs: List, n: Result) -> Result:\n  xs |> ${call}`).execute("S", { xs: ["a", "b", "c"], n: 1, ...args });

  test("takes item n of a list, by index: or a second positional argument", async () => {
    expect(await item(`System.Item(xs, index: n)`)).toBe("b");
    expect(await item(`System.Item(xs, 2)`)).toBe("c");
    expect(await item(`System.Item(context.input.xs, index: 0)`)).toBe("a");
  });

  test("with only index:, it takes from the flowing value", async () => {
    expect(await item(`System.Item(index: n)`)).toBe("b");
  });

  test("a whole number written as text counts (models and buttons send those)", async () => {
    expect(await item(`System.Item(xs, index: n)`, { n: "2" })).toBe("c");
    expect(await item(`System.Item(xs, index: n)`, { n: " 0 " })).toBe("a");
  });

  test("anything but an index in range stops the run, naming the index and the list's length", async () => {
    await expect(item(`System.Item(xs, index: n)`, { n: 3 })).rejects.toThrow("System.Item: index 3 is past the end of the list, which has 3 items (0 to 2)");
    await expect(item(`System.Item(xs, index: n)`, { n: -1 })).rejects.toThrow("System.Item needs a whole-number index from 0 to 2, got -1");
    await expect(item(`System.Item(xs, index: n)`, { n: 1.5 })).rejects.toThrow("got 1.5");
    await expect(item(`System.Item(xs, index: n)`, { n: "first" })).rejects.toThrow("got first");
    await expect(item(`System.Item(xs, index: n)`, { n: { approved: true } })).rejects.toThrow("System.Item needs a whole-number index");
    // An index: that resolves to nothing is a bad index, not a missing argument.
    await expect(item(`System.Item(xs, index: context.data.best.index)`)).rejects.toThrow("got nothing");
  });

  test("a list is required, and an empty one has no items", async () => {
    await expect(item(`System.Item(n, index: 0)`)).rejects.toThrow("System.Item takes an item from a list, but got number (1)");
    await expect(item(`System.Item(xs, index: 0)`, { xs: [] })).rejects.toThrow("System.Item: the list is empty, so it has no item 0");
    await expect(item(`System.Item(context.data.nothing, index: 0)`)).rejects.toThrow("but got nothing");
  });

  test("halo validate checks what it can see", () => {
    const src = (call: string) => `pipeline S(xs: List, n: Result) -> Result:\n  xs |> ${call}`;
    expect(errors(src(`System.Item(xs)`))).toEqual(['Pipeline "S": System.Item needs an index, e.g. System.Item(context.data.attempts, index: context.data.best.index)']);
    expect(errors(src(`System.Item(index: -1)`))[0]).toContain("System.Item's index must be a whole number from 0, got -1");
    expect(errors(src(`System.Item(xs, index: "first")`))[0]).toContain("System.Item's index must be a whole number from 0");
    expect(errors(src(`System.Item(xs, index: 1.5)`))[0]).toContain("must be a whole number");
    expect(errors(src(`System.Item(["a", "b"], 2)`))[0]).toContain("System.Item's index 2 is past the end of the list, which has 2 items");
    for (const ok of [`System.Item(xs, index: n)`, `System.Item(xs, 0)`, `System.Item(xs, index: "1")`, `System.Item(["a", "b"], 1)`, `System.Item(index: context.data.best.index)`]) expect(errors(src(ok))).toEqual([]);
  });
});

describe("Data.diff_text", () => {
  const diff = (args: string, input: Record<string, unknown>) => rt(`tool Rows : Data()\npipeline S(a: Result, b: Result) -> Result:\n  a |> Rows.diff_text(${args})`).execute("S", input);

  test("a unified diff of two texts, with lines added and removed", async () => {
    expect(await diff(`before: a, after: b`, { a: "one\ntwo\nthree\n", b: "one\n2\nthree\n" })).toEqual({
      changed: true,
      added: 1,
      removed: 1,
      patch: "--- before\n+++ after\n@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n",
    });
    expect(await diff(`before: a, after: b`, { a: "same", b: "same" })).toEqual({ changed: false, added: 0, removed: 0, patch: "" });
  });

  test("context_lines sets the unchanged lines shown around a change", async () => {
    const r = (await diff(`before: a, after: b, context_lines: 0`, { a: "1\n2\n3\n", b: "1\nX\n3\n" })) as { patch: string };
    expect(r.patch).toBe("--- before\n+++ after\n@@ -2,1 +2,1 @@\n-2\n+X\n");
  });

  test("values that aren't text compare as JSON with sorted keys, so key order is not a change", async () => {
    expect(await diff(`before: a, after: b`, { a: { b: 1, a: [1, 2] }, b: { a: [1, 2], b: 1 } })).toMatchObject({ changed: false });
    const r = (await diff(`before: a, after: b`, { a: { title: "Old", size: 2 }, b: { size: 2, title: "New" } })) as { patch: string; added: number };
    expect(r.patch).toContain('-  "title": "Old"\n+  "title": "New"');
    expect(r.added).toBe(1);
  });

  test("a null side is empty text: everything on the other side is added", async () => {
    expect(await diff(`before: context.data.none, after: b`, { a: "", b: "hello\n" })).toEqual({ changed: true, added: 1, removed: 0, patch: "--- before\n+++ after\n@@ -0,0 +1,1 @@\n+hello\n" });
  });

  test("before and after are required, and too much difference is refused, not computed", async () => {
    await expect(diff(`before: a`, { a: "x", b: "y" })).rejects.toThrow("Rows.diff_text: needs before and after");
    const lines = (p: string) => Array.from({ length: 2100 }, (_, i) => `${p}${i}`).join("\n");
    await expect(diff(`before: a, after: b`, { a: lines("a"), b: lines("b") })).rejects.toThrow("differ in too many lines to compare");
  });

  test("lineDiff agrees with unifiedDiff, and throws DiffTooLarge past its limit", () => {
    const a = "x\ny\nz\n";
    const b = "x\nY\nz\nw\n";
    expect(lineDiff(a, b).patch).toBe(unifiedDiff(a, b, { a: "before", b: "after" }));
    expect(lineDiff(a, b)).toMatchObject({ added: 2, removed: 1 });
    // The common prefix and suffix are trimmed first, so only the changed middle counts.
    expect(() => lineDiff("same\na\nb\nsame\n", "same\nc\nd\nsame\n", { maxCells: 3 })).toThrow(DiffTooLarge);
    expect(lineDiff("same\na\nsame\n", "same\nc\nsame\n", { maxCells: 1 }).added).toBe(1);
  });
});

describe("halo plan", () => {
  test("System.Item is a control step with no effect; Data.diff_text reads", () => {
    const ast = parse(`tool Rows : Data()\npipeline P(xs: List, d: String) -> Result:\n  xs |> System.Item(xs, index: 0) as w |> Rows.diff_text(before: d, after: context.data.w)`);
    const runtime = new HaloRuntime({ env: {}, vectorPath: ":memory:", threadPath: ":memory:", logger: quiet });
    const p = plan(ast, "P", { providerInfo: (name) => runtime.toolProviderInfo(name) });
    expect(p.steps.map((s) => [s.label, s.kind, s.effects])).toEqual([
      ["System.Item", "control", []],
      ["Rows.diff_text", "tool", [{ target: "Rows.diff_text", effect: "read" }]],
    ]);
  });
});

describe("examples/patterns/best-of-n-writing.halo", () => {
  const load = async (answer: unknown, picker: unknown = { index: 1, why: "Concrete." }) => {
    const ast = parse(await Bun.file(join(root, "examples/patterns/best-of-n-writing.halo")).text());
    // Each rewrite says which angle it took, so the attempts differ.
    const rewrite = (r: MockRequest) => `Rewritten: ${/Make it (.+?)\./.exec(r.prompt ?? "")?.[1]}\n`;
    return new HaloRuntime({ env: {}, vectorPath: ":memory:", threadPath: ":memory:", checkpointDir: tmp, logger: quiet, onInterrupt: () => answer })
      .load(ast)
      .mockAll({ "Writer.rewrite": rewrite, "Picker.choose": picker });
  };
  const draft = "Our app helps teams ship.\n";

  test("approve keeps the picker's suggestion; the diffs against the draft are attached", async () => {
    const runtime = await load({ approved: true });
    let attachments: unknown[] = [];
    runtime.onInterrupt((req) => ((attachments = req.attachments), { approved: true }));
    const r = await runtime.run("BestRewrite", { draft });
    expect(r.status).toBe("completed");
    expect(r.output).toBe("Rewritten: more concrete, with one example\n");
    expect(attachments).toHaveLength(3);
    expect(attachments[1]).toBe("--- before\n+++ after\n@@ -1,1 +1,1 @@\n-Our app helps teams ship.\n+Rewritten: more concrete, with one example\n");
  });

  test("a number typed or sent as text takes that attempt instead", async () => {
    expect((await (await load(2)).run("BestRewrite", { draft })).output).toBe("Rewritten: warmer, for a first-time reader\n");
    expect((await (await load("0")).run("BestRewrite", { draft })).output).toBe("Rewritten: plainer and shorter\n");
  });

  test("no stops the run at the gate", async () => {
    const r = await (await load({ approved: false, text: "no" })).run("BestRewrite", { draft });
    expect(r.status).toBe("halted");
  });

  test("an index that isn't one of the attempts fails the run instead of returning nothing", async () => {
    await expect((await load(7)).run("BestRewrite", { draft })).rejects.toThrow("System.Item: index 7 is past the end of the list, which has 3 items");
    await expect((await load({ approved: true }, { why: "forgot the index" })).run("BestRewrite", { draft })).rejects.toThrow("System.Item needs a whole-number index from 0 to 2, got nothing");
  });
});

describe("examples/patterns/best-of-n-frames.halo", () => {
  const load = async (answer: unknown) => {
    const ast = parse(await Bun.file(join(root, "examples/patterns/best-of-n-frames.halo")).text());
    const deleted: unknown[] = [];
    const created: unknown[] = [];
    const runtime = new HaloRuntime({ env: {}, vectorPath: ":memory:", threadPath: ":memory:", checkpointDir: tmp, logger: quiet, onInterrupt: () => answer })
      .load(ast)
      .mockAll({
        "Designer.design": (r: MockRequest) => ({ headline: /Direction: (.+)/.exec(r.prompt ?? "")?.[1] }),
        // A real id per frame, so a delete can only hit the frame it names.
        "Canvas.create_frame": (r: MockRequest) => (created.push(r.named), { id: `frame-${String(r.named.name).replace("Attempt ", "")}`, name: r.named.name }),
        "Canvas.delete_node": (r: MockRequest) => (deleted.push(r.named.id), { deleted: true }),
        "Picker.choose": { index: 1, why: "The clearest headline." },
      });
    return { runtime, deleted, created };
  };
  const args = { brief: "Hero for a budgeting app", page: "Explorations" };

  test("one frame per attempt, made by the pipeline; the frames not chosen are deleted", async () => {
    const { runtime, deleted, created } = await load({ approved: true });
    const r = await runtime.run("BestFrame", args);
    expect(r.status).toBe("completed");
    expect(created).toEqual([
      { page: "Explorations", name: "Attempt 0", spec: { headline: "bold type, no imagery" } },
      { page: "Explorations", name: "Attempt 1", spec: { headline: "product screenshot on the right" } },
      { page: "Explorations", name: "Attempt 2", spec: { headline: "illustration with a short headline" } },
    ]);
    expect(r.output).toEqual({ id: "frame-1", name: "Attempt 1" });
    expect(deleted.sort()).toEqual(["frame-0", "frame-2"]);
  });

  test("a person's number keeps that frame instead", async () => {
    const { runtime, deleted } = await load(0);
    expect((await runtime.run("BestFrame", args)).output).toEqual({ id: "frame-0", name: "Attempt 0" });
    expect(deleted.sort()).toEqual(["frame-1", "frame-2"]);
  });

  test("a bad index stops the run before anything is deleted", async () => {
    const { runtime, deleted } = await load(3);
    await expect(runtime.run("BestFrame", args)).rejects.toThrow("System.Item: index 3 is past the end of the list");
    expect(deleted).toEqual([]);
  });

  test("no deletes nothing", async () => {
    const { runtime, deleted } = await load({ approved: false });
    expect((await runtime.run("BestFrame", args)).status).toBe("halted");
    expect(deleted).toEqual([]);
  });
});

describe("halo test with the mocks the examples' headers show", () => {
  // Each test spawns halo, which can take longer than the default 5s on a busy machine.
  const cli = (...argv: string[]) => {
    const p = Bun.spawnSync(["bun", join(root, "index.ts"), ...argv], { cwd: tmp, env: { ...Bun.env, NO_COLOR: "1", HALO_API_KEY: "" } });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  const mocks = (name: string, value: unknown) => {
    const file = join(tmp, name);
    writeFileSync(file, JSON.stringify(value));
    return file;
  };

  test("best-of-n-writing.halo", () => {
    const file = mocks("writing.json", { Rows: "live", "Writer.rewrite": "Ship on Friday, sleep on Friday night.", "Picker.choose": { index: 1, why: "Concrete, and keeps the draft's promise." } });
    const r = cli("test", join(root, "examples/patterns/best-of-n-writing.halo"), "--arg", "draft=Our app helps teams ship.", "--mocks", file);
    expect(r.err).not.toContain("✗");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Ship on Friday, sleep on Friday night.");
  }, 30_000);

  test("best-of-n-frames.halo", () => {
    const file = mocks("frames.json", {
      "Designer.design": { layout: "split", headline: "Know where every dollar goes" },
      "Canvas.create_frame": { id: "12:1" },
      "Canvas.delete_node": { deleted: true },
      "Picker.choose": { index: 1, why: "The clearest headline." },
    });
    const r = cli("test", join(root, "examples/patterns/best-of-n-frames.halo"), "--arg", "brief=Hero for a budgeting app", "--arg", "page=Explorations", "--mocks", file);
    expect(r.code).toBe(0);
    expect(r.out).toContain("12:1");
  }, 30_000);

  test("without mocks the picker's placeholder isn't JSON, so the run stops there", () => {
    const r = cli("test", join(root, "examples/patterns/best-of-n-writing.halo"), "--arg", "draft=x");
    expect(r.code).toBe(1);
    expect(r.err).toContain("Output is not valid JSON");
  }, 30_000);
});
