import { test, expect, describe, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../src/parser/index";
import { FileRunStore, HaloRuntime, MemoryRunStore, type MockRequest, type RunStore } from "../src/runtime/runtime";
import { startServer, type ServeOptions } from "../src/serve/server";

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

const FLOW = `
agent W [openai/gpt-4o]
pipeline Draft(topic: String) -> Result:
  topic
    |> W.draft("Draft {{topic}}") as draft
    |! yield(msg: "Publish this draft?") as review
    |? (context.data.review.approved == true)
    |> W.publish(context.data.draft)
`;

async function serve(src = FLOW, extra: Partial<ServeOptions> = {}) {
  const dir = mkdtempSync(join(tmp, "app-"));
  await Bun.write(join(dir, "flow.halo"), src);
  const calls: string[] = [];
  const server = await startServer({
    files: [join(dir, "flow.halo")],
    port: 0,
    stateDir: join(dir, ".halo"),
    scheduler: false,
    logger: { log() {}, warn() {}, error() {} },
    env: {},
    onRuntime: (r) =>
      r.mockAll({
        "W.draft": (q: MockRequest) => (calls.push("draft"), `Draft about ${q.input}`),
        "W.publish": () => (calls.push("publish"), "published"),
        "W.go": () => (calls.push("go"), "went"),
      }),
    ...extra,
  });
  return Object.assign(server, { calls });
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("raising a paused run's budget", () => {
  test("can't put back a pause an answer has claimed, so it can't be answered twice", async () => {
    const s = await serve();
    const load = FileRunStore.prototype.load;
    try {
      const runId = s.start("Draft", { topic: "tides" }, "test");
      expect((await s.settled(runId))?.status).toBe("paused");
      // The budget request reads the paused run, then (held here) an answer claims it before the budget is written.
      let read!: () => void;
      const budgetRead = new Promise<void>((r) => (read = r));
      let hold = true;
      FileRunStore.prototype.load = async function (this: FileRunStore, id: string) {
        const snap = await load.call(this, id);
        if (hold && snap) {
          hold = false;
          read();
          await Bun.sleep(150);
        }
        return snap;
      };
      const budget = post(`${s.url}/api/runs/${runId}/budget`, { add: 1 });
      await budgetRead;
      const first = await post(`${s.url}/api/runs/${runId}/signal`, { answer: "approve" });
      expect(first.status).toBe(202);
      await budget;
      await s.settled(runId);
      const second = await post(`${s.url}/api/runs/${runId}/signal`, { answer: "approve" });
      expect(second.status).toBe(409);
      await s.settled(runId);
      expect(s.calls.filter((c) => c === "publish")).toHaveLength(1);
    } finally {
      FileRunStore.prototype.load = load;
      await s.stop();
    }
  });
});
