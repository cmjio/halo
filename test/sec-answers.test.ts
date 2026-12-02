import { test, expect, describe, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../src/parser/index";
import { FileRunStore, HaloRuntime, MemoryRunStore, useTool, type MockRequest, type RunStore } from "../src/runtime/runtime";
import { startServer, type ServeOptions } from "../src/serve/server";
import { MIGRATIONS } from "../src/migrate/index";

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

const FANOUT = (ws: string) => `
policy Careful : ApproveTools("Files.write")
tool Files : Workspace("${ws}", write: true)
agent Writer [openai/gpt-4o] equips Files requires Careful
agent Other [openai/gpt-4o] equips Files requires Careful
pipeline P(x: String) -> Result:
  x |* { Writer.go(tools: [Files]), Other.go(tools: [Files]) }
pipeline One(x: String) -> Result:
  x |> Writer.go(tools: [Files])
`;

/** A mock model that asks to write `path`, then answers `done`. */
const writer = (path: string, done: string) => (q: MockRequest) => ((q.step ?? 1) === 1 ? [useTool("Files.write", { path, content: path })] : done);

async function serveFanout(extra: Partial<ServeOptions> = {}) {
  const dir = mkdtempSync(join(tmp, "fan-"));
  await Bun.write(join(dir, "flow.halo"), FANOUT(join(dir, "ws")));
  const writes: string[] = [];
  const server = await startServer({
    files: [join(dir, "flow.halo")],
    port: 0,
    stateDir: join(dir, ".halo"),
    scheduler: false,
    logger: { log() {}, warn() {}, error() {} },
    env: {},
    onRuntime: (r) => r.mockAll({ "Writer.go": writer("a.md", "A done"), "Other.go": writer("b.md", "B done"), "Files.write": (q: MockRequest) => (writes.push(String(q.named.path ?? (q.args[0] as { path?: string } | undefined)?.path)), { written: true }) }),
    ...extra,
  });
  return Object.assign(server, { writes });
}

type Detail = { paused?: { waitingFor: string; message: string; pauseId?: string; branch?: { kind: string; index: number; of: number; waiting: number[] } } };

describe("answering a fan-out's approvals over the API", () => {
  test("GET says which pause and branch; /signal answers only the pause it names", async () => {
    const s = await serveFanout();
    try {
      const runId = s.start("P", { x: "hi" }, "test");
      expect((await s.settled(runId))?.status).toBe("paused");
      const first = (await (await fetch(`${s.url}/api/runs/${runId}`)).json()) as Detail;
      expect(first.paused?.message).toContain("Writer");
      expect(typeof first.paused?.pauseId).toBe("string");
      expect(first.paused?.branch).toEqual({ kind: "fanout", index: 0, of: 2, waiting: [0, 1] });

      // Without a pause id, an answer could land on whichever branch is asking by then: refused.
      const bare = await post(`${s.url}/api/runs/${runId}/signal`, { answer: "approve" });
      expect(bare.status).toBe(409);
      expect(((await bare.json()) as { error: string }).error).toContain("pauseId");
      expect(s.writes).toEqual([]);

      expect((await post(`${s.url}/api/runs/${runId}/signal`, { answer: "approve", pauseId: first.paused!.pauseId })).status).toBe(202);
      expect((await s.settled(runId))?.status).toBe("paused");
      expect(s.writes).toEqual(["a.md"]);

      // A second answer to the first pause (a stale tab) doesn't release the next branch.
      expect((await post(`${s.url}/api/runs/${runId}/signal`, { answer: "approve", pauseId: first.paused!.pauseId })).status).toBe(409);
      expect((await post(`${s.url}/api/runs/${runId}/signal`, { answer: "approve" })).status).toBe(409);
      expect(s.writes).toEqual(["a.md"]);

      const second = (await (await fetch(`${s.url}/api/runs/${runId}`)).json()) as Detail;
      expect(second.paused?.message).toContain("Other");
      expect(second.paused?.pauseId).not.toBe(first.paused!.pauseId);
      expect(second.paused?.branch).toEqual({ kind: "fanout", index: 1, of: 2, waiting: [1] });
      expect((await post(`${s.url}/api/runs/${runId}/signal`, { answer: "approve", pauseId: second.paused!.pauseId })).status).toBe(202);
      const done = await s.settled(runId);
      expect(done?.output).toEqual(["A done", "B done"]);
      expect(s.writes).toEqual(["a.md", "b.md"]);
    } finally {
      await s.stop();
    }
  });

  test("a single pause still takes an answer without a pause id, and refuses a wrong one", async () => {
    const s = await serve();
    try {
      const runId = s.start("Draft", { topic: "t" }, "test");
      await s.settled(runId);
      const detail = (await (await fetch(`${s.url}/api/runs/${runId}`)).json()) as Detail;
      expect(typeof detail.paused?.pauseId).toBe("string");
      expect(detail.paused?.branch).toBeUndefined();
      expect((await post(`${s.url}/api/runs/${runId}/signal`, { answer: "approve", pauseId: "an-old-pause" })).status).toBe(409);
      expect((await post(`${s.url}/api/runs/${runId}/signal`, { answer: "approve", wait: true })).status).toBe(200);
      expect(s.calls).toEqual(["draft", "publish"]);
    } finally {
      await s.stop();
    }
  });
});

describe("an answer to a tool-call approval", () => {
  const raw = (url: string, body: string | undefined) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });

  test("is never an empty body, {}, null or an empty answer", async () => {
    const s = await serveFanout();
    try {
      const runId = s.start("One", { x: "hi" }, "test");
      expect((await s.settled(runId))?.status).toBe("paused");
      const url = `${s.url}/api/runs/${runId}/signal`;
      for (const body of [undefined, "", "{}", "null", '{"payload": null}', '{"payload": {}}', '{"answer": ""}', '{"answer": "  "}', '{"wait": true}']) {
        const res = await raw(url, body);
        expect([body, res.status]).toEqual([body, 400]);
        expect(((await res.json()) as { error: string }).error).toContain('"answer": "approve"');
      }
      expect(s.writes).toEqual([]);
      const detail = (await (await fetch(`${s.url}/api/runs/${runId}`)).json()) as Detail;
      expect(detail.paused?.waitingFor).toBe("approval");
      // A refusal is still an answer.
      expect((await raw(url, '{"answer": "no, not now", "wait": true}')).status).toBe(200);
      expect(s.writes).toEqual([]);
    } finally {
      await s.stop();
    }
  });

  test("approves with the documented forms", async () => {
    const s = await serveFanout();
    try {
      const forms = [{ answer: "approve" }, { answer: "yes" }, { payload: { approved: true } }, { payload: true }, { payload: "ok" }, { payload: { action: "approve" } }];
      for (const [i, form] of forms.entries()) {
        const runId = s.start("One", { x: "hi" }, "test");
        expect((await s.settled(runId))?.status).toBe("paused");
        const res = await post(`${s.url}/api/runs/${runId}/signal`, { ...form, wait: true });
        expect([form, res.status]).toEqual([form, 200]);
        expect(s.writes).toHaveLength(i + 1);
      }
    } finally {
      await s.stop();
    }
  });

  test("a yield still takes an empty body as approve", async () => {
    const s = await serve();
    try {
      const runId = s.start("Draft", { topic: "t" }, "test");
      await s.settled(runId);
      expect((await post(`${s.url}/api/runs/${runId}/signal`, { wait: true })).status).toBe(200);
      expect(s.calls).toEqual(["draft", "publish"]);
    } finally {
      await s.stop();
    }
  });
});

