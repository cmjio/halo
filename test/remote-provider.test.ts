import { afterAll, describe, expect, test } from "bun:test";
import { parse } from "../src/parser/index";
import type { Arg, ToolDeclaration } from "../src/parser/types";
import { formatPlan, plan } from "../src/plan";
import { contractDigest, effectsDigest } from "../src/remote/digest";
import { buildManifest } from "../src/remote/manifest";
import { createRemoteProvider, fetchManifest, type RemoteProviderOptions } from "../src/remote/provider";
import type { ManifestPipeline, ManifestPlan, PinnedPipeline, RemotePin, RemotesLock } from "../src/remote/types";
import { HaloError } from "../src/runtime/errors";
import { HaloRuntime, MemoryRunStore } from "../src/runtime/runtime";
import type { ToolCall, ToolServices } from "../src/runtime/tools";

const quiet = { log() {}, warn() {} };
const TOKEN = "peer-token-0123456789";

// ── Pins ──

const params = [
  { name: "month", type: "String" },
  { name: "strict", type: "Boolean?" },
];
const writePlan: ManifestPlan = { effects: [{ target: "Ledger.post", effect: "write", approval: true }], maxCost: 0.4, costBasis: "plan-worst-case", pauses: true };
const readPlan: ManifestPlan = { effects: [], maxCost: 0, costBasis: "plan-worst-case", pauses: false };

const reconcile: PinnedPipeline = {
  description: "Reconcile the ledger for a month",
  params,
  returns: "Report",
  plan: writePlan,
  contract: contractDigest({ name: "ReconcileLedger", params, returns: "Report" }),
  effectsDigest: effectsDigest(writePlan),
};
const lookupParams = [{ name: "id", type: "String" }];
const lookup: PinnedPipeline = { params: lookupParams, plan: readPlan, contract: contractDigest({ name: "Lookup", params: lookupParams }), effectsDigest: effectsDigest(readPlan) };

const pinOf = (url: string, pipelines: Record<string, PinnedPipeline> = { ReconcileLedger: reconcile, Lookup: lookup }): RemotePin => ({
  url,
  instance: "finance",
  environment: "prod",
  halo: "1.0.0",
  digest: "sha256:manifest",
  pipelines,
  lockedAt: "2026-12-03T10:00:00Z",
});

// ── A fake remote ──

interface RunState {
  id: string;
  key: string;
  headers: Headers;
  body: { args?: Record<string, unknown>; wait?: boolean };
  polls: number;
  stopped: boolean;
}

interface FakeOptions {
  token?: string;
  /** Answer to GET /result for a run. Default: running on the first poll, then completed with cost 0.25. */
  result?: (run: RunState, fake: Fake) => Record<string, unknown>;
  /** Replace the answer to POST .../runs. */
  start?: (req: Request, fake: Fake) => Response | undefined;
  manifest?: () => Response;
}

interface Fake {
  url: string;
  runs: RunState[];
  /** Every request: method, path, headers. */
  seen: Array<{ method: string; path: string; headers: Headers }>;
  starts: () => Array<{ headers: Headers; body: RunState["body"] }>;
  release: boolean;
  stop: () => void;
}

const servers: Array<() => void> = [];
afterAll(() => servers.forEach((s) => s()));

function fakeRemote(o: FakeOptions = {}): Fake {
  const token = o.token ?? TOKEN;
  const byKey = new Map<string, RunState>();
  const fake: Fake = { url: "", runs: [], seen: [], starts: () => fake.seen.filter((r) => r.method === "POST" && r.path.endsWith("/runs")).map((r) => ({ headers: r.headers, body: bodies.get(r.headers.get("idempotency-key") ?? "")! })), release: false, stop: () => {} };
  const bodies = new Map<string, RunState["body"]>();
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      fake.seen.push({ method: req.method, path: url.pathname, headers: req.headers });
      if (req.headers.get("authorization") !== `Bearer ${token}`) return json({ error: "no good token" }, 401);
      if (url.pathname === "/.well-known/halo.json") {
        return o.manifest ? o.manifest() : json(buildManifest({ halo: "1.0.0", instance: { name: "finance", environment: "prod" }, pipelines: [{ name: "Lookup", ...lookup } as ManifestPipeline] }));
      }
      const start = /^\/api\/pipelines\/([^/]+)\/runs$/.exec(url.pathname);
      if (start && req.method === "POST") {
        const body = (await req.json()) as RunState["body"];
        const key = req.headers.get("idempotency-key") ?? "";
        bodies.set(key, body);
        const replaced = o.start?.(req, fake);
        if (replaced) return replaced;
        const have = byKey.get(key);
        if (have) return json({ runId: have.id, status: "running", duplicate: true }, 202);
        const run: RunState = { id: `run-${fake.runs.length + 1}`, key, headers: req.headers, body, polls: 0, stopped: false };
        fake.runs.push(run);
        byKey.set(key, run);
        return json({ runId: run.id, status: "running" }, 202);
      }
      const result = /^\/api\/runs\/([^/]+)\/result$/.exec(url.pathname);
      if (result) {
        const run = fake.runs.find((r) => r.id === result[1]);
        if (!run) return json({ error: "no such run" }, 404);
        run.polls++;
        const done = o.result ? o.result(run, fake) : run.polls < 2 ? { status: "running", done: false } : { status: "completed", done: true, output: { ok: true, args: run.body.args }, cost: 0.25 };
        return json({ runId: run.id, ...done });
      }
      const stop = /^\/api\/runs\/([^/]+)\/stop$/.exec(url.pathname);
      if (stop && req.method === "POST") {
        const run = fake.runs.find((r) => r.id === stop[1]);
        if (run) run.stopped = true;
        return json({ stopped: !!run });
      }
      return json({ error: "not found" }, 404);
    },
  });
  fake.url = `http://127.0.0.1:${server.port}`;
  fake.stop = () => server.stop(true);
  servers.push(fake.stop);
  return fake;
}

