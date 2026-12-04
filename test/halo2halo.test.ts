/**
 * Halo to Halo, end to end: two real instances (Finance and HR) that call each other over HTTP,
 * pinned with the real CLI. The pieces have their own tests (remote-serve, remote-provider,
 * remote-cli); this checks they agree with each other.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type HaloServer } from "../src/serve/server";
import type { MockRequest } from "../src/runtime/runtime";
import type { Manifest } from "../src/remote/types";
import { readRemotes } from "../src/registry/lockfile";

const repo = join(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "halo2halo-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const quiet = { log() {}, warn() {}, error() {} };
const PRICES = { "openai/gpt-4o": { input: 2.5, output: 10 } };

const FINANCE_TOKEN = "finance-operator";
const HR_PEER_IN_FINANCE = "hr-peer-token"; // what HR sends to Finance
const FINANCE_PEER_IN_HR = "finance-peer-token"; // what Finance sends to HR
const HR_OPERATOR = "hr-operator";

function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = s.port!;
  s.stop(true);
  return port;
}

const FINANCE_FLOW = (extraParam = "") => `
agent Writer [openai/gpt-4o]
agent Auditor [openai/gpt-4o]
tool HR : Halo(remote: "hr", poll_ms: 20)

// Counts things for other departments.
pipeline Count(n: Number${extraParam}) -> Result:
  n |> Writer.count()

// Never shown to HR.
pipeline Secret(n: Number) -> Result:
  n |> Writer.secret()

pipeline Gated(topic: String) -> Result:
  topic
    |> Writer.draft("Draft a note about {{topic}}") as draft
    |! yield(msg: "Publish this draft?") as review
    |? (context.data.review.approved == true)
    |> Writer.publish(context.data.draft)

pipeline Ping(n: Number) -> Result:
  n |> HR.Pong(n: n)
`;

const HR_FLOW = `
agent Controller [openai/gpt-4o]
tool Finance : Halo(remote: "finance", hold_ms: 0, poll_ms: 20)

pipeline Close(n: Number) -> Result:
  n
    |> Finance.Count(n: n) as counted
    |> Controller.summarise(context.data.counted)

pipeline Publish(topic: String) -> Result:
  topic |> Finance.Gated(topic: topic)

// Called by Finance, and calls it straight back: a loop.
pipeline Pong(n: Number) -> Result:
  n |> Finance.Ping(n: n)
`;

interface Site {
  dir: string;
  server: HaloServer;
  calls: string[];
}

async function site(o: { name: string; flow: string; port: number; token: string; peers: Record<string, { token: string }>; expose: unknown[]; remotes: Record<string, string>; env: Record<string, string>; mocks: Record<string, (r: MockRequest) => unknown>; dir?: string }): Promise<Site> {
  const dir = o.dir ?? mkdtempSync(join(tmp, `${o.name}-`));
  mkdirSync(dir, { recursive: true });
  await Bun.write(join(dir, "flow.halo"), o.flow);
  await Bun.write(
    join(dir, "halo.json"),
    JSON.stringify({
      environment: "test",
      remotes: Object.fromEntries(Object.entries(o.remotes).map(([name, url]) => [name, { test: { url, token: `Env.${name.toUpperCase()}_PEER_TOKEN` } }])),
    }),
  );
  const calls: string[] = [];
  const server = await startServer({
    root: dir,
    files: [join(dir, "flow.halo")],
    port: o.port,
    stateDir: join(dir, ".halo"),
    scheduler: false,
    logger: quiet,
    env: o.env,
    token: o.token,
    peers: o.peers,
    discovery: { instance: { name: o.name, environment: "test" }, expose: o.expose as never },
    prices: PRICES,
    onRuntime: (rt) => rt.mockAll(Object.fromEntries(Object.entries(o.mocks).map(([k, f]) => [k, (r: MockRequest) => (calls.push(k), f(r))]))),
  });
  return { dir, server, calls };
}

async function cli(dir: string, args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", join(repo, "index.ts"), ...args], {
    cwd: dir,
    env: { ...Bun.env, NO_COLOR: "1", HALO_ENV: "", HALO_TOKEN: "", HALO_REGISTRY: "", HALO_HOME: join(tmp, "home"), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

const post = (s: HaloServer, path: string, body: unknown, token: string) =>
  fetch(`${s.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
const get = (s: HaloServer, path: string, token: string) => fetch(`${s.url}${path}`, { headers: { Authorization: `Bearer ${token}` } });

interface World {
  finance: Site;
  hr: Site;
  financePort: number;
  hrPort: number;
}

const FINANCE_MOCKS = {
  "Writer.count": (r: MockRequest) => `counted ${r.input}`,
  "Writer.secret": () => "classified",
  "Writer.draft": (r: MockRequest) => `Draft about ${r.input}`,
  "Writer.publish": (r: MockRequest) => `Published: ${r.args[0]}`,
};
const HR_MOCKS = { "Controller.summarise": (r: MockRequest) => `HR summary of ${JSON.stringify(r.args[0] ?? r.input)}` };

/** Both instances up, and each one's pins taken with the real CLI. */
async function world(): Promise<World> {
  const financePort = freePort();
  const hrPort = freePort();
  const finance = await site({
    name: "finance",
    flow: FINANCE_FLOW(),
    port: financePort,
    token: FINANCE_TOKEN,
    peers: { hr: { token: HR_PEER_IN_FINANCE } },
    expose: [{ pipeline: "Count", to: ["hr"] }, { pipeline: "Gated", to: ["hr"] }, { pipeline: "Ping", to: ["hr"] }],
    remotes: { hr: `http://127.0.0.1:${hrPort}` },
    env: { HR_PEER_TOKEN: FINANCE_PEER_IN_HR },
    mocks: FINANCE_MOCKS,
  });
  const hr = await site({
    name: "hr",
    flow: HR_FLOW,
    port: hrPort,
    token: HR_OPERATOR,
    peers: { finance: { token: FINANCE_PEER_IN_HR } },
    expose: [{ pipeline: "Pong", to: ["finance"] }],
    remotes: { finance: `http://127.0.0.1:${financePort}` },
    env: { FINANCE_PEER_TOKEN: HR_PEER_IN_FINANCE },
    mocks: HR_MOCKS,
  });
  const a = await cli(hr.dir, ["remote", "lock"], { FINANCE_PEER_TOKEN: HR_PEER_IN_FINANCE });
  expect(a.code, a.err + a.out).toBe(0);
  const b = await cli(finance.dir, ["remote", "lock"], { HR_PEER_TOKEN: FINANCE_PEER_IN_HR });
  expect(b.code, b.err + b.out).toBe(0);
  return { finance, hr, financePort, hrPort };
}

