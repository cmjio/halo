import { test, expect, describe, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../src/parser/index";
import { validate } from "../src/parser/validate";
import { FileRunStore, HaloRuntime, MemoryRunStore, useTool, type MockRequest, type RuntimeConfig } from "../src/runtime/runtime";
import { startServer } from "../src/serve/server";
import { AuthRequired } from "../src/runtime/oauth";
import { MIGRATIONS } from "../src/migrate/index";

const tmp = mkdtempSync(join(tmpdir(), "halo-fanout-approvals-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function rt(src: string, mocks: Record<string, unknown> = {}, config: RuntimeConfig = {}) {
  const ast = parse(src);
  expect(ast.errors).toEqual([]);
  return new HaloRuntime({ env: {}, vectorPath: ":memory:", checkpointDir: tmp, logger: { log() {}, warn() {} }, ...config }).load(ast).mockAll(mocks);
}

function workspace() {
  const dir = mkdtempSync(join(tmp, "ws-"));
  writeFileSync(join(dir, "notes.md"), "alpha\nbeta\n");
  return dir;
}

/** A mock model that plays a script by step, and counts how many times it was asked. */
function model(...steps: unknown[]) {
  const m = { asked: 0, mock: (req: MockRequest) => (m.asked++, steps[Math.min((req.step ?? 1) - 1, steps.length - 1)]) };
  return m;
}

/** A mock tool that counts its calls. */
function counter(value: unknown) {
  const c = { calls: 0, mock: () => (c.calls++, value) };
  return c;
}

const head = (dir: string) => `
policy Careful : ApproveTools("Files.write")
tool Files : Workspace("${dir}", write: true)
agent Writer [openai/gpt-4o] equips Files requires Careful
agent Other [openai/gpt-4o] equips Files requires Careful
agent Reader [openai/gpt-4o] equips Files requires Careful
`;

const write = (path: string) => [useTool("Files.write", { path, content: path })];

describe("a fan-out whose branch needs approval", () => {
  test("pauses the run; answering continues only the waiting branch", async () => {
    const dir = workspace();
    const store = new MemoryRunStore();
    const writer = model(write("w.md"), "wrote");
    const reader = model([useTool("Files.read", { path: "notes.md" })], "read");
    const read = counter({ content: "alpha" });
    const r = rt(`${head(dir)}pipeline P(x: String) -> Result:\n  x |* { Writer.go(tools: [Files]), Reader.go(tools: [Files]) }`, { "Writer.go": writer.mock, "Reader.go": reader.mock, "Files.read": read.mock }, { runStore: store });

    const paused = await r.run("P", { x: "hi" });
    expect(paused.status).toBe("paused");
    expect(paused.context.meta.paused).toMatchObject({ waitingFor: "approval", stage: 1 });
    expect(paused.context.meta.paused!.message).toContain("Allow Writer to call Files.write");
    expect(existsSync(join(dir, "w.md"))).toBe(false);
    // The other branch finished while the first waited.
    expect(reader.asked).toBe(2);
    expect(read.calls).toBe(1);

    const snap = store.load(paused.runId)!;
    expect(snap.branches).toMatchObject({ kind: "fanout", stage: 1, count: 2, asking: 0, done: { 1: { value: "read" } } });
    expect(Object.keys((snap.branches as { waiting: object }).waiting)).toEqual(["0"]);

    const done = await r.signal(paused.runId, "approval", "approve");
    expect(done.status).toBe("completed");
    expect(done.output).toEqual(["wrote", "read"]);
    expect(readFileSync(join(dir, "w.md"), "utf8")).toBe("w.md");
    // The finished branch didn't run again: its model wasn't asked, its tool wasn't called.
    expect(reader.asked).toBe(2);
    expect(read.calls).toBe(1);
    // The waiting branch picked up its conversation: one request before the pause, one after.
    expect(writer.asked).toBe(2);
    // Each call is recorded once, and the stage's trace entry covers both branches' tool calls.
    expect(done.context.meta.calls.filter((c) => c.kind === "tool").map((c) => c.target).sort()).toEqual(["Files.read", "Files.write"]);
    expect(done.context.trace.find((t) => t.stage === "fanout")?.effectsHash).toBeDefined();
    expect(store.load(paused.runId)).toBeUndefined();
  });

  test("several waiting branches are asked one at a time, lowest first", async () => {
    const dir = workspace();
    const store = new MemoryRunStore();
    const a = model(write("a.md"), "A done");
    const b = model(write("b.md"), "B done");
    const r = rt(`${head(dir)}pipeline P(x: String) -> Result:\n  x |* { Writer.go(tools: [Files]), Other.go(tools: [Files]) }`, { "Writer.go": a.mock, "Other.go": b.mock }, { runStore: store });

    const first = await r.run("P", { x: "hi" });
    expect(first.status).toBe("paused");
    expect(first.context.meta.paused!.message).toContain("Writer");
    const firstId = first.context.meta.paused!.id;

    const second = await r.signal(first.runId, "approval", "yes");
    expect(second.status).toBe("paused");
    expect(second.context.meta.paused!.message).toContain("Other");
    expect(second.context.meta.paused!.id).not.toBe(firstId);
    expect(existsSync(join(dir, "a.md"))).toBe(true);
    expect(existsSync(join(dir, "b.md"))).toBe(false);
    // An answer meant for the first pause can't answer the second.
    await expect(r.signal(first.runId, "approval", "yes", { pauseId: firstId })).rejects.toThrow("no longer waiting");

    const done = await r.signal(first.runId, "approval", "approve");
    expect(done.output).toEqual(["A done", "B done"]);
    expect(existsSync(join(dir, "b.md"))).toBe(true);
    expect(a.asked).toBe(2);
    expect(b.asked).toBe(2);
    expect(done.context.meta.pauses).toBe(2);
  });

  test("declining tells that branch's model, with the reason", async () => {
    const dir = workspace();
    const seen: MockRequest[] = [];
    const writer = { mock: (req: MockRequest) => (seen.push(structuredClone(req)), req.step === 1 ? write("w.md") : "skipped it") };
    const r = rt(`${head(dir)}pipeline P(x: String) -> Result:\n  x |* { Writer.go(tools: [Files]), Reader.go() }`, { "Writer.go": writer.mock, "Reader.go": "r" }, { runStore: new MemoryRunStore() });
    const paused = await r.run("P", { x: "hi" });
    const done = await r.signal(paused.runId, "approval", "no, use drafts/");
    expect(done.output).toEqual(["skipped it", "r"]);
    expect(existsSync(join(dir, "w.md"))).toBe(false);
    expect(seen.at(-1)!.messages!.at(-1)!.content).toContain("A person declined this call: no, use drafts/");
  });

  test("a failing branch still fails the run, even while another waits", async () => {
    const dir = workspace();
    const r = rt(`${head(dir)}pipeline P(x: String) -> Result:\n  x |* { Writer.go(tools: [Files]), Reader.go() }`, {
      "Writer.go": model(write("w.md"), "wrote").mock,
      "Reader.go": () => {
        throw new Error("model down");
      },
    });
    await expect(r.run("P", { x: "hi" })).rejects.toThrow("model down");
  });

  test("a paused fan-out survives a restart (another runtime, the same store)", async () => {
    const dir = workspace();
    const runs = join(tmp, `runs-${crypto.randomUUID()}`);
    const src = `${head(dir)}pipeline P(x: String) -> Result:\n  x |* { Writer.go(tools: [Files]), Reader.go() }`;
    const reader = counter("read");
    const writer = model(write("w.md"), "wrote");
    const first = await rt(src, { "Writer.go": writer.mock, "Reader.go": reader.mock }, { runStore: new FileRunStore(runs) }).run("P", { x: "hi" });
    expect(first.status).toBe("paused");

    const second = rt(src, { "Writer.go": writer.mock, "Reader.go": reader.mock }, { runStore: new FileRunStore(runs) });
    const done = await second.signal(first.runId, "approval", "approve");
    expect(done.output).toEqual(["wrote", "read"]);
    expect(reader.calls).toBe(1);
  });

  test("a resume fails the run (RESUME_MISMATCH) if the fan-out changed while it waited", async () => {
    const dir = workspace();
    const store = new MemoryRunStore();
    const mocks = { "Writer.go": model(write("w.md"), "wrote").mock, "Reader.go": "r" };
    const paused = await rt(`${head(dir)}pipeline P(x: String) -> Result:\n  x |* { Writer.go(tools: [Files]), Reader.go() }`, mocks, { runStore: store }).run("P", { x: "hi" });
    const changed = rt(`${head(dir)}pipeline P(x: String) -> Result:\n  x |* { Writer.go(tools: [Files]), Reader.go(), Reader.go() }`, mocks, { runStore: store });
    await expect(changed.signal(paused.runId, "approval", "approve")).rejects.toThrow("has changed since");
    expect(existsSync(join(dir, "w.md"))).toBe(false);
  });

  test("a connection a branch needs, while another waits, keeps what every branch did", async () => {
    const dir = workspace();
    const store = new MemoryRunStore();
    const writer = model(write("w.md"), "wrote");
    const other = model([useTool("Files.read", { path: "notes.md" })], "read it");
    let connected = false;
    let reads = 0;
    const read = async () => {
      reads++;
      // After the other branch has stopped to wait for its approval.
      await Bun.sleep(20);
      if (!connected) throw new AuthRequired("Google", "not connected");
      return { content: "alpha" };
    };
    const r = rt(`${head(dir)}pipeline P(x: String) -> Result:\n  x |* { Writer.go(tools: [Files]), Other.go(tools: [Files]) }`, { "Writer.go": writer.mock, "Other.go": other.mock, "Files.read": read }, { runStore: store });

    const first = await r.run("P", { x: "hi" });
    expect(first.context.meta.paused?.waitingFor).toBe("connect:Google");
    expect(store.load(first.runId)!.branches).toMatchObject({ kind: "fanout", asking: 0 });

    connected = true;
    const second = await r.signal(first.runId, "connect:Google", null);
    // The branch that needed the connection continued its conversation at that call; the other still waits.
    expect(second.context.meta.paused).toMatchObject({ waitingFor: "approval" });
    expect(other.asked).toBe(2);
    expect(reads).toBe(2);
    expect(writer.asked).toBe(1);

    const done = await r.signal(first.runId, "approval", "approve");
    expect(done.output).toEqual(["wrote", "read it"]);
    expect(other.asked).toBe(2);
    expect(writer.asked).toBe(2);
  });

  test("without an approval, a connection pause runs the whole fan-out again (unchanged)", async () => {
    const dir = workspace();
    const store = new MemoryRunStore();
    const reader = counter("r");
    let connected = false;
    const r = rt(`${head(dir)}pipeline P(x: String) -> Result:\n  x |* { Reader.go(), Other.go(tools: [Files]) }`, {
      "Reader.go": reader.mock,
      "Other.go": model([useTool("Files.read", { path: "notes.md" })], "read it").mock,
      "Files.read": () => {
        if (!connected) throw new AuthRequired("Google", "not connected");
        return "alpha";
      },
    }, { runStore: store });
    const first = await r.run("P", { x: "hi" });
    expect(first.context.meta.paused?.waitingFor).toBe("connect:Google");
    expect(store.load(first.runId)!.branches).toBeUndefined();
    connected = true;
    const done = await r.signal(first.runId, "connect:Google", null);
    expect(done.output).toEqual(["r", "read it"]);
    expect(reader.calls).toBe(2);
  });

  test("a later pause in the same run carries nothing over from the fan-out", async () => {
    const dir = workspace();
    const store = new MemoryRunStore();
    const r = rt(`${head(dir)}pipeline P(x: String) -> Result:\n  x |* { Writer.go(tools: [Files]), Reader.go() } |! yield("ok?")`, { "Writer.go": model(write("w.md"), "wrote").mock, "Reader.go": "r" }, { runStore: store });
    const paused = await r.run("P", { x: "hi" });
    const atYield = await r.signal(paused.runId, "approval", "approve");
    expect(atYield.context.meta.paused?.waitingFor).toBe("yield");
    expect(store.load(paused.runId)!.branches).toBeUndefined();
    expect((await r.signal(paused.runId, "yield", "approve")).output).toEqual(["wrote", "r"]);
  });

  test("cut short after the answer, the run picks up with finished branches kept, and asks again", async () => {
    const dir = workspace();
    const store = new MemoryRunStore();
    const progress = new MemoryRunStore();
    const reader = counter("r");
    const mocks = { "Writer.go": model(write("w.md"), "wrote").mock, "Reader.go": reader.mock };
    const src = `${head(dir)}pipeline P(x: String) -> Result:\n  x |* { Writer.go(tools: [Files]), Reader.go() }`;
    const paused = await rt(src, mocks, { runStore: store, progressStore: progress }).run("P", { x: "hi" });
    // What a resume keeps while it runs: as if the process died right after the answer.
    let writing!: () => void;
    const started = new Promise<void>((ok) => (writing = ok));
    const resumed = rt(src, { ...mocks, "Files.write": () => (writing(), new Promise(() => {})) }, { runStore: store, progressStore: progress });
    const cut = resumed.signal(paused.runId, "approval", "approve").catch((e: unknown) => e);
    // The approved call has started (and hangs): the process "dies" here.
    await started;
    const kept = progress.load(paused.runId)!;
    expect(kept.branches).toMatchObject({ kind: "fanout", done: { 1: { value: "r" } } });
    resumed.stop(paused.runId);
    expect(await cut).toMatchObject({ code: "RUN_STOPPED" });

    const again = await rt(src, mocks, { runStore: store }).continueRun(kept);
    expect(again.context.meta.paused?.waitingFor).toBe("approval");
    expect(reader.calls).toBe(1);
    expect(existsSync(join(dir, "w.md"))).toBe(false);
  });

  test("with someone to ask, nothing pauses (unchanged)", async () => {
    const dir = workspace();
    const asked: string[] = [];
    const r = rt(`${head(dir)}pipeline P(x: String) -> Result:\n  x |* { Writer.go(tools: [Files]), Other.go(tools: [Files]) }`, { "Writer.go": model(write("a.md"), "A").mock, "Other.go": model(write("b.md"), "B").mock }, {
      onInterrupt: (req) => (asked.push(req.message!), "approve"),
    });
    const done = await r.run("P", { x: "hi" });
    expect(done.status).toBe("completed");
    expect(done.output).toEqual(["A", "B"]);
    expect(asked).toHaveLength(2);
  });
});

describe("|* each whose items need approval", () => {
  test("pauses for the waiting items; the rest aren't asked again; results stay in order", async () => {
    const dir = workspace();
    const store = new MemoryRunStore();
    const asked: Record<string, number> = {};
    const writer = (req: MockRequest) => {
      const item = String(req.input);
      asked[item] = (asked[item] ?? 0) + 1;
      if (item === "b" && req.step === 1) return write("b.md");
      return `did ${item}`;
    };
    const r = rt(`${head(dir)}pipeline P(items: List) -> Result:\n  items |* each(x in items, concurrency: 1) => Writer.go(tools: [Files])`, { "Writer.go": writer }, { runStore: store });
    const paused = await r.run("P", { items: ["a", "b", "c"] });
    expect(paused.status).toBe("paused");
    // The worker went on to "c" while "b" waited.
    expect(asked).toEqual({ a: 1, b: 1, c: 1 });
    expect(store.load(paused.runId)!.branches).toMatchObject({ kind: "each", count: 3, asking: 1, done: { 0: { value: "did a" }, 2: { value: "did c" } } });

    const done = await r.signal(paused.runId, "approval", "approve");
    expect(done.output).toEqual(["did a", "did b", "did c"]);
    expect(asked).toEqual({ a: 1, b: 2, c: 1 });
    expect(existsSync(join(dir, "b.md"))).toBe(true);
  });

  test("a resume over a different list fails the run (RESUME_MISMATCH)", async () => {
    const dir = workspace();
    const store = new MemoryRunStore();
    const r = rt(`${head(dir)}pipeline P(items: List) -> Result:\n  items |* each(x in items) => Writer.go(tools: [Files])`, { "Writer.go": model(write("w.md"), "ok").mock }, { runStore: store });
    const paused = await r.run("P", { items: ["a"] });
    const snap = store.load(paused.runId)!;
    snap.data.items = ["z"];
    snap.input.items = ["z"];
    store.save(paused.runId, snap);
    await expect(r.signal(paused.runId, "approval", "approve")).rejects.toThrow("has changed since");
  });
});

describe("a branch arm that needs approval", () => {
  test("pauses like an agent stage and continues in the same arm", async () => {
    const dir = workspace();
    const store = new MemoryRunStore();
    const writer = model(write("w.md"), "wrote");
    const r = rt(`${head(dir)}pipeline P(x: String) -> Result:\n  x |? { (x == "go") => Writer.go(tools: [Files]), else => System.Value(x) }`, { "Writer.go": writer.mock }, { runStore: store });
    const paused = await r.run("P", { x: "go" });
    expect(paused.status).toBe("paused");
    expect(store.load(paused.runId)!.branches).toEqual({ kind: "branch", stage: 1, arm: 0 });

    // The arm is not chosen again: even with data that now picks the else arm, the paused arm continues.
    const snap = store.load(paused.runId)!;
    snap.data.x = "stop";
    snap.input.x = "stop";
    store.save(paused.runId, snap);
    const done = await r.signal(paused.runId, "approval", "approve");
    expect(done.output).toBe("wrote");
    expect(writer.asked).toBe(2);
  });
});

describe("where a pause still can't happen", () => {
  test("a pipeline called from a fan-out branch fails with APPROVAL_NEEDED, naming the called pipeline", async () => {
    const dir = workspace();
    const r = rt(`${head(dir)}pipeline Sub(x: String) -> Result:\n  x |> Writer.go(tools: [Files])\npipeline P(x: String) -> Result:\n  x |* { Sub(x), Reader.go() }`, { "Writer.go": model(write("w.md"), "ok").mock, "Reader.go": "r" });
    const err = await r.run("P", { x: "hi" }).catch((e) => e);
    expect(err.code).toBe("APPROVAL_NEEDED");
    expect(err.message).toContain(`inside pipeline "Sub", which another pipeline called`);
    expect(existsSync(join(dir, "w.md"))).toBe(false);
  });

  test("a pipeline called from a top-level stage still fails with APPROVAL_NEEDED", async () => {
    const dir = workspace();
    const r = rt(`${head(dir)}pipeline Sub(x: String) -> Result:\n  x |> Writer.go(tools: [Files])\npipeline P(x: String) -> Result:\n  x |> Sub(x)`, { "Writer.go": model(write("w.md"), "ok").mock });
    await expect(r.run("P", { x: "hi" })).rejects.toMatchObject({ code: "APPROVAL_NEEDED" });
  });

  test("halo validate warns about a called pipeline whose agent needs approval, not about a branch that is the agent", () => {
    const warnings = (src: string) => validate(parse(src)).filter((d) => d.severity === "warning").map((d) => d.message);
    const dir = "/tmp/x";
    const sub = `pipeline Sub(x: String) -> Result:\n  x |> Writer.go(tools: [Files])\n`;
    for (const call of [`x |* { Sub(x), Reader.go() }`, `x |> Sub(x)`, `x |* each(y in [x]) => Sub(y)`, `x |? { (x == "a") => Sub(x) }`]) {
      const found = warnings(`${head(dir)}${sub}pipeline P(x: String) -> Result:\n  ${call}`);
      expect(found.filter((w) => w.includes(`Pipeline "P" calls Sub, which can stop for a person's approval (Sub → Writer.go (policy Careful asks for approval))`))).toHaveLength(1);
    }
    // Pausing works there: no warning.
    for (const call of [`x |* { Writer.go(tools: [Files]), Reader.go() }`, `x |> Writer.go(tools: [Files])`, `x |? { (x == "a") => Writer.go(tools: [Files]) }`]) {
      expect(warnings(`${head(dir)}pipeline P(x: String) -> Result:\n  ${call}`).filter((w) => w.includes("stop for a person"))).toEqual([]);
    }
    // A yield in a called pipeline isn't flagged by this check (it is documented, and unchanged).
    expect(warnings(`pipeline Ask(x: String) -> Result:\n  x |! yield("ok?")\npipeline P(x: String) -> Result:\n  x |> Ask(x)`).filter((w) => w.includes("stop for a person"))).toEqual([]);
  });
});

describe("halo migrate", () => {
  test("lists agents in branches that now pause, and called pipelines validate warns about", () => {
    const m = MIGRATIONS.find((x) => x.id === "branch-approvals-pause")!;
    const ast = parse(`${head("/tmp/x")}pipeline Sub(x: String) -> Result:\n  x |> Writer.go(tools: [Files])\npipeline P(x: String) -> Result:\n  x |* { Writer.go(tools: [Files]), Reader.go() } |> Sub(x)`);
    const found = m.find({ root: tmp, config: {}, files: [{ path: "a.halo", ast }] }).map((f) => f.message);
    expect(found.some((f) => f.startsWith("P: Writer.go in a fan-out now pauses"))).toBe(true);
    expect(found.some((f) => f.includes(`calls Sub, which can stop for a person's approval`))).toBe(true);
    expect(m.find({ root: tmp, config: {}, files: [{ path: "b.halo", ast: parse(`agent A [openai/gpt-4o]\npipeline P(x: String) -> Result:\n  x |* { A.go(), A.go() }`) }] })).toEqual([]);
  });
});

describe("halo serve", () => {
  test("a fan-out's approval gets a link; answering it continues only the waiting branch", async () => {
    const dir = mkdtempSync(join(tmp, "serve-"));
    await Bun.write(join(dir, "flow.halo"), `${head(join(dir, "ws"))}pipeline P(x: String) -> Result:\n  x |* { Writer.go(tools: [Files]), Reader.go() }`);
    const writes = counter({ written: true });
    const reader = counter("read");
    const s = await startServer({
      files: [join(dir, "flow.halo")],
      port: 0,
      stateDir: join(dir, ".halo"),
      scheduler: false,
      logger: { log() {}, warn() {}, error() {} },
      env: {},
      onRuntime: (r) => r.mockAll({ "Writer.go": model(write("w.md"), "wrote").mock, "Reader.go": reader.mock, "Files.write": writes.mock }),
    });
    try {
      const runId = s.start("P", { x: "hi" }, "test");
      expect((await s.settled(runId))?.status).toBe("paused");
      expect(writes.calls).toBe(0);
      const detail = (await (await fetch(`${s.url}/api/runs/${runId}`)).json()) as { paused: { waitingFor: string; message: string; approveUrl: string } };
      expect(detail.paused.waitingFor).toBe("approval");
      expect(detail.paused.message).toContain("Allow Writer to call Files.write");

      const form = new FormData();
      form.set("answer", "approve");
      expect((await fetch(detail.paused.approveUrl, { method: "POST", body: form })).status).toBe(200);
      const done = await s.settled(runId);
      expect(done?.status).toBe("completed");
      expect(done?.output).toEqual(["wrote", "read"]);
      expect(writes.calls).toBe(1);
      expect(reader.calls).toBe(1);
    } finally {
      await s.stop();
    }
  });
});