// ── Calling the provider directly ──

const decl = (name = "Finance", argList: Arg[] = []): ToolDeclaration => ({ name, provider: "Halo", args: [], namedArgs: {}, argList });

function callOf(method: string, settings: Record<string, unknown>, extra: Partial<ToolCall> = {}): ToolCall {
  return { tool: decl(), method, positional: [], named: {}, config: (k) => settings[String(k)], viaAgent: false, signal: new AbortController().signal, idempotencyKey: "idem-1", ...extra };
}

interface Spy extends ToolServices {
  spent: number[];
  progressed: string[];
}

function servicesOf(over: Partial<ToolServices> = {}, fetchFn: typeof fetch = fetch): Spy {
  const spent: number[] = [];
  const progressed: string[] = [];
  return {
    fetch: fetchFn,
    vectors: () => {
      throw new Error("no vectors");
    },
    index: () => {
      throw new Error("no index");
    },
    sql: () => {
      throw new Error("no sql");
    },
    spend: (usd) => void spent.push(usd),
    progress: (p) => void progressed.push(p.message ?? ""),
    spent,
    progressed,
    ...over,
  };
}

/** The settings of a `Halo(url: ...)` tool pointing at a fake, with fast polling. */
const direct = (fake: Fake, extra: Record<string, unknown> = {}) => ({ url: fake.url, apiKey: TOKEN, poll_ms: 5, ...extra });

const providerFor = (fake: Fake, pipelines?: Record<string, PinnedPipeline>, o: Partial<RemoteProviderOptions> = {}) => createRemoteProvider({ lock: () => ({ [fake.url.toLowerCase()]: pinOf(fake.url, pipelines) }), env: {}, ...o });

const failure = async (p: Promise<unknown>): Promise<HaloError & { retryable: boolean }> => {
  try {
    await p;
  } catch (e) {
    return e as HaloError & { retryable: boolean };
  }
  throw new Error("expected the call to fail");
};