async function using(fn: (w: World) => Promise<void>) {
  const w = await world();
  try {
    await fn(w);
  } finally {
    await Promise.allSettled([w.finance.server.stop(), w.hr.server.stop()]);
  }
}

const closeRun = (w: World, n = 7) => post(w.hr.server, "/api/pipelines/Close/runs", { args: { n }, wait: true }, HR_OPERATOR).then((r) => r.json() as Promise<any>);

describe("Halo to Halo: two instances", () => {
  test("HR pins only what Finance exposes to it, and the pin is what Finance's manifest says", async () => {
    await using(async (w) => {
      const pins = readRemotes(w.hr.dir).finance!;
      expect(Object.keys(pins.pipelines).sort()).toEqual(["Count", "Gated", "Ping"]);
      expect(pins.instance).toBe("finance");
      expect(pins.environment).toBe("test");
      const live = (await (await get(w.finance.server, "/.well-known/halo.json", HR_PEER_IN_FINANCE)).json()) as Manifest;
      expect(live.digest).toBe(pins.digest);
      for (const p of live.pipelines) expect(pins.pipelines[p.name]).toMatchObject({ contract: p.contract, effectsDigest: p.effectsDigest });
      // Secret is Finance's own: HR can't see it, and can't call it.
      expect(live.pipelines.map((p) => p.name)).not.toContain("Secret");
      const denied = await post(w.finance.server, "/api/pipelines/Secret/runs", { args: { n: 1 } }, HR_PEER_IN_FINANCE);
      expect(denied.status).toBe(404);
      expect(w.finance.calls).toEqual([]);
    });
  });

  test("halo plan in HR shows Finance's pipeline with its worst-case cost, from the lock, without the network", async () => {
    await using(async (w) => {
      await w.finance.server.stop(); // the plan must not need Finance
      const p = await cli(w.hr.dir, ["plan", "flow.halo", "-p", "Close"], { FINANCE_PEER_TOKEN: "" });
      expect(p.code, p.err).toBe(0);
      expect(p.out).toContain("Finance.Count");
      expect(p.out).toMatch(/Finance\.Count[^\n]*\n[^\n]*calls Finance\.Count: read/);
      // Finance's model call and HR's own summary both count.
      expect(p.out).toMatch(/Worst-case model cost: \$0\.\d+/);
    });
  });

  test("a call runs on Finance, typed from the pin, and comes back", async () => {
    await using(async (w) => {
      const r = await closeRun(w, 7);
      expect(r.status).toBe("completed");
      expect(r.output).toContain("counted 7");
      expect(w.finance.calls).toEqual(["Writer.count"]);
      expect(w.hr.calls).toEqual(["Controller.summarise"]);
      // The remote run is Finance's, and the peer owns it.
      const runs = (await (await get(w.finance.server, "/api/runs", FINANCE_TOKEN)).json()) as Array<{ owner?: string; pipeline: string }>;
      expect(runs.find((x) => x.pipeline === "Count")?.owner).toBe("peer:hr");
    });
  });

  test("calling again with the same idempotency key doesn't run Finance twice", async () => {
    await using(async (w) => {
      const key = { "Idempotency-Key": "close-2026-11" };
      const send = () =>
        fetch(`${w.hr.server.url}/api/pipelines/Close/runs`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${HR_OPERATOR}`, ...key }, body: JSON.stringify({ args: { n: 3 }, wait: true }) }).then((r) => r.json() as Promise<any>);
      const a = await send();
      const b = await send();
      expect(a.runId).toBe(b.runId);
      expect(w.finance.calls).toEqual(["Writer.count"]);
    });
  });

  test("when Finance changes a contract after the pin, HR's call is refused before anything runs there", async () => {
    await using(async (w) => {
      await w.finance.server.stop();
      const next = await site({
        name: "finance",
        flow: FINANCE_FLOW(", month: Number"),
        port: w.financePort,
        token: FINANCE_TOKEN,
        peers: { hr: { token: HR_PEER_IN_FINANCE } },
        expose: [{ pipeline: "Count", to: ["hr"] }, { pipeline: "Gated", to: ["hr"] }, { pipeline: "Ping", to: ["hr"] }],
        remotes: { hr: `http://127.0.0.1:${w.hrPort}` },
        env: { HR_PEER_TOKEN: FINANCE_PEER_IN_HR },
        mocks: FINANCE_MOCKS,
      });
      w.finance = next;
      const r = await closeRun(w);
      expect(r.status).toBe("error");
      expect(r.error).toMatch(/has changed on finance since it was pinned/);
      expect(r.error).toMatch(/contract/);
      expect(r.error).toMatch(/Nothing ran/);
      expect(next.calls).toEqual([]);

      // The caller finds out in CI, classifies it, and re-pins on purpose.
      const diff = await cli(w.hr.dir, ["remote", "diff", "--ci"], { FINANCE_PEER_TOKEN: HR_PEER_IN_FINANCE });
      expect(diff.code).toBe(1);
      expect(diff.out).toMatch(/Count/);
      expect(diff.out).toMatch(/breaking/);
      const lock = await cli(w.hr.dir, ["remote", "lock"], { FINANCE_PEER_TOKEN: HR_PEER_IN_FINANCE });
      expect(lock.code, lock.err).toBe(0);
      expect((await cli(w.hr.dir, ["remote", "diff", "--ci"], { FINANCE_PEER_TOKEN: HR_PEER_IN_FINANCE })).code).toBe(0);
    });
  });

  test("a prompt or model change on Finance's side doesn't touch the pin", async () => {
    await using(async (w) => {
      await w.finance.server.stop();
      const edited = FINANCE_FLOW().replace("agent Writer [openai/gpt-4o]", 'agent Writer [openai/gpt-4o, temp: 0.9]\n  system "Be brief."');
      w.finance = await site({
        name: "finance",
        flow: edited,
        port: w.financePort,
        token: FINANCE_TOKEN,
        peers: { hr: { token: HR_PEER_IN_FINANCE } },
        expose: [{ pipeline: "Count", to: ["hr"] }, { pipeline: "Gated", to: ["hr"] }, { pipeline: "Ping", to: ["hr"] }],
        remotes: { hr: `http://127.0.0.1:${w.hrPort}` },
        env: { HR_PEER_TOKEN: FINANCE_PEER_IN_HR },
        mocks: FINANCE_MOCKS,
      });
      const r = await closeRun(w);
      expect(r.error ?? r.status).toBe("completed");
      expect((await cli(w.hr.dir, ["remote", "diff", "--ci"], { FINANCE_PEER_TOKEN: HR_PEER_IN_FINANCE })).code).toBe(0);
    });
  });

  test("a person at Finance approves, not HR: HR's run pauses, then continues once Finance has answered", async () => {
    await using(async (w) => {
      const first = (await (await post(w.hr.server, "/api/pipelines/Publish/runs", { args: { topic: "tide pools" }, wait: true }, HR_OPERATOR)).json()) as any;
      expect(first.status).toBe("paused");
      expect(w.finance.calls).toEqual(["Writer.draft"]);

      // Finance's own people answer on Finance. HR's token can't: a peer has no way to answer a gate.
      const remote = ((await (await get(w.finance.server, "/api/runs", FINANCE_TOKEN)).json()) as Array<{ run_id: string; pipeline: string; owner?: string }>).find((r) => r.pipeline === "Gated")!;
      expect(remote.owner).toBe("peer:hr");
      const forged = await post(w.finance.server, `/api/runs/${remote.run_id}/signal`, { answer: "approve" }, HR_PEER_IN_FINANCE);
      expect(forged.status).toBe(403);
      const answered = await post(w.finance.server, `/api/runs/${remote.run_id}/signal`, { answer: "approve", wait: true }, FINANCE_TOKEN);
      expect(answered.status).toBe(200);
      expect(w.finance.calls).toContain("Writer.publish");

      // HR's approver says "check again": the stage runs again and attaches to the same remote run.
      const resumed = (await (await post(w.hr.server, `/api/runs/${first.runId}/signal`, { answer: "approve", wait: true }, HR_OPERATOR)).json()) as any;
      expect(resumed.status).toBe("completed");
      expect(resumed.output).toContain("Published: Draft about tide pools");
      // Finance ran the draft once, though HR's stage ran twice.
      expect(w.finance.calls.filter((c) => c === "Writer.draft")).toHaveLength(1);
    });
  });

  test("HR's approver can refuse to wait, and Finance's run is cancelled", async () => {
    await using(async (w) => {
      const first = (await (await post(w.hr.server, "/api/pipelines/Publish/runs", { args: { topic: "x" }, wait: true }, HR_OPERATOR)).json()) as any;
      expect(first.status).toBe("paused");
      const out = (await (await post(w.hr.server, `/api/runs/${first.runId}/signal`, { answer: "reject", wait: true }, HR_OPERATOR)).json()) as any;
      expect(out.status).toBe("error");
      const remote = ((await (await get(w.finance.server, "/api/runs", FINANCE_TOKEN)).json()) as Array<{ run_id: string; pipeline: string }>).find((r) => r.pipeline === "Gated")!;
      const result = (await (await get(w.finance.server, `/api/runs/${remote.run_id}/result`, FINANCE_TOKEN)).json()) as any;
      expect(result.status).not.toBe("completed");
      expect(w.finance.calls).not.toContain("Writer.publish");
    });
  });

  test("a call that comes back round is refused: Finance, to HR, to Finance", async () => {
    await using(async (w) => {
      const r = (await (await post(w.finance.server, "/api/pipelines/Ping/runs", { args: { n: 1 }, wait: true }, FINANCE_TOKEN)).json()) as any;
      expect(r.status).toBe("error");
      expect(r.error).toMatch(/already in this chain|loop|REMOTE/i);
      // Only the first hop ran on Finance: the second Ping never started.
      const pings = ((await (await get(w.finance.server, "/api/runs", FINANCE_TOKEN)).json()) as Array<{ pipeline: string }>).filter((x) => x.pipeline === "Ping");
      expect(pings).toHaveLength(1);
    });
  });

  test("HR's own validation refuses a call to a pipeline Finance doesn't expose to it", async () => {
    await using(async (w) => {
      await Bun.write(join(w.hr.dir, "extra.halo"), 'tool Finance : Halo(remote: "finance")\npipeline TryIt(n: Number) -> Result:\n  n |> Finance.Secret(n: n)\n');
      const v = await cli(w.hr.dir, ["validate", "extra.halo"]);
      expect(v.code).toBe(1);
      expect(v.out + v.err).toMatch(/Finance\.Secret isn't a pipeline Finance can call/);
    });
  });

  test("the pin file keeps HR's packages and other remotes when it is rewritten", async () => {
    await using(async (w) => {
      const before = JSON.parse(readFileSync(join(w.hr.dir, "halo.lock"), "utf8"));
      expect(before.lockfileVersion).toBe(2);
      expect(Object.keys(before.remotes)).toEqual(["finance"]);
      const again = await cli(w.hr.dir, ["remote", "lock"], { FINANCE_PEER_TOKEN: HR_PEER_IN_FINANCE });
      expect(again.code, again.err).toBe(0);
      const after = JSON.parse(readFileSync(join(w.hr.dir, "halo.lock"), "utf8"));
      expect(after.remotes.finance.digest).toBe(before.remotes.finance.digest);
      expect(after.packages).toEqual(before.packages);
    });
  });
});