describe("an approval link for a tool call", () => {
  test("doesn't approve on an empty form or an empty typed answer", async () => {
    const s = await serveFanout();
    try {
      const runId = s.start("One", { x: "hi" }, "test");
      expect((await s.settled(runId))?.status).toBe("paused");
      const link = (await s.approvalUrl(runId))!;
      for (const form of [new URLSearchParams(), new URLSearchParams({ answer: "custom", custom: "" }), new URLSearchParams({ answer: "custom", custom: "   " })]) {
        const res = await fetch(link, { method: "POST", body: form });
        expect([form.toString(), res.status]).toEqual([form.toString(), 400]);
      }
      expect(s.writes).toEqual([]);
      expect((await fetch(link, { method: "POST", body: new URLSearchParams({ answer: "approve" }) })).status).toBe(200);
      await s.settled(runId);
      expect(s.writes).toEqual(["a.md"]);
    } finally {
      await s.stop();
    }
  });
});

describe("halo migrate", () => {
  test("lists agents whose tool calls wait for an answer", () => {
    const m = MIGRATIONS.find((x) => x.id === "approval-needs-answer")!;
    expect(m.since).toBe("1.13.0");
    const ast = parse(FANOUT("/tmp/x"));
    const found = m.find({ root: tmp, config: {}, files: [{ path: "a.halo", ast }] });
    expect(found.map((f) => f.message.split("'")[0])).toEqual(["Writer", "Other"]);
    expect(m.find({ root: tmp, config: {}, files: [{ path: "b.halo", ast: parse(YIELD) }] })).toEqual([]);
  });
});