describe("a call to a remote pipeline", () => {
  test("starts the run, polls its result, and returns the output with its cost counted", async () => {
    const fake = fakeRemote();
    const svc = servicesOf({ runInfo: () => ({ runId: "r1", pipeline: "Close", callChain: ["hr/Root"], dryRun: false, instance: "hr" }) });
    const out = await providerFor(fake).provider(callOf("ReconcileLedger", direct(fake), { named: { month: "2026-11" } }), svc);
    expect(out).toEqual({ ok: true, args: { month: "2026-11" } });
    expect(svc.spent).toEqual([0.25]);
    expect(svc.progressed.some((m) => m === "Finance.ReconcileLedger: running")).toBe(true);

    const [start] = fake.starts();
    expect(start!.body).toEqual({ args: { month: "2026-11" }, wait: false });
    const h = start!.headers;
    expect(h.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(h.get("idempotency-key")).toBe("idem-1");
    expect(h.get("halo-expect-contract")).toBe(reconcile.contract);
    expect(h.get("halo-expect-effects")).toBe(reconcile.effectsDigest);
    // The ceiling is the caller's own word (maxCost:), not the pinned figure.
    expect(h.get("halo-max-cost")).toBeNull();
    expect(h.get("halo-call-chain")).toBe("hr/Root,hr/Close");
    expect(h.get("halo-budget")).toBeNull();
    expect(h.get("halo-dry-run")).toBeNull();
  });

  test("sends the remaining budget only when the run is capped, and a rehearsal marks itself", async () => {
    const fake = fakeRemote();
    const svc = servicesOf({ runInfo: () => ({ runId: "r1", pipeline: "Close", callChain: [], budgetLeft: 0.35, dryRun: true }) });
    await providerFor(fake).provider(callOf("Lookup", direct(fake), { named: { id: "x" } }), svc);
    const h = fake.starts()[0]!.headers;
    expect(h.get("halo-budget")).toBe("0.35");
    expect(h.get("halo-dry-run")).toBe("1");
    expect(h.get("halo-call-chain")).toBe("halo/Close");
  });

  test("arguments: the flowing value fills the first parameter, an object merges, a lone value fills the first, named wins", async () => {
    const fake = fakeRemote();
    const p = providerFor(fake).provider;
    const argsOf = async (extra: Partial<ToolCall>) => {
      await p(callOf("ReconcileLedger", direct(fake), { idempotencyKey: crypto.randomUUID(), ...extra }), servicesOf());
      return fake.runs.at(-1)!.body.args;
    };
    expect(await argsOf({ positional: ["2026-12"], implicitInput: true })).toEqual({ month: "2026-12" });
    expect(await argsOf({ positional: ["2026-12"], implicitInput: true, named: { month: "named" } })).toEqual({ month: "named" });
    expect(await argsOf({ positional: [{ month: "a", strict: true }] })).toEqual({ month: "a", strict: true });
    expect(await argsOf({ positional: [{ month: "a" }], named: { month: "b" } })).toEqual({ month: "b" });
    expect(await argsOf({ positional: ["2026-01"] })).toEqual({ month: "2026-01" });
    const extra = await failure(p(callOf("ReconcileLedger", direct(fake), { positional: ["a", "b"] }), servicesOf()));
    expect(extra.code).toBe("TOOL_ARGUMENT");
  });

  test("a file in the arguments goes inline as a data: URI", async () => {
    const fake = fakeRemote();
    const media = { $media: "image", type: "image/png", sha256: "ab".repeat(32), size: 3, name: "dent.png" };
    await providerFor(fake).provider(callOf("Lookup", direct(fake), { named: { id: media } }), servicesOf({ media: async () => new Uint8Array([1, 2, 3]) }));
    expect(fake.runs[0]!.body.args!.id).toBe("data:image/png;base64,AQID");
  });

  test("the output's inline files come back as bytes", async () => {
    const fake = fakeRemote({ result: () => ({ status: "completed", done: true, output: { pic: { $media: "image", type: "image/png", data: "AQIDBAUG" } } }) });
    const out = (await providerFor(fake).provider(callOf("Lookup", direct(fake), { named: { id: "x" } }), servicesOf())) as { pic: { bytes: Uint8Array } };
    expect(Array.from(out.pic.bytes)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe("pins decide what can be called", () => {
  test("an unpinned remote says to run halo remote lock", async () => {
    const fake = fakeRemote();
    const err = await failure(createRemoteProvider({ lock: () => ({}), env: {} }).provider(callOf("Lookup", direct(fake)), servicesOf()));
    expect(err.code).toBe("TOOL_CONFIG");
    expect(err.message).toContain("isn't pinned");
    expect(err.message).toContain("halo remote lock");
    expect(fake.seen).toEqual([]);
  });

  test("the pipelines: filter and the pin both limit the method, and the error lists what is available", async () => {
    const fake = fakeRemote();
    const p = providerFor(fake).provider;
    const filtered = await failure(p(callOf("ReconcileLedger", direct(fake, { pipelines: ["Lookup"] })), servicesOf()));
    expect(filtered.code).toBe("TOOL_METHOD");
    expect(filtered.message).toContain("available: Lookup");
    const unknown = await failure(p(callOf("Nope", direct(fake)), servicesOf()));
    expect(unknown.code).toBe("TOOL_METHOD");
    expect(unknown.message).toContain("ReconcileLedger, Lookup");
    expect(fake.seen).toEqual([]);
  });

  test("maxCost: refuses a pipeline that could cost more, or whose cost is unknown, before anything is sent", async () => {
    const fake = fakeRemote();
    const p = providerFor(fake, { ReconcileLedger: reconcile, Unbounded: { ...lookup, plan: { ...readPlan, maxCost: null } } }).provider;
    const over = await failure(p(callOf("ReconcileLedger", direct(fake, { maxCost: 0.1 })), servicesOf()));
    expect(over.code).toBe("REMOTE_COST");
    expect(over.message).toContain("$0.40");
    const unknown = await failure(p(callOf("Unbounded", direct(fake, { maxCost: 5 })), servicesOf()));
    expect(unknown.code).toBe("REMOTE_COST");
    expect(unknown.message).toContain("no known worst-case cost");
    expect(fake.seen).toEqual([]);
    // Within the cap it goes, and the cap (not the pin's figure) is what the remote is told.
    await p(callOf("ReconcileLedger", direct(fake, { maxCost: 1 }), { named: { month: "m" } }), servicesOf());
    expect(fake.starts()[0]!.headers.get("halo-max-cost")).toBe("1");
  });

  test("methods come from the pin: typed, with the highest effect, its worst-case cost, and whether it pauses", async () => {
    const wild: PinnedPipeline = { ...lookup, plan: { effects: [{ target: "*", effect: "unknown" }], maxCost: null, costBasis: "plan-worst-case", pauses: false } };
    const { info } = createRemoteProvider({ lock: () => ({ finance: pinOf("https://finance.example", { ReconcileLedger: reconcile, Lookup: lookup, Wild: wild }) }), env: {} });
    const methods = info.methodsFor!((k) => ({ remote: "finance" })[k as string]);
    const byName = Object.fromEntries(methods.map((m) => [m.name, m]));
    expect(Object.keys(byName)).toEqual(["ReconcileLedger", "Lookup", "Wild"]);
    expect(byName.ReconcileLedger).toMatchObject({ description: "Reconcile the ledger for a month", effect: "write", maxCost: 0.4, pauses: true });
    expect(byName.ReconcileLedger!.params).toEqual({ type: "object", properties: { month: { type: "string" }, strict: { type: "boolean" } }, required: ["month"] });
    expect(byName.Lookup).toMatchObject({ description: "Runs Lookup on finance", effect: "read", maxCost: 0, pauses: false });
    expect(byName.Wild).toMatchObject({ effect: "external", maxCost: null });
    expect(info.methodsFor!((k) => ({ remote: "finance", pipelines: ["Lookup"] })[k as string]).map((m) => m.name)).toEqual(["Lookup"]);
    // Nothing pinned, or pin: false: no methods to plan with.
    expect(info.methodsFor!((k) => ({ remote: "other" })[k as string])).toEqual([]);
    expect(info.methodsFor!((k) => ({ remote: "finance", pin: false })[k as string])).toEqual([]);
  });

  test("the async methods() throws for an unpinned tool, and with pin: false asks the live manifest", async () => {
    const fake = fakeRemote();
    const { info } = createRemoteProvider({ lock: () => ({}), env: {} });
    const settings = direct(fake);
    const ctx = (s: Record<string, unknown>) => ({ tool: decl(), config: (k: string | number) => s[String(k)], signal: new AbortController().signal });
    const methods = info.methods as (c: ReturnType<typeof ctx>, s: ToolServices) => Promise<import("../src/runtime/tools").ToolMethod[]>;
    const err = await failure(methods(ctx(settings), servicesOf()));
    expect(err.message).toContain("Tool \"Finance\" isn't pinned: run `halo remote lock`");
    const live = await methods(ctx({ ...settings, pin: false }), servicesOf());
    expect(live.map((m) => m.name)).toEqual(["Lookup"]);
    expect(live[0]).toMatchObject({ effect: "read", maxCost: 0 });
  });

  test("with pin: false there are no expectations to send, and a lone value asks the remote for its first parameter", async () => {
    const fake = fakeRemote();
    const p = createRemoteProvider({ lock: () => ({}), env: {} }).provider;
    await p(callOf("Lookup", direct(fake, { pin: false, maxCost: 2 }), { named: { id: "x" } }), servicesOf());
    const h = fake.starts()[0]!.headers;
    expect(h.get("halo-expect-contract")).toBeNull();
    expect(h.get("halo-expect-effects")).toBeNull();
    expect(h.get("halo-max-cost")).toBe("2");
  });
});

describe("what the remote answers", () => {
  const drift = (body: Record<string, unknown>) => (): Response => new Response(JSON.stringify({ error: "changed", ...body }), { status: 409, headers: { "Content-Type": "application/json" } });
  const startWith = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  test("409 says what changed, with shortened digests, and that nothing ran", async () => {
    const cases: Array<[Record<string, unknown>, string[]]> = [
      [{ code: "contract_changed", contract: "sha256:" + "c".repeat(64), effectsDigest: reconcile.effectsDigest }, ["its contract", reconcile.contract.slice(0, 19), "sha256:cccccccccccc"]],
      [{ code: "effects_changed", effectsDigest: "sha256:" + "e".repeat(64) }, ["what it can do", reconcile.effectsDigest.slice(0, 19), "sha256:eeeeeeeeeeee"]],
      [{ code: "cost_changed", maxCost: 2.5 }, ["worst-case cost", "$0.40", "$2.50"]],
    ];
    for (const [body, wanted] of cases) {
      const fake = fakeRemote({ start: drift(body) });
      const err = await failure(providerFor(fake).provider(callOf("ReconcileLedger", direct(fake), { named: { month: "m" } }), servicesOf()));
      expect(err.code).toBe("REMOTE_DRIFT");
      for (const w of wanted) expect(err.message).toContain(w);
      expect(err.message).toContain("Nothing ran");
      expect(err.message).toContain("halo remote diff");
      expect(err.message).toContain("halo remote lock");
      expect(err.message).not.toContain("c".repeat(30));
      expect(err.retryable).toBe(false);
    }
  });

  test("401, 404 and 508 each have their own code, and 429 and 5xx are retryable", async () => {
    const outcomes: Array<[number, unknown, string, boolean]> = [
      [401, { error: "no" }, "REMOTE_AUTH", false],
      [403, { error: "not for you" }, "REMOTE_AUTH", false],
      [404, { error: "unknown" }, "REMOTE_NOT_FOUND", false],
      [508, { error: "ReconcileLedger is already in the chain", code: "loop_detected" }, "REMOTE_LOOP", false],
      [429, { error: "slow down" }, "HTTP_ERROR", true],
      [503, { error: "restarting" }, "HTTP_ERROR", true],
    ];
    for (const [status, body, code, retryable] of outcomes) {
      const fake = fakeRemote({ start: startWith(status, body) });
      const err = await failure(providerFor(fake).provider(callOf("ReconcileLedger", direct(fake), { named: { month: "m" } }), servicesOf()));
      expect(err.code).toBe(code);
      expect(err.retryable).toBe(retryable);
    }
    const loop = fakeRemote({ start: startWith(508, { error: "ReconcileLedger is already in the chain" }) });
    expect((await failure(providerFor(loop).provider(callOf("ReconcileLedger", direct(loop)), servicesOf()))).message).toContain("already in the chain");
  });

  test("a remote that can't be reached is retryable", async () => {
    const fake = fakeRemote();
    const url = fake.url;
    fake.stop();
    const err = await failure(createRemoteProvider({ lock: () => ({ [url]: pinOf(url) }), env: {} }).provider(callOf("Lookup", { url, apiKey: TOKEN }, { named: { id: "x" } }), servicesOf()));
    expect(err.retryable).toBe(true);
    expect(err.message).toContain("can't reach");
  });

  test("halted, failed and a run that vanished each say so, with the remote's words", async () => {
    const halted = fakeRemote({ result: () => ({ status: "halted", done: true, halted: { condition: "SpendCap" } }) });
    const h = await failure(providerFor(halted).provider(callOf("Lookup", direct(halted), { named: { id: "x" } }), servicesOf()));
    expect(h.code).toBe("REMOTE_HALTED");
    expect(h.message).toContain("SpendCap");
    const broke = fakeRemote({ result: () => ({ status: "error", done: true, error: "ledger is locked" }) });
    const f = await failure(providerFor(broke).provider(callOf("Lookup", direct(broke), { named: { id: "x" } }), servicesOf()));
    expect(f.code).toBe("REMOTE_FAILED");
    expect(f.message).toContain("ledger is locked");
    const gone = fakeRemote();
    const svc = servicesOf();
    const lost = await failure(providerFor(gone).provider(callOf("Lookup", direct(gone), { named: { id: "x" } }), { ...svc, progress: () => gone.runs.splice(0) }));
    expect(lost.code).toBe("REMOTE_NOT_FOUND");
  });

  test("cost is only counted for a completed run", async () => {
    const fake = fakeRemote({ result: () => ({ status: "error", done: true, error: "x", cost: 1 }) });
    const svc = servicesOf();
    await failure(providerFor(fake).provider(callOf("Lookup", direct(fake), { named: { id: "x" } }), svc));
    expect(svc.spent).toEqual([]);
  });
});

describe("waiting, and giving up", () => {
  test("aborting the call sends the remote run a stop, then rethrows", async () => {
    const fake = fakeRemote({ result: () => ({ status: "running", done: false }) });
    const ac = new AbortController();
    const svc = servicesOf({ progress: () => ac.abort(new Error("cancelled here")) });
    const err = await failure(providerFor(fake).provider(callOf("Lookup", direct(fake), { named: { id: "x" }, signal: ac.signal }), svc));
    expect(err.message).toBe("cancelled here");
    expect(fake.runs[0]!.stopped).toBe(true);
    expect(fake.seen.at(-1)!.path).toBe("/api/runs/run-1/stop");
  });

  test("max_ms ends the wait with REMOTE_TIMEOUT naming the remote run, which keeps going", async () => {
    const fake = fakeRemote({ result: () => ({ status: "running", done: false }) });
    const err = await failure(providerFor(fake).provider(callOf("Lookup", direct(fake, { max_ms: 120, poll_ms: 10 }), { named: { id: "x" } }), servicesOf()));
    expect(err.code).toBe("REMOTE_TIMEOUT");
    expect(err.message).toContain("run-1");
    expect(fake.runs[0]!.stopped).toBe(false);
  });

  test("a request that gets no answer within timeout_ms fails, retryably", async () => {
    const slow = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
    servers.push(() => slow.stop(true));
    const url = `http://127.0.0.1:${slow.port}`;
    const err = await failure(createRemoteProvider({ lock: () => ({ [url]: pinOf(url) }), env: {} }).provider(callOf("Lookup", { url, apiKey: TOKEN, timeout_ms: 50 }, { named: { id: "x" } }), servicesOf()));
    expect(err.retryable).toBe(true);
    expect(err.message).toContain("50ms");
  });
});

describe("a remote run that stops for a person", () => {
  const pausedUntil = (done: (run: RunState, fake: Fake) => boolean) => (run: RunState, fake: Fake) =>
    done(run, fake) ? { status: "completed", done: true, output: "paid", cost: 0.1 } : { status: "paused", done: false, paused: { waitingFor: "approval", approveUrl: "https://finance.example/approve/run-1" } };
  const remoteSettings = (fake: Fake, extra: Record<string, unknown> = {}) => ({ remote: "finance", poll_ms: 5, ...extra, __url: fake.url });
  const providerForRemote = (fake: Fake) =>
    createRemoteProvider({ lock: () => ({ finance: pinOf(fake.url) }), remotes: { finance: { prod: { url: fake.url, token: "Env.FINANCE_TOKEN" } } }, environment: "prod", env: { FINANCE_TOKEN: TOKEN } });

  test("held for hold_ms: a pause that is answered in time never pauses the caller", async () => {
    const fake = fakeRemote({ result: pausedUntil((run) => run.polls >= 4) });
    let asked = 0;
    const svc = servicesOf({ approve: async () => void asked++ });
    const out = await providerForRemote(fake).provider(callOf("ReconcileLedger", remoteSettings(fake, { hold_ms: 10_000 }), { named: { month: "m" } }), svc);
    expect(out).toBe("paid");
    expect(asked).toBe(0);
    expect(svc.progressed.some((m) => m.includes("waiting for approval at finance") && m.includes("https://finance.example/approve/run-1"))).toBe(true);
  });

  test("past hold_ms it asks through services.approve, saying the remote's own people answer", async () => {
    const fake = fakeRemote({ result: pausedUntil((_, f) => f.release) });
    const asked: Array<Parameters<NonNullable<ToolServices["approve"]>>[0]> = [];
    const svc = servicesOf({
      approve: async (req) => {
        asked.push(req);
        fake.release = true;
        return "approve";
      },
    });
    const out = await providerForRemote(fake).provider(callOf("ReconcileLedger", remoteSettings(fake, { hold_ms: 30 }), { named: { month: "m" } }), svc);
    expect(out).toBe("paid");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.key).toBe("halo-remote:finance:run-1");
    expect(asked[0]!.named).toEqual({ remote: "finance", runId: "run-1", waitingFor: "approval", approveUrl: "https://finance.example/approve/run-1" });
    expect(asked[0]!.message).toContain("ReconcileLedger on finance is waiting for approval");
    expect(asked[0]!.message).toContain("A person there can answer at https://finance.example/approve/run-1");
    expect(asked[0]!.message).toContain("not this run's approvers");
    expect(asked[0]!.message).toContain("reject to cancel the remote run");
  });

  test("an answer that isn't approve cancels the remote run and throws REMOTE_DECLINED", async () => {
    const fake = fakeRemote({ result: pausedUntil(() => false) });
    const svc = servicesOf({ approve: async () => "reject" });
    const err = await failure(providerForRemote(fake).provider(callOf("ReconcileLedger", remoteSettings(fake, { hold_ms: 20 }), { named: { month: "m" } }), svc));
    expect(err.code).toBe("REMOTE_DECLINED");
    expect(fake.runs[0]!.stopped).toBe(true);
  });

  test("where the stage can't pause (APPROVAL_NEEDED) it keeps polling until the remote finishes", async () => {
    const fake = fakeRemote({ result: pausedUntil((run) => run.polls >= 12) });
    let asked = 0;
    const svc = servicesOf({
      approve: async () => {
        asked++;
        throw new HaloError("can't pause here", { code: "APPROVAL_NEEDED" });
      },
    });
    const out = await providerForRemote(fake).provider(callOf("ReconcileLedger", remoteSettings(fake, { hold_ms: 10 }), { named: { month: "m" } }), svc);
    expect(out).toBe("paid");
    expect(asked).toBe(1);
  });
});

describe("which remote a name means", () => {
  const remotes = (prod: Fake, staging?: Fake) => ({
    finance: { prod: { url: prod.url, token: "Env.FINANCE_TOKEN" }, ...(staging ? { staging: { url: staging.url, token: "Env.FINANCE_STAGING_TOKEN" } } : {}) },
  });
  const env = { FINANCE_TOKEN: TOKEN, FINANCE_STAGING_TOKEN: "staging-token-abc" };
  const make = (prod: Fake, o: Partial<RemoteProviderOptions>) => createRemoteProvider({ lock: () => ({ finance: pinOf(prod.url) }), remotes: remotes(prod), env, ...o }).provider;

  test("the instance's environment picks the entry, and its own token", async () => {
    const prod = fakeRemote();
    const staging = fakeRemote({ token: "staging-token-abc" });
    const p = createRemoteProvider({ lock: () => ({ finance: pinOf(prod.url) }), remotes: remotes(prod, staging), environment: "staging", env }).provider;
    await p(callOf("Lookup", { remote: "finance", poll_ms: 5 }, { named: { id: "x" } }), servicesOf());
    expect(staging.runs).toHaveLength(1);
    expect(prod.seen).toEqual([]);
  });

  test("a staging instance never resolves a production-only name, and the error says what exists", async () => {
    const prod = fakeRemote();
    const err = await failure(make(prod, { environment: "staging" })(callOf("Lookup", { remote: "finance" }, { named: { id: "x" } }), servicesOf()));
    expect(err.code).toBe("TOOL_CONFIG");
    expect(err.message).toContain("finance has prod");
    expect(err.message).toContain("runs in staging");
    expect(err.message).toContain("HALO_ENV");
    expect(prod.seen).toEqual([]);
  });

  test("no environment at all, and a name halo.json doesn't have, are clear errors", async () => {
    const prod = fakeRemote();
    const none = await failure(make(prod, {})(callOf("Lookup", { remote: "finance" }, { named: { id: "x" } }), servicesOf()));
    expect(none.message).toContain("runs in no environment");
    expect(none.message).toContain("HALO_ENV or halo.json");
    const lock = { other: pinOf(prod.url) };
    const unknown = await failure(createRemoteProvider({ lock: () => lock, remotes: remotes(prod), environment: "prod", env }).provider(callOf("Lookup", { remote: "other" }, { named: { id: "x" } }), servicesOf()));
    expect(unknown.message).toContain(`remote "other" isn't in halo.json remotes (it has finance)`);
    expect(prod.seen).toEqual([]);
  });

  test("a missing token names the variable to set", async () => {
    const prod = fakeRemote();
    const err = await failure(make(prod, { environment: "prod", env: {} })(callOf("Lookup", { remote: "finance" }, { named: { id: "x" } }), servicesOf()));
    expect(err.code).toBe("REMOTE_AUTH");
    expect(err.message).toContain("FINANCE_TOKEN");
    expect(prod.seen).toEqual([]);
  });

  test("a url: read from the environment (Env.NAME) is the same pin as the address it names", async () => {
    const fake = fakeRemote();
    const p = createRemoteProvider({ lock: () => ({ [fake.url.toLowerCase()]: pinOf(fake.url) }), env: { LEGAL_URL: `${fake.url}/` } });
    expect(p.info.methodsFor!((k) => ({ url: "Env.LEGAL_URL" })[k as string]).map((m) => m.name)).toEqual(["ReconcileLedger", "Lookup"]);
    await p.provider(callOf("Lookup", { url: `${fake.url}/`, apiKey: TOKEN, poll_ms: 5 }, { named: { id: "x" } }), servicesOf());
    expect(fake.runs).toHaveLength(1);
  });
});

describe("transport rules", () => {
  const offline = () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string | URL | Request) => {
      urls.push(String(url));
      throw new Error("offline");
    }) as unknown as typeof fetch;
    return { urls, fetchFn };
  };
  const lockFor = (url: string) => ({ [url]: pinOf(url) });

  test("plain http to a host that isn't this machine is refused unless insecure: true", async () => {
    const { urls, fetchFn } = offline();
    const url = "http://finance.corp.example";
    const p = createRemoteProvider({ lock: () => lockFor(url), env: {} }).provider;
    const refused = await failure(p(callOf("Lookup", { url, apiKey: TOKEN }, { named: { id: "x" } }), servicesOf({}, fetchFn)));
    expect(refused.code).toBe("TOOL_CONFIG");
    expect(refused.message).toContain("plain http");
    expect(urls).toEqual([]);
    const allowed = await failure(p(callOf("Lookup", { url, apiKey: TOKEN, insecure: true }, { named: { id: "x" } }), servicesOf({}, fetchFn)));
    expect(allowed.message).toContain("can't reach");
    expect(urls[0]).toBe("http://finance.corp.example/api/pipelines/Lookup/runs");
  });

  test("a redirect is an error that names where it pointed, and the token goes nowhere else", async () => {
    const elsewhere = fakeRemote();
    const fake = fakeRemote({ start: () => new Response(null, { status: 307, headers: { Location: `${elsewhere.url}/api/pipelines/Lookup/runs` } }) });
    const err = await failure(providerFor(fake).provider(callOf("Lookup", direct(fake), { named: { id: "x" } }), servicesOf()));
    expect(err.code).toBe("REMOTE_REDIRECT");
    expect(err.message).toContain(elsewhere.url);
    expect(elsewhere.seen).toEqual([]);
  });

  test("the token never appears in an error, whatever the remote says", async () => {
    const echo = fakeRemote({ start: () => new Response(JSON.stringify({ error: `bad request: Authorization: Bearer ${TOKEN}` }), { status: 500 }) });
    const err = await failure(providerFor(echo).provider(callOf("Lookup", direct(echo), { named: { id: "x" } }), servicesOf()));
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).toContain("***");
    const refused = fakeRemote();
    const auth = await failure(providerFor(refused).provider(callOf("Lookup", { ...direct(refused), apiKey: "wrong-token-value" }, { named: { id: "x" } }), servicesOf()));
    expect(auth.code).toBe("REMOTE_AUTH");
    expect(auth.message).not.toContain("wrong-token-value");
    // And the output of a call is only what the run said.
    const fine = fakeRemote({ result: () => ({ status: "completed", done: true, output: "ok" }) });
    expect(JSON.stringify(await providerFor(fine).provider(callOf("Lookup", direct(fine), { named: { id: "x" } }), servicesOf()))).not.toContain(TOKEN);
  });

  test("the token is handed to the run's secret masking", async () => {
    const fake = fakeRemote();
    const secrets: string[] = [];
    const svc = servicesOf({ oauth: { secret: (_n: string, v: string) => void secrets.push(v) } as unknown as ToolServices["oauth"] });
    await providerFor(fake).provider(callOf("Lookup", direct(fake), { named: { id: "x" } }), svc);
    expect(secrets).toEqual([TOKEN]);
  });

  test("settings are checked: exactly one of url and remote, positive numbers", async () => {
    const fake = fakeRemote();
    const p = providerFor(fake).provider;
    for (const settings of [{}, { url: fake.url, remote: "finance" }, direct(fake, { max_ms: -1 }), direct(fake, { pin: "yes" }), direct(fake, { pipelines: [3] })]) {
      const err = await failure(p(callOf("Lookup", settings as Record<string, unknown>), servicesOf()));
      expect(err.code).toBe("TOOL_CONFIG");
    }
    // The address can also be the first argument.
    await p(callOf("Lookup", { 0: fake.url, apiKey: TOKEN, poll_ms: 5 }, { named: { id: "x" } }), servicesOf());
    expect(fake.runs).toHaveLength(1);
  });
});

describe("fetching a manifest", () => {
  test("returns a manifest, checked", async () => {
    const fake = fakeRemote();
    const m = await fetchManifest(fake.url, TOKEN);
    expect(m.instance.name).toBe("finance");
    expect(m.pipelines.map((p) => p.name)).toEqual(["Lookup"]);
  });

  test("says what to do for a missing or wrong token, a 404, something that isn't JSON, a public view, and an old version", async () => {
    const fake = fakeRemote();
    const noToken = await failure(fetchManifest(fake.url, undefined));
    expect(noToken.code).toBe("REMOTE_AUTH");
    expect(noToken.message).toContain("send a peer token");
    const wrong = await failure(fetchManifest(fake.url, "wrong-token-value"));
    expect(wrong.message).not.toContain("wrong-token-value");

    const plain = (body: string, status = 200, type = "application/json") => fakeRemote({ manifest: () => new Response(body, { status, headers: { "Content-Type": type } }) });
    const missing = plain("{}", 404);
    expect((await failure(fetchManifest(missing.url, TOKEN))).message).toContain("has no /.well-known/halo.json (404)");
    const html = plain("<html>", 200, "text/html");
    expect((await failure(fetchManifest(html.url, TOKEN))).message).toContain("didn't answer JSON");
    const publicView = plain(JSON.stringify({ manifest: 1, halo: "1.0.0", instance: { name: "finance" }, endpoints: {}, auth: { schemes: ["bearer"] } }));
    expect((await failure(fetchManifest(publicView.url, TOKEN))).message).toContain("lists no pipelines");
    const old = plain(JSON.stringify({ manifest: 0, instance: { name: "finance" }, pipelines: [] }));
    expect((await failure(fetchManifest(old.url, TOKEN))).message).toContain("manifest version 0");
    const down = plain("down", 503);
    expect((await failure(fetchManifest(down.url, TOKEN))).retryable).toBe(true);
  });

  test("won't send a token over plain http to another machine, and won't follow a redirect", async () => {
    expect((await failure(fetchManifest("http://finance.corp.example", TOKEN))).message).toContain("plain http");
    const target = fakeRemote();
    const bounce = fakeRemote({ manifest: () => new Response(null, { status: 302, headers: { Location: `${target.url}/.well-known/halo.json` } }) });
    const err = await failure(fetchManifest(bounce.url, TOKEN));
    expect(err.message).toContain(target.url);
    expect(target.seen).toEqual([]);
  });
});

// ── Through the runtime ──

const PROGRAM = `tool Finance : Halo(remote: "finance", poll_ms: 5, hold_ms: 40)

pipeline Close(month: String) -> Result:
  month
    |> Finance.ReconcileLedger()
`;

function runtimeFor(fake: Fake, o: { lock?: RemotesLock; src?: string; store?: MemoryRunStore } = {}) {
  const lock = o.lock ?? { finance: pinOf(fake.url) };
  return new HaloRuntime({
    logger: quiet,
    env: { FINANCE_TOKEN: TOKEN },
    instance: "hr",
    runStore: o.store,
    remotes: { lock: () => lock, remotes: { finance: { prod: { url: fake.url, token: "Env.FINANCE_TOKEN" } } }, environment: "prod" },
  }).load(parse(o.src ?? PROGRAM));
}

describe("Halo tools in a run", () => {
  test("the call carries this instance's name in the chain, and its cost is the run's", async () => {
    const fake = fakeRemote();
    const r = await runtimeFor(fake).run("Close", { month: "2026-11" });
    expect(r.status).toBe("completed");
    expect(r.output).toEqual({ ok: true, args: { month: "2026-11" } });
    expect(r.context.meta.cost).toBeCloseTo(0.25, 6);
    const h = fake.starts()[0]!.headers;
    expect(h.get("halo-call-chain")).toBe("hr/Close");
    expect(h.get("idempotency-key")).toMatch(/^halo_/);
  });

  test("halo plan shows the pinned effect, worst-case cost, and a call that needs a person", () => {
    const fake = fakeRemote();
    const rt = runtimeFor(fake);
    const ast = parse(PROGRAM);
    const p = plan(ast, "Close", { providerInfo: (provider) => rt.toolProviderInfo(provider) });
    expect(p.steps[0]!.effects).toEqual([{ target: "Finance.ReconcileLedger", effect: "write", approval: "a person on the other instance" }]);
    expect(p.maxCost).toBeCloseTo(0.4, 6);
    const text = formatPlan(p);
    expect(text).toContain("Finance.ReconcileLedger: write");
    expect(text).toContain("needs approval");
    expect(text).toContain("≤ $0.4000");
  });

  test("a pin with an unknown cost makes the plan's worst case unknown", () => {
    const fake = fakeRemote();
    const unbounded = { ...reconcile, plan: { ...writePlan, maxCost: null } };
    const rt = runtimeFor(fake, { lock: { finance: pinOf(fake.url, { ReconcileLedger: unbounded }) } });
    const p = plan(parse(PROGRAM), "Close", { providerInfo: (provider) => rt.toolProviderInfo(provider) });
    expect(p.maxCost).toBeUndefined();
    expect(p.costNote).toContain("no cost cap from Finance.ReconcileLedger");
    expect(formatPlan(p)).toContain("Worst-case model cost: unknown");
  });

  test("a pause beyond hold_ms pauses this run; resuming attaches to the same remote run and finishes", async () => {
    const fake = fakeRemote({ result: (run, f) => (f.release ? { status: "completed", done: true, output: "paid", cost: 0.1 } : { status: "paused", done: false, paused: { waitingFor: "approval", approveUrl: "https://finance.example/approve/" + run.id } }) });
    const rt = runtimeFor(fake, { store: new MemoryRunStore() });
    const paused = await rt.run("Close", { month: "2026-11" });
    expect(paused.status).toBe("paused");
    expect(paused.context.meta.paused).toMatchObject({ waitingFor: "approval" });
    expect(paused.context.meta.paused!.message).toContain("ReconcileLedger on finance is waiting for approval");
    expect(paused.context.meta.paused!.message).toContain("https://finance.example/approve/run-1");

    fake.release = true;
    const done = await rt.signal(paused.runId, "approval", "approve");
    expect(done.status).toBe("completed");
    expect(done.output).toBe("paid");
    // Started twice with one key: one remote run.
    const keys = fake.starts().map((s) => s.headers.get("idempotency-key"));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]!);
    expect(fake.runs).toHaveLength(1);
  });

  test("answering reject to the remote's pause cancels the remote run", async () => {
    const fake = fakeRemote({ result: () => ({ status: "paused", done: false, paused: { waitingFor: "approval" } }) });
    const rt = runtimeFor(fake, { store: new MemoryRunStore() });
    const paused = await rt.run("Close", { month: "2026-11" });
    expect(paused.status).toBe("paused");
    const err = await rt.signal(paused.runId, "approval", "reject").catch((e: Error) => e);
    expect(String(err)).toContain("stopped waiting for finance");
    expect(fake.runs[0]!.stopped).toBe(true);
  });

  test("inside a fan-out, which can't pause, a remote pause keeps being polled", async () => {
    const fake = fakeRemote({ result: (run) => (run.polls >= 12 ? { status: "completed", done: true, output: run.id, cost: 0.1 } : { status: "paused", done: false, paused: { waitingFor: "approval" } }) });
    const src = `tool Finance : Halo(remote: "finance", poll_ms: 5, hold_ms: 10)

pipeline Close(month: String) -> Result:
  month
    |* { Finance.ReconcileLedger(month: "a"), Finance.Lookup(id: "b") }
`;
    const r = await runtimeFor(fake, { src, store: new MemoryRunStore() }).run("Close", { month: "m" });
    expect(r.status).toBe("completed");
    expect((r.output as unknown[]).slice().sort()).toEqual(["run-1", "run-2"]);
    expect(r.context.meta.cost).toBeCloseTo(0.2, 6);
  });
});
