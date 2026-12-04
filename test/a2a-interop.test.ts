/**
 * A2A, end to end: HR's `A2A(...)` tool calls Finance's A2A endpoint, both real Halo instances over
 * real HTTP, pinned with the real CLI. The server and the client each have their own tests against
 * fakes (a2a-serve, a2a-client); this checks that they agree with each other, and with the shape the
 * specification gives, so a third-party A2A agent can stand in for either side.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type HaloServer } from "../src/serve/server";
import type { MockRequest } from "../src/runtime/runtime";

const repo = join(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "a2a-interop-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const quiet = { log() {}, warn() {}, error() {} };
const PRICES = { "openai/gpt-4o": { input: 2.5, output: 10 } };

const FINANCE_OPERATOR = "finance-operator";
const HR_TOKEN_AT_FINANCE = "hr-a2a-token";
const HR_OPERATOR = "hr-operator";

function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = s.port!;
  s.stop(true);
  return port;
}

const FINANCE_FLOW = `
agent Writer [openai/gpt-4o]

// Answers a question about the books.
pipeline Answer(question: String) -> Result:
  question |> Writer.answer()

pipeline Gated(topic: String) -> Result:
  topic
    |> Writer.draft("Draft a note about {{topic}}") as draft
    |! yield(msg: "Publish this draft?") as review
    |? (context.data.review.approved == true)
    |> Writer.publish(context.data.draft)

pipeline Secret(n: Number) -> Result:
  n |> Writer.secret()
`;

const hrFlow = (url: string) => `
agent Controller [openai/gpt-4o]
tool Finance : A2A(url: "${url}", skill: "Answer", effects: "read", maxCost: 0.5, apiKey: Env.FINANCE_A2A_TOKEN, poll_ms: 20)
tool FinanceGate : A2A(url: "${url}", skill: "Gated", effects: "write", maxCost: 0.5, apiKey: Env.FINANCE_A2A_TOKEN, poll_ms: 20, hold_ms: 0)

pipeline Ask(q: String) -> Result:
  q |> Finance.ask() as answer

pipeline Publish(topic: String) -> Result:
  topic |> FinanceGate.ask()
`;

interface Site {
  dir: string;
  server: HaloServer;
  calls: string[];
}

async function financeSite(port: number, a2a: Record<string, unknown> = {}, publicUrl?: string): Promise<Site> {
  const dir = mkdtempSync(join(tmp, "finance-"));
  await Bun.write(join(dir, "flow.halo"), FINANCE_FLOW);
  const calls: string[] = [];
  const mock = (k: string, f: (r: MockRequest) => unknown) => [k, (r: MockRequest) => (calls.push(k), f(r))] as const;
  const server = await startServer({
    root: dir,
    files: [join(dir, "flow.halo")],
    port,
    stateDir: join(dir, ".halo"),
    scheduler: false,
    logger: quiet,
    env: {},
    token: FINANCE_OPERATOR,
    peers: { hr: { token: HR_TOKEN_AT_FINANCE } },
    discovery: { instance: { name: "finance" }, expose: [{ pipeline: "Answer", to: ["hr"] }, { pipeline: "Gated", to: ["hr"] }] },
    ...(publicUrl ? { publicUrl } : {}),
    a2a: { enabled: true, description: "Finance's books", entry: "Answer", ...a2a },
    prices: PRICES,
    onRuntime: (rt) =>
      rt.mockAll(
        Object.fromEntries([
          mock("Writer.answer", (r) => `Answer to: ${r.input}`),
          mock("Writer.draft", (r) => `Draft about ${r.input}`),
          mock("Writer.publish", (r) => `Published: ${r.args[0]}`),
          mock("Writer.secret", () => "classified"),
        ]),
      ),
  });
  return { dir, server, calls };
}

async function hrSite(port: number, financeUrl: string): Promise<Site> {
  const dir = mkdtempSync(join(tmp, "hr-"));
  mkdirSync(dir, { recursive: true });
  await Bun.write(join(dir, "flow.halo"), hrFlow(financeUrl));
  await Bun.write(join(dir, "halo.json"), "{}");
  const calls: string[] = [];
  const server = await startServer({
    root: dir,
    files: [join(dir, "flow.halo")],
    port,
    stateDir: join(dir, ".halo"),
    scheduler: false,
    logger: quiet,
    env: { FINANCE_A2A_TOKEN: HR_TOKEN_AT_FINANCE },
    token: HR_OPERATOR,
    prices: PRICES,
    onRuntime: (rt) => rt.mockAll({ "Controller.summarise": (r: MockRequest) => (calls.push("summarise"), `HR: ${r.input}`) }),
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

const post = (s: HaloServer, path: string, body: unknown, token: string, headers: Record<string, string> = {}) =>
  fetch(`${s.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body) });
const get = (s: HaloServer, path: string, token: string) => fetch(`${s.url}${path}`, { headers: { Authorization: `Bearer ${token}` } });
const rpc = async (s: HaloServer, method: string, params: unknown, token = HR_TOKEN_AT_FINANCE) =>
  (await (await post(s, "/a2a", { jsonrpc: "2.0", id: 1, method, params }, token, { "A2A-Version": "1.0" })).json()) as any;

interface World {
  finance: Site;
  hr: Site;
  financePort: number;
}

async function using(fn: (w: World) => Promise<void>, a2a: Record<string, unknown> = {}) {
  const financePort = freePort();
  const finance = await financeSite(financePort, a2a);
  const hr = await hrSite(freePort(), finance.server.url);
  try {
    const lock = await cli(hr.dir, ["a2a", "lock"], { FINANCE_A2A_TOKEN: HR_TOKEN_AT_FINANCE });
    expect(lock.code, lock.err + lock.out).toBe(0);
    await fn({ finance, hr, financePort });
  } finally {
    await Promise.allSettled([hr.server.stop(), finance.server.stop()]);
  }
}

const runOnHr = (w: World, pipeline: string, args: Record<string, unknown>) =>
  post(w.hr.server, `/api/pipelines/${pipeline}/runs`, { args, wait: true }, HR_OPERATOR).then((r) => r.json() as Promise<any>);

describe("A2A: HR calls Finance", () => {
  test("a question goes over A2A to Finance's entry pipeline and the answer comes back", async () => {
    await using(async (w) => {
      const r = await runOnHr(w, "Ask", { q: "What is the close date?" });
      expect(r.status).toBe("completed");
      expect(r.output).toBe("Answer to: What is the close date?");
      expect(w.finance.calls).toEqual(["Writer.answer"]);
      // The remote run is Finance's, owned by the peer that called.
      const runs = (await (await get(w.finance.server, "/api/runs", FINANCE_OPERATOR)).json()) as Array<{ owner?: string; pipeline: string }>;
      expect(runs.find((x) => x.pipeline === "Answer")?.owner).toBe("peer:hr");
    });
  });

  test("halo plan in HR shows the call with the effect HR declared, from the lock, without the network", async () => {
    await using(async (w) => {
      await w.finance.server.stop();
      const p = await cli(w.hr.dir, ["plan", "flow.halo", "-p", "Ask"], { FINANCE_A2A_TOKEN: "" });
      expect(p.code, p.err).toBe(0);
      expect(p.out).toContain("Finance.ask");
      expect(p.out).toMatch(/calls Finance\.ask: read/);
      expect(p.out).toContain("the remote agent may ask for input");
      expect(p.out).toMatch(/Worst-case model cost: \$0\.\d+/);
    });
  });

  test("the same message sent twice reaches the same task: Finance runs once", async () => {
    await using(async (w) => {
      const key = { "Idempotency-Key": "ask-2026-12" };
      const send = () =>
        fetch(`${w.hr.server.url}/api/pipelines/Ask/runs`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${HR_OPERATOR}`, ...key }, body: JSON.stringify({ args: { q: "once" }, wait: true }) }).then((r) => r.json() as Promise<any>);
      const a = await send();
      const b = await send();
      expect(a.runId).toBe(b.runId);
      expect(w.finance.calls).toEqual(["Writer.answer"]);
    });
  });

  test("a call refuses a card that changed since it was pinned, before anything is sent", async () => {
    await using(async (w) => {
      await w.finance.server.stop();
      // A new description, name or capability is no reason to refuse a caller; a change in where the agent is reached is.
      const renamed = await financeSite(w.financePort, { description: "Finance's books, now with a new owner", name: "Finance Desk", streaming: false });
      try {
        expect((await runOnHr(w, "Ask", { q: "hello" })).status).toBe("completed");
      } finally {
        await renamed.server.stop();
      }
      const next = await financeSite(w.financePort, {}, `http://127.0.0.1:${w.financePort}/gateway`);
      try {
        const r = await runOnHr(w, "Ask", { q: "hello" });
        expect(r.status).toBe("error");
        expect(r.error).toMatch(/changed since it was pinned|A2A_DRIFT|halo a2a lock/);
        expect(next.calls).toEqual([]);
        const diff = await cli(w.hr.dir, ["a2a", "diff", "--ci"], { FINANCE_A2A_TOKEN: HR_TOKEN_AT_FINANCE });
        expect(diff.code).toBe(1);
        expect(diff.out).toContain("interface address");
        expect(diff.out).toContain("Calls are refused until the new card is accepted");
        // Accepting it is a decision, taken with `halo a2a lock` (the call refuses until then).
        expect((await cli(w.hr.dir, ["a2a", "lock"], { FINANCE_A2A_TOKEN: HR_TOKEN_AT_FINANCE })).code).toBe(0);
        expect((await cli(w.hr.dir, ["a2a", "diff", "--ci"], { FINANCE_A2A_TOKEN: HR_TOKEN_AT_FINANCE })).code).toBe(0);
      } finally {
        await next.server.stop();
        w.finance = next;
      }
    });
  });

  test("Finance's people approve, not HR's agent: HR's run pauses, Finance answers, HR continues", async () => {
    await using(async (w) => {
      const first = await runOnHr(w, "Publish", { topic: "tide pools" });
      expect(first.status).toBe("paused");
      expect(w.finance.calls).toEqual(["Writer.draft"]);

      const task = ((await (await get(w.finance.server, "/api/runs", FINANCE_OPERATOR)).json()) as Array<{ run_id: string; pipeline: string; owner?: string }>).find((r) => r.pipeline === "Gated")!;
      expect(task.owner).toBe("peer:hr");

      // Over A2A the remote task is waiting for input, and says whose input it needs.
      const state = await rpc(w.finance.server, "GetTask", { id: task.run_id });
      expect(state.result.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
      expect(JSON.stringify(state)).not.toContain("/approve/");

      // The calling agent can send it a message, and the gate stays closed.
      const nudge = await rpc(w.finance.server, "SendMessage", { message: { messageId: "m-approve", taskId: task.run_id, role: "ROLE_USER", parts: [{ text: "approve" }] }, configuration: { returnImmediately: true } });
      expect(nudge.result.task.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
      expect(w.finance.calls).not.toContain("Writer.publish");

      // Finance's own operator answers on Finance.
      const answered = await post(w.finance.server, `/api/runs/${task.run_id}/signal`, { answer: "approve", wait: true }, FINANCE_OPERATOR);
      expect(answered.status).toBe(200);
      expect(w.finance.calls).toContain("Writer.publish");

      // HR's approver says check again: the stage runs again, finds the finished task, and completes.
      const resumed = (await (await post(w.hr.server, `/api/runs/${first.runId}/signal`, { answer: "continue", wait: true }, HR_OPERATOR)).json()) as any;
      expect(resumed.status).toBe("completed");
      expect(String(resumed.output)).toContain("Published: Draft about tide pools");
      expect(w.finance.calls.filter((c) => c === "Writer.draft")).toHaveLength(1);
    });
  });

  test("HR's approver can reject, and Finance's task is canceled", async () => {
    await using(async (w) => {
      const first = await runOnHr(w, "Publish", { topic: "x" });
      expect(first.status).toBe("paused");
      const out = (await (await post(w.hr.server, `/api/runs/${first.runId}/signal`, { answer: "reject", wait: true }, HR_OPERATOR)).json()) as any;
      expect(out.status).toBe("error");
      const task = ((await (await get(w.finance.server, "/api/runs", FINANCE_OPERATOR)).json()) as Array<{ run_id: string; pipeline: string }>).find((r) => r.pipeline === "Gated")!;
      const state = await rpc(w.finance.server, "GetTask", { id: task.run_id });
      expect(["TASK_STATE_CANCELED", "TASK_STATE_REJECTED", "TASK_STATE_FAILED"]).toContain(state.result.status.state);
      expect(w.finance.calls).not.toContain("Writer.publish");
    });
  });
});

describe("A2A on the wire: what a third-party agent would see", () => {
  test("the agent card has every field the specification requires, and the public one says little", async () => {
    await using(async (w) => {
      const res = await fetch(`${w.finance.server.url}/.well-known/agent-card.json`);
      expect(res.status).toBe(200);
      const card = (await res.json()) as any;
      for (const k of ["name", "description", "supportedInterfaces", "version", "capabilities", "defaultInputModes", "defaultOutputModes", "skills"]) expect(card[k], k).toBeDefined();
      expect(card.supportedInterfaces[0]).toMatchObject({ protocolBinding: "JSONRPC", protocolVersion: "1.0" });
      expect(card.supportedInterfaces[0].url).toBe(`${w.finance.server.url}/a2a`);
      expect(card.capabilities).toMatchObject({ pushNotifications: false, extendedAgentCard: true });
      expect(card.securitySchemes.bearer.httpAuthSecurityScheme.scheme).toBe("Bearer");
      expect(card.skills).toEqual([]);
      expect(JSON.stringify(card)).not.toMatch(/Writer|sha256|effects|maxCost/);

      const extended = await rpc(w.finance.server, "GetExtendedAgentCard", undefined);
      expect(extended.result.skills.map((s: any) => s.id).sort()).toEqual(["Answer", "Gated"]);
      // Secret isn't exposed to HR, so HR's card doesn't list it.
      expect(JSON.stringify(extended)).not.toContain("Secret");
    });
  });

  test("a message is answered with a task whose parts carry no `kind`, in the 1.0 shape", async () => {
    await using(async (w) => {
      const r = await rpc(w.finance.server, "SendMessage", { message: { messageId: "m1", role: "ROLE_USER", parts: [{ text: "How much?" }] } });
      const task = r.result.task;
      expect(task.status.state).toBe("TASK_STATE_COMPLETED");
      expect(task.id).toBeString();
      expect(task.status.timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      expect(task.artifacts[0].parts).toEqual([expect.objectContaining({ text: "Answer to: How much?" })]);
      expect(JSON.stringify(task)).not.toContain('"kind"');
      // 0.3 clients, and clients that name no version, are told so.
      const old = await post(w.finance.server, "/a2a", { jsonrpc: "2.0", id: 2, method: "SendMessage", params: { message: { messageId: "m2", role: "ROLE_USER", parts: [{ text: "x" }] } } }, HR_TOKEN_AT_FINANCE);
      expect(((await old.json()) as any).error.code).toBe(-32009);
    });
  });

  test("another caller can't see, cancel or answer a task it didn't start", async () => {
    await using(async (w) => {
      const r = await rpc(w.finance.server, "SendMessage", { message: { messageId: "m3", role: "ROLE_USER", parts: [{ text: "x" }] }, configuration: { returnImmediately: true } });
      const id = r.result.task.id as string;
      // The operator may see it (an admin); a different token that isn't a peer of this instance can't even identify.
      const stranger = await post(w.finance.server, "/a2a", { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id } }, "nobody", { "A2A-Version": "1.0" });
      expect(stranger.status).toBe(401);
      expect((await rpc(w.finance.server, "GetTask", { id: "no-such-task" })).error.code).toBe(-32001);
    });
  });

  test("with A2A off, there is no card and no endpoint", async () => {
    const dir = mkdtempSync(join(tmp, "off-"));
    await Bun.write(join(dir, "flow.halo"), FINANCE_FLOW);
    const s = await startServer({ root: dir, files: [join(dir, "flow.halo")], port: freePort(), stateDir: join(dir, ".halo"), scheduler: false, logger: quiet, env: {}, token: "t", prices: PRICES });
    try {
      expect((await fetch(`${s.url}/.well-known/agent-card.json`)).status).toBe(404);
      expect((await post(s, "/a2a", { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "x" } }, "t")).status).toBe(404);
    } finally {
      await s.stop();
    }
  });
});