describe("who answered", () => {
  const review = async (s: Awaited<ReturnType<typeof serve>>, runId: string) => ((await s.settled(runId))?.context.data as Record<string, Record<string, unknown>>).review!;

  test("is the server's to say over /signal: the token holder or the user, via the API", async () => {
    const s = await serve(FLOW, { token: "op-token-0123456789", users: { ana: { token: "Env.ANA_TOKEN", admin: true } }, env: { ANA_TOKEN: "ana-token-0123456789" } });
    try {
      const forged = { approved: true, by: "the-ceo", via: "slack" };
      const a = s.start("Draft", { topic: "a" }, "test");
      await s.settled(a);
      expect((await post(`${s.url}/api/runs/${a}/signal`, { payload: forged }, { Authorization: "Bearer op-token-0123456789" })).status).toBe(202);
      expect(await review(s, a)).toMatchObject({ approved: true, by: "operator", via: "api" });

      const b = s.start("Draft", { topic: "b" }, "test");
      await s.settled(b);
      expect((await post(`${s.url}/api/runs/${b}/signal`, { answer: JSON.stringify(forged) }, { Authorization: "Bearer ana-token-0123456789" })).status).toBe(202);
      expect(await review(s, b)).toMatchObject({ approved: true, by: "ana", via: "api" });

      const c = s.start("Draft", { topic: "c" }, "test");
      await s.settled(c);
      expect((await post(`${s.url}/api/runs/${c}/signal`, { answer: "approve" }, { Authorization: "Bearer ana-token-0123456789" })).status).toBe(202);
      expect(await review(s, c)).toMatchObject({ approved: true, by: "ana", via: "api" });
    } finally {
      await s.stop();
    }
  });

  test("an approval link's answer can't name who gave it", async () => {
    const s = await serve();
    try {
      const runId = s.start("Draft", { topic: "a" }, "test");
      await s.settled(runId);
      const link = (await s.approvalUrl(runId))!;
      const form = new URLSearchParams({ answer: "custom", custom: JSON.stringify({ approved: true, by: "the-ceo", via: "slack" }) });
      expect((await fetch(link, { method: "POST", body: form })).status).toBe(200);
      const answer = await review(s, runId);
      expect(answer).toMatchObject({ approved: true, via: "approval-link" });
      expect(answer.by).toBeUndefined();
    } finally {
      await s.stop();
    }
  });
});

describe("halo migrate: by and via", () => {
  test("lists lines that read an answer's by or via", async () => {
    const m = MIGRATIONS.find((x) => x.id === "answer-by-via")!;
    expect(m.since).toBe("1.13.0");
    const root = mkdtempSync(join(tmp, "mig-"));
    const src = `agent W [openai/gpt-4o]
pipeline P(x: String) -> Result:
  x
    |! yield(msg: "ok?") as review
    |? (context.data.review.via == "slack")
    |> W.go("Approved by {{context.data.review.by}}")
    // a comment about context.data.review.by
`;
    await Bun.write(join(root, "a.halo"), src);
    await Bun.write(join(root, "b.halo"), YIELD);
    const files = [{ path: "a.halo", ast: parse(src) }, { path: "b.halo", ast: parse(YIELD) }];
    expect(m.find({ root, config: {}, files }).map((f) => [f.file, f.line])).toEqual([
      ["a.halo", 5],
      ["a.halo", 6],
    ]);
  });
});

describe("a fan-out's approval link", () => {
  test("answers only its own branch: used again, it doesn't release the next one", async () => {
    const s = await serveFanout();
    try {
      const runId = s.start("P", { x: "hi" }, "test");
      await s.settled(runId);
      const first = (await s.approvalUrl(runId))!;
      const approve = () => new URLSearchParams({ answer: "approve" });
      const pages = await Promise.all([1, 2].map(() => fetch(first, { method: "POST", body: approve() }).then((r) => r.text())));
      expect(pages.filter((p) => p.includes("The run continues"))).toHaveLength(1);
      expect((await s.settled(runId))?.status).toBe("paused");
      expect(s.writes).toEqual(["a.md"]);
      expect((await fetch(first, { method: "POST", body: approve() })).status).toBe(403);
      expect(s.writes).toEqual(["a.md"]);
      const second = (await s.approvalUrl(runId))!;
      expect(second).not.toBe(first);
      expect((await fetch(second, { method: "POST", body: approve() })).status).toBe(200);
      expect((await s.settled(runId))?.output).toEqual(["A done", "B done"]);
    } finally {
      await s.stop();
    }
  });
});
