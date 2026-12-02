import { test, expect, describe, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../src/parser/index";
import { FileRunStore, HaloRuntime, MemoryRunStore, type RunStore } from "../src/runtime/runtime";

const tmp = mkdtempSync(join(tmpdir(), "halo-sec-answers-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const YIELD = `
agent W [openai/gpt-4o]
pipeline P(x: String) -> Result:
  x |! yield(msg: "ok?") |> W.go()
`;

function rt(src: string, store: RunStore, mocks: Record<string, unknown> = {}) {
  const ast = parse(src);
  expect(ast.errors).toEqual([]);
  return new HaloRuntime({ env: {}, vectorPath: ":memory:", checkpointDir: tmp, runStore: store, logger: { log() {}, warn() {} } }).load(ast).mockAll(mocks);
}

describe("an answer with the wrong pause id", () => {
  for (const [name, make] of [
    ["memory", () => new MemoryRunStore()],
    ["file", () => new FileRunStore(mkdtempSync(join(tmp, "runs-")))],
  ] as const) {
    test(`never hides the pause from a right answer sent at the same time (${name} store)`, async () => {
      const store = make();
      const r = rt(YIELD, store, { "W.go": "done" });
      for (let i = 0; i < 10; i++) {
        const paused = await r.run("P", { x: "hi" });
        expect(paused.status).toBe("paused");
        const id = paused.context.meta.paused!.id!;
        const [stale, right] = await Promise.allSettled([
          r.resumePaused(paused.runId, "yield", "approve", { pauseId: "not-this-pause" }),
          r.resumePaused(paused.runId, "yield", "approve", { pauseId: id }),
        ]);
        expect(stale.status).toBe("rejected");
        expect(right.status).toBe("fulfilled");
        expect((await (right as PromiseFulfilledResult<{ result: Promise<{ status: string }> }>).value.result).status).toBe("completed");
      }
    });

    test(`an answer for a different event doesn't hide the pause either (${name} store)`, async () => {
      const store = make();
      const r = rt(YIELD, store, { "W.go": "done" });
      const paused = await r.run("P", { x: "hi" });
      const [wrong, right] = await Promise.allSettled([r.resumePaused(paused.runId, "Slack.Reaction", "approve"), r.resumePaused(paused.runId, "yield", "approve")]);
      expect(wrong.status).toBe("rejected");
      expect(right.status).toBe("fulfilled");
    });

    test(`of several right answers at once, exactly one wins (${name} store)`, async () => {
      const store = make();
      const r = rt(YIELD, store, { "W.go": "done" });
      const paused = await r.run("P", { x: "hi" });
      const id = paused.context.meta.paused!.id!;
      const all = await Promise.allSettled([1, 2, 3, 4].map(() => r.resumePaused(paused.runId, "yield", "approve", { pauseId: id })));
      expect(all.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    });
  }
});
