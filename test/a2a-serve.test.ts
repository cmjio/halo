import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type HaloServer, type ServeOptions } from "../src/serve/server";
import type { MockRequest } from "../src/runtime/runtime";
import { createA2AServer, a2aSettings, type A2ABackend } from "../src/a2a/server";
import { TaskIndex } from "../src/a2a/tasks";
import type { RunView } from "../src/a2a/map";

const tmp = mkdtempSync(join(tmpdir(), "halo-a2a-serve-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const quiet = { log() {}, warn() {}, error() {} };

// 1x1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const FLOW = `
agent Writer [openai/gpt-4o]
tool Store : VectorStore(namespace: "drafts")
tool Acme : OAuth(provider: "github", clientId: "x")

// Summarizes one month's activity.
pipeline Summarize(month: String) -> Result:
  month |> Writer.summarize()

pipeline Count(n: Number) -> Result:
  n |> Writer.count()

pipeline Report(month: String, region: String) -> Result:
  month |> Writer.report(context.input.region)

pipeline Lookup(id: String) -> Result:
  id |> Writer.lookup()

pipeline Describe(photo: Image) -> Result:
  photo |> Writer.describe()

pipeline Keep(photo: Image) -> Image:
  photo |> System.Print()

pipeline Gated(topic: String) -> Result:
  topic
    |> Writer.draft("Draft a note about {{topic}}") as draft
    |! yield(msg: "Publish this draft?") as review
    |? (context.data.review.approved == true)
    |> Writer.publish(context.data.draft)

pipeline Waiter(topic: String) -> Result:
  topic
    |> Writer.draft("Draft {{topic}}")
    ~> listen(Payment)
    |> Writer.finish(context.data.Payment)

pipeline Linked(q: String) -> Result:
  |! yield(connect: Acme, msg: "Allow read access?")
  |> Writer.summarize()

pipeline Slow(n: Number) -> Result:
  n |> Writer.slow()

pipeline Boom(n: Number) -> Result:
  n |> Writer.boom()

pipeline Halting(n: Number) -> Result:
  n
    |> Writer.count() as c
    |? (context.data.c == "never")
    |> Writer.count()

pipeline Secret(n: Number) -> Result:
  n |> Writer.secret()
`;

const DISCOVERY = {
  instance: { name: "finance", environment: "prod" },
  expose: [
    { pipeline: "Summarize", to: "*", description: "Summarizes a month for anyone" },
    { pipeline: "Count", to: "*" },
    { pipeline: "Gated", to: "*" },
    { pipeline: "Waiter", to: ["hr"] },
    { pipeline: "Linked", to: ["hr"] },
    { pipeline: "Slow", to: ["hr"] },
    { pipeline: "Boom", to: ["hr"] },
    { pipeline: "Halting", to: ["hr"] },
  ],
};

const OP = { Authorization: "Bearer op-token" };
const HR = { Authorization: "Bearer hr-token" };
const OPS = { Authorization: "Bearer ops-token" };
const ALICE = { Authorization: "Bearer alice-token" };
const BOB = { Authorization: "Bearer bob-token" };
const V1 = { "A2A-Version": "1.0" };
const ON = { enabled: true, blockMs: 5000 };

type Served = HaloServer & { calls: string[]; release: () => void; dir: string };

async function serve(extra: Partial<ServeOptions> = {}, dir = mkdtempSync(join(tmp, "app-"))): Promise<Served> {
  await Bun.write(join(dir, "flow.halo"), FLOW);
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const server = await startServer({
    files: [join(dir, "flow.halo")],
    port: 0,
    stateDir: join(dir, ".halo"),
    scheduler: false,
    logger: quiet,
    env: {},
    token: "op-token",
    users: { alice: { token: "alice-token" }, bob: { token: "bob-token" } },
    peers: { hr: { token: "hr-token" }, ops: { token: "ops-token" } },
    discovery: DISCOVERY,
    a2a: ON,
    onRuntime: (rt) =>
      rt.mockAll({
        "Writer.summarize": (r: MockRequest) => (calls.push(`summarize:${r.input}`), `Summary of ${r.input}`),
        "Writer.count": (r: MockRequest) => (calls.push(`count:${r.input}`), `count ${r.input}`),
        "Writer.report": (r: MockRequest) => (calls.push("report"), `Report: ${r.input}/${r.args[0]}`),
        "Writer.lookup": (r: MockRequest) => ({ id: r.input, items: [1, 2, 3] }),
        "Writer.describe": (r: MockRequest) => (calls.push(`describe:${r.media?.length ?? 0}`), "A tiny image"),
        "Writer.secret": () => (calls.push("secret"), "classified"),
        "Writer.draft": (r: MockRequest) => (calls.push(`draft:${r.input}`), `Draft about ${r.input}`),
        "Writer.publish": (r: MockRequest) => (calls.push("publish"), `Published: ${r.args[0]}`),
        "Writer.finish": (r: MockRequest) => (calls.push("finish"), `Paid: ${JSON.stringify(r.args[0])}`),
        "Writer.slow": async () => (calls.push("slow"), await gate, "slow done"),
        "Writer.boom": () => {
          throw new Error("the model fell over");
        },
      }),
    ...extra,
  });
  return Object.assign(server, { calls, release, dir });
}

/** Runs `fn` against a server, then lets gated runs finish and stops it. */
async function using<T>(fn: (s: Served) => Promise<T>, extra: Partial<ServeOptions> = {}): Promise<T> {
  const s = await serve(extra);
  try {
    return await fn(s);
  } finally {
    s.release();
    await s.stop();
  }
}

const post = (s: HaloServer, path: string, body: unknown, headers: Record<string, string> = OP) =>
  fetch(`${s.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const get = (s: HaloServer, path: string, headers: Record<string, string> = OP) => fetch(`${s.url}${path}`, { headers });

let nextId = 1;
const call = (s: HaloServer, method: string, params?: unknown, headers: Record<string, string> = OP) =>
  post(s, "/a2a", { jsonrpc: "2.0", id: nextId++, method, ...(params === undefined ? {} : { params }) }, { ...V1, ...headers });
/** A JSON-RPC call, its whole answer. */
const rpc = async (s: HaloServer, method: string, params?: unknown, headers: Record<string, string> = OP) => (await (await call(s, method, params, headers)).json()) as any;

const message = (parts: unknown[], extra: Record<string, unknown> = {}) => ({ messageId: crypto.randomUUID(), role: "ROLE_USER", parts, ...extra });
/** SendMessage with text (or `parts`) to a skill. */
const send = (s: HaloServer, text: string, o: { skill?: string; headers?: Record<string, string>; msg?: Record<string, unknown>; config?: Record<string, unknown>; parts?: unknown[]; metadata?: Record<string, unknown> } = {}) =>
  rpc(
    s,
    "SendMessage",
    {
      message: message(o.parts ?? [{ text }], o.msg),
      ...(o.config ? { configuration: o.config } : {}),
      ...(o.skill || o.metadata ? { metadata: { ...(o.skill ? { skill: o.skill } : {}), ...o.metadata } } : {}),
    },
    o.headers ?? OP,
  );
/** A task started with SendMessage and left to finish (or pause). */
const task = async (s: HaloServer, skill: string, text: string, headers: Record<string, string> = OP, config?: Record<string, unknown>) => {
  const res = await send(s, text, { skill, headers, config });
  if (!res.result?.task) throw new Error(`no task: ${JSON.stringify(res)}`);
  return res.result.task as any;
};
const getTask = (s: HaloServer, id: string, headers: Record<string, string> = OP, extra: Record<string, unknown> = {}) => rpc(s, "GetTask", { id, ...extra }, headers);
const textOfStatus = (t: any) => (t.status.message?.parts ?? []).map((p: any) => p.text).join("\n");

async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms = 4000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

/** Server-sent events from a response, one parsed `data:` payload at a time. */
function events(res: Response) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const raw: string[] = [];
  const next = async (): Promise<any | undefined> => {
    for (;;) {
      const i = buf.indexOf("\n\n");
      if (i >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        raw.push(chunk);
        const data = chunk.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
        if (data) return JSON.parse(data);
        continue;
      }
      const r = await reader.read();
      if (r.done) return undefined;
      buf += dec.decode(r.value, { stream: true });
    }
  };
  return {
    next,
    raw,
    cancel: () => reader.cancel(),
    async all() {
      const out: any[] = [];
      for (let e = await next(); e; e = await next()) out.push(e);
      return out;
    },
    /** Events until one matches, inclusive. */
    async until(pred: (e: any) => boolean) {
      const out: any[] = [];
      for (let e = await next(); e; e = await next()) {
        out.push(e);
        if (pred(e)) break;
      }
      return out;
    },
  };
}
const kindOf = (e: any) => Object.keys(e.result)[0]!;
const stateOf = (e: any) => e.result.task?.status.state ?? e.result.statusUpdate?.status.state;

const stream = (s: HaloServer, skill: string, text: string, headers: Record<string, string> = OP) =>
  call(s, "SendStreamingMessage", { message: message([{ text }]), metadata: { skill } }, headers);

describe("the agent card", () => {
  test("anyone may fetch it: the required fields, and no skills, effects, tools or digests", async () => {
    await using(async (s) => {
      const res = await fetch(`${s.url}/.well-known/agent-card.json`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=60");
      expect(res.headers.get("etag")).toMatch(/^"[0-9a-f]{64}"$/);
      const card = (await res.json()) as any;
      expect(card).toEqual({
        name: "finance",
        description: expect.any(String),
        supportedInterfaces: [{ url: `${s.url}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
        version: expect.stringMatching(/^\d+\.\d+\.\d+/),
        capabilities: { streaming: true, pushNotifications: false, extendedAgentCard: true },
        securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
        securityRequirements: [{ schemes: { bearer: { list: [] } } }],
        defaultInputModes: ["text/plain", "application/json"],
        defaultOutputModes: ["text/plain", "application/json"],
        skills: [],
      });
      const text = JSON.stringify(card);
      for (const secret of ["Secret", "Gated", "Store", "VectorStore", "effect", "sha256", "maxCost", "worst-case", "approval"]) expect(text).not.toContain(secret);
    });
  });

  test("the name and description come from a2a, then the instance's name, then halo", async () => {
    await using(
      async (s) => {
        const card = (await (await fetch(`${s.url}/.well-known/agent-card.json`)).json()) as any;
        expect(card).toMatchObject({ name: "Finance Desk", description: "Close and reconciliation", provider: { organization: "Acme", url: "https://acme.example" }, documentationUrl: "https://docs.acme.example/a2a", capabilities: { streaming: false } });
      },
      { a2a: { ...ON, name: "Finance Desk", description: "Close and reconciliation", provider: { organization: "Acme", url: "https://acme.example" }, documentationUrl: "https://docs.acme.example/a2a", streaming: false } },
    );
    await using(async (s) => expect(((await (await fetch(`${s.url}/.well-known/agent-card.json`)).json()) as any).name).toBe("halo"), { discovery: undefined, peers: undefined });
  });

  test("the card is published at publicUrl, and answers If-None-Match with 304", async () => {
    await using(
      async (s) => {
        const first = await fetch(`${s.url}/.well-known/agent-card.json`);
        const card = (await first.json()) as any;
        expect(card.supportedInterfaces[0].url).toBe("https://halo.example.com/a2a");
        const etag = first.headers.get("etag")!;
        const again = await fetch(`${s.url}/.well-known/agent-card.json`, { headers: { "If-None-Match": etag } });
        expect(again.status).toBe(304);
        expect(await again.text()).toBe("");
        expect((await fetch(`${s.url}/.well-known/agent-card.json`, { headers: { "If-None-Match": '"other"' } })).status).toBe(200);
      },
      { publicUrl: "https://halo.example.com" },
    );
  });

  test("publicSkills lists only the pipelines exposed to every peer, described as the author wrote them", async () => {
    await using(
      async (s) => {
        const card = (await (await fetch(`${s.url}/.well-known/agent-card.json`)).json()) as any;
        expect(card.skills.map((k: any) => k.id)).toEqual(["Count", "Gated", "Summarize"]);
        const summarize = card.skills.find((k: any) => k.id === "Summarize");
        expect(summarize).toEqual({ id: "Summarize", name: "Summarize", description: "Summarizes a month for anyone", tags: ["halo"], examples: ['{"month":"..."}'], inputModes: ["text/plain", "application/json"], outputModes: ["text/plain", "application/json"] });
        const text = JSON.stringify(card);
        expect(text).not.toContain("worst-case");
        expect(text).not.toContain("Waiter");
        expect(text).not.toContain("Secret");
      },
      { a2a: { ...ON, publicSkills: true } },
    );
  });

  test("the extended card lists the skills this caller may call, with what each can do", async () => {
    await using(async (s) => {
      const ids = async (h: Record<string, string>) => ((await rpc(s, "GetExtendedAgentCard", undefined, h)).result.skills as any[]).map((k) => k.id);
      expect(await ids(OP)).toEqual(["Boom", "Count", "Describe", "Gated", "Halting", "Keep", "Linked", "Lookup", "Report", "Secret", "Slow", "Summarize", "Waiter"]);
      expect(await ids(ALICE)).toEqual(await ids(OP));
      expect(await ids(HR)).toEqual(["Boom", "Count", "Gated", "Halting", "Linked", "Slow", "Summarize", "Waiter"]);
      expect(await ids(OPS)).toEqual(["Count", "Gated", "Summarize"]);

      const card = (await rpc(s, "GetExtendedAgentCard", undefined, OPS)).result;
      expect(card.name).toBe("finance");
      expect(card.capabilities.extendedAgentCard).toBe(true);
      const gated = card.skills.find((k: any) => k.id === "Gated");
      expect(gated.description).toMatch(/worst-case cost per run is about \$/);
      expect(gated.description).toMatch(/pause for a person at this instance/);
      expect(gated.tags).toEqual(["halo", "human-in-the-loop"]);
      // The public card is the same for a caller with a token as without.
      const operator = (await rpc(s, "GetExtendedAgentCard")).result;
      expect(operator.skills.find((k: any) => k.id === "Describe").inputModes).toEqual(expect.arrayContaining(["text/plain", "image/png", "image/jpeg"]));
      expect(operator.skills.find((k: any) => k.id === "Keep").outputModes).toContain("image/png");
      expect(operator.skills.find((k: any) => k.id === "Report").examples).toEqual(['{"month":"...","region":"..."}']);
      expect(operator.skills.find((k: any) => k.id === "Count").examples).toEqual(['{"n":0}']);
    });
  });

  test("with a2a off, there is no card and no endpoint", async () => {
    for (const a2a of [undefined, { enabled: false }]) {
      await using(
        async (s) => {
          expect((await fetch(`${s.url}/.well-known/agent-card.json`)).status).toBe(404);
          expect((await call(s, "GetTask", { id: "x" })).status).toBe(404);
          expect((await fetch(`${s.url}/a2a`)).status).toBe(404);
        },
        { a2a },
      );
    }
  });

  test("a page on another site can't read it", async () => {
    await using(async (s) => {
      const res = await fetch(`${s.url}/.well-known/agent-card.json`, { headers: { Origin: "https://evil.example" } });
      expect(res.status).toBe(403);
    });
  });
});

describe("the endpoint", () => {
  test("no token is 401 with a challenge; a wrong token too; GET is not allowed", async () => {
    await using(async (s) => {
      const none = await post(s, "/a2a", { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "x" } }, V1);
      expect(none.status).toBe(401);
      expect(none.headers.get("www-authenticate")).toBe("Bearer");
      expect(await none.json()).toEqual({ error: expect.stringContaining("Missing or wrong token") });
      expect((await post(s, "/a2a", { jsonrpc: "2.0", id: 1, method: "GetTask" }, { ...V1, Authorization: "Bearer nope" })).status).toBe(401);
      const getRes = await fetch(`${s.url}/a2a`, { headers: OP });
      expect(getRes.status).toBe(405);
      expect(getRes.headers.get("allow")).toBe("POST");
      // Only JSON: a page could post anything else without asking.
      const form = await fetch(`${s.url}/a2a`, { method: "POST", headers: { ...OP, "Content-Type": "text/plain" }, body: "{}" });
      expect(form.status).toBe(403);
    });
  });

  test("the version: none means 0.3, which isn't spoken; 1.0 (any patch) is; lenient accepts none", async () => {
    await using(async (s) => {
      const bare = await post(s, "/a2a", { jsonrpc: "2.0", id: 1, method: "GetExtendedAgentCard" }, OP);
      expect(bare.status).toBe(200);
      const body = (await bare.json()) as any;
      expect(body.id).toBe(1);
      expect(body.error).toMatchObject({ code: -32009, message: expect.stringContaining("A2A-Version: 1.0") });
      expect(body.error.data).toEqual([{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "VERSION_NOT_SUPPORTED", domain: "a2a-protocol.org", metadata: expect.objectContaining({ supportedVersions: "1.0" }) }]);
      for (const v of ["0.3", "1.1", "2.0", "1", "latest"]) {
        const res = (await (await post(s, "/a2a", { jsonrpc: "2.0", id: 1, method: "GetExtendedAgentCard" }, { ...OP, "A2A-Version": v })).json()) as any;
        expect(res.error?.code).toBe(-32009);
      }
      for (const v of ["1.0", "1.0.3"]) expect(((await (await post(s, "/a2a", { jsonrpc: "2.0", id: 1, method: "GetExtendedAgentCard" }, { ...OP, "A2A-Version": v })).json()) as any).result.name).toBe("finance");
      // As a request parameter, too.
      expect(((await (await post(s, "/a2a?A2A-Version=1.0", { jsonrpc: "2.0", id: 1, method: "GetExtendedAgentCard" }, OP)).json()) as any).result.name).toBe("finance");
    });
    await using(
      async (s) => {
        const bare = (await (await post(s, "/a2a", { jsonrpc: "2.0", id: 1, method: "GetExtendedAgentCard" }, OP)).json()) as any;
        expect(bare.result.name).toBe("finance");
        const old = (await (await post(s, "/a2a", { jsonrpc: "2.0", id: 1, method: "GetExtendedAgentCard" }, { ...OP, "A2A-Version": "0.3" })).json()) as any;
        expect(old.error.code).toBe(-32009);
      },
      { a2a: { ...ON, lenient: true } },
    );
  });

  test("malformed JSON is -32700 (400); a bad request is -32600 (400); an unknown method is -32601", async () => {
    await using(async (s) => {
      const broken = await post(s, "/a2a", "{not json", { ...OP, ...V1 });
      expect(broken.status).toBe(400);
      expect(await broken.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700, data: [{ reason: "JSON_PARSE" }] } });
      for (const bad of [{ id: 1, method: "GetTask" }, { jsonrpc: "2.0", id: 1 }, { jsonrpc: "2.0", id: {}, method: "GetTask" }, { jsonrpc: "2.0", id: 1, method: "GetTask", params: [1] }, JSON.stringify("text"), "7", "[]"]) {
        const res = await post(s, "/a2a", bad, { ...OP, ...V1 });
        expect(res.status).toBe(400);
        expect(((await res.json()) as any).error.code).toBe(-32600);
      }
      const unknown = await call(s, "tasks/get", { id: "x" });
      expect(unknown.status).toBe(200);
      expect(await unknown.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32601, data: [{ reason: "METHOD_NOT_FOUND" }] } });
    });
  });

  test("the push notification methods, and a push config on a send, are -32003", async () => {
    await using(async (s) => {
      for (const method of ["CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig", "ListTaskPushNotificationConfigs", "DeleteTaskPushNotificationConfig"]) {
        const res = await rpc(s, method, { taskId: "x", url: "https://client.example/hook" });
        expect(res.error).toMatchObject({ code: -32003, data: [{ reason: "PUSH_NOTIFICATION_NOT_SUPPORTED" }] });
      }
      const res = await send(s, "May", { skill: "Summarize", config: { taskPushNotificationConfig: { url: "https://client.example/hook" } } });
      expect(res.error.code).toBe(-32003);
      expect(s.calls).toEqual([]);
    });
  });

  test("tenant must be absent or empty", async () => {
    await using(async (s) => {
      expect((await rpc(s, "ListTasks", { tenant: "acme" })).error.code).toBe(-32602);
      expect((await rpc(s, "ListTasks", { tenant: "" })).result.tasks).toEqual([]);
    });
  });

  test("a batch answers each request, in order; a streaming call can't be in one", async () => {
    await using(async (s) => {
      const res = await post(s, "/a2a", [
        { jsonrpc: "2.0", id: "a", method: "ListTasks", params: {} },
        { jsonrpc: "2.0", id: "b", method: "GetTask", params: { id: "nope" } },
        { jsonrpc: "2.0", id: "c", method: "SendStreamingMessage", params: { message: message([{ text: "x" }]) } },
        { nope: true },
      ], { ...OP, ...V1 });
      expect(res.status).toBe(200);
      const out = (await res.json()) as any[];
      expect(out.map((r) => r.id)).toEqual(["a", "b", "c", null]);
      expect(out[0].result.tasks).toEqual([]);
      expect(out[1].error.code).toBe(-32001);
      expect(out[2].error.code).toBe(-32601);
      expect(out[3].error.code).toBe(-32600);
      const empty = await post(s, "/a2a", [], { ...OP, ...V1 });
      expect(empty.status).toBe(400);
    });
  });
});

describe("SendMessage", () => {
  test("text in, text artifact out: the exact shape", async () => {
    await using(async (s) => {
      const res = await send(s, "May", { skill: "Summarize" });
      expect(res).toEqual({ jsonrpc: "2.0", id: expect.any(Number), result: { task: expect.any(Object) } });
      const t = res.result.task;
      expect(t).toEqual({
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        contextId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        status: { state: "TASK_STATE_COMPLETED", timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) },
        artifacts: [{ artifactId: "output", name: "output", parts: [{ text: "Summary of May", mediaType: "text/plain" }] }],
        history: [{ messageId: expect.any(String), role: "ROLE_USER", parts: [{ text: "May", mediaType: "text/plain" }] }],
        metadata: { halo: { runId: t.id, pipeline: "Summarize", cost: expect.any(Number) } },
      });
      expect(JSON.stringify(res)).not.toContain('"kind"');
      // It is a run like any other: Studio and /api/runs show it, as the caller's.
      const runs = (await (await get(s, "/api/runs")).json()) as any[];
      expect(runs.find((r) => r.run_id === t.id)).toMatchObject({ pipeline: "Summarize", status: "completed", owner: "operator" });
      expect(((await (await get(s, `/api/runs/${t.id}`)).json()) as any).owner).toBe("operator");
    });
  });

  test("a data part supplies parameters by name, and a data artifact comes back", async () => {
    await using(async (s) => {
      const report = await send(s, "", { skill: "Report", parts: [{ data: { month: "May", region: "EMEA", ignored: 1 }, mediaType: "application/json" }] });
      expect(report.result.task.artifacts[0].parts).toEqual([{ text: "Report: May/EMEA", mediaType: "text/plain" }]);
      const lookup = await send(s, "", { skill: "Lookup", parts: [{ data: { id: "k1" } }] });
      expect(lookup.result.task.artifacts).toEqual([{ artifactId: "output", name: "output", parts: [{ data: { id: "k1", items: [1, 2, 3] }, mediaType: "application/json" }] }]);
    });
  });

  test("the skill comes from params metadata, message metadata, the entry, or the only skill; else the error names the callable ones", async () => {
    await using(
      async (s) => {
        const byParams = await send(s, "May", { skill: "Summarize" });
        expect(byParams.result.task.metadata.halo.pipeline).toBe("Summarize");
        const byMessage = await send(s, "5", { msg: { metadata: { skill: "Count" } } });
        expect(byMessage.result.task.artifacts[0].parts[0].text).toBe("count 5");
        // Parameters' metadata wins over the message's.
        const both = await send(s, "May", { skill: "Summarize", msg: { metadata: { skill: "Count" } } });
        expect(both.result.task.metadata.halo.pipeline).toBe("Summarize");
        // The entry takes a message that names none.
        const entry = await send(s, "June");
        expect(entry.result.task.artifacts[0].parts[0].text).toBe("Summary of June");
        // ...for a caller who may call it; a peer who may not gets the same as if there were no entry.
        const solo = await send(s, "June", { headers: OPS });
        expect(solo.result.task.metadata.halo.pipeline).toBe("Summarize");
      },
      { a2a: { ...ON, entry: "Summarize" } },
    );
    await using(async (s) => {
      const none = await send(s, "May", { headers: OPS });
      expect(none.error).toMatchObject({ code: -32602, message: expect.stringContaining("This agent offers: Count, Gated, Summarize") });
      const strange = await send(s, "May", { metadata: { skill: 7 } });
      expect(strange.error.code).toBe(-32602);
    });
    await using(
      async (s) => {
        // One skill to call: no need to name it.
        const only = await send(s, "5", { headers: HR });
        expect(only.result.task.artifacts[0].parts[0].text).toBe("count 5");
      },
      { discovery: { ...DISCOVERY, expose: [{ pipeline: "Count", to: ["hr"] }] } },
    );
  });

  test("a skill a peer may not call is the same error as one that doesn't exist", async () => {
    await using(async (s) => {
      const hidden = await send(s, "5", { skill: "Slow", headers: OPS });
      const missing = await send(s, "5", { skill: "Nonesuch", headers: OPS });
      const secret = await send(s, "5", { skill: "Secret", headers: OPS });
      expect(hidden.error.code).toBe(-32602);
      expect(hidden.error.message.replace("Slow", "X")).toBe(missing.error.message.replace("Nonesuch", "X"));
      expect(secret.error.message.replace("Secret", "X")).toBe(missing.error.message.replace("Nonesuch", "X"));
      expect(hidden.error.message).toContain("Count, Gated, Summarize");
      expect(hidden.error.message).not.toContain("Waiter");
      expect(s.calls).toEqual([]);
      // The operator, who may, runs it.
      expect((await send(s, "5", { skill: "Secret" })).result.task.status.state).toBe("TASK_STATE_COMPLETED");
    });
  });

  test("text fills the first parameter: JSON for one that isn't a string; missing parameters are named", async () => {
    await using(async (s) => {
      expect((await send(s, "5", { skill: "Count" })).result.task.artifacts[0].parts[0].text).toBe("count 5");
      const word = await send(s, "five", { skill: "Count" });
      expect(word.error).toMatchObject({ code: -32602, message: expect.stringMatching(/n is Number, so a text message has to be JSON/) });
      const missing = await send(s, "May", { skill: "Report" });
      expect(missing.error).toMatchObject({ code: -32602, message: expect.stringMatching(/Report: missing region.*month: String, region: String/) });
      const nothing = await send(s, "", { skill: "Count", parts: [{ data: { other: 1 } }] });
      expect(nothing.error.message).toContain("missing n");
      // A data part for the first parameter and text for the next.
      const mixed = await send(s, "", { skill: "Report", parts: [{ data: { region: "APAC" } }, { text: "June" }] });
      expect(mixed.result.task.artifacts[0].parts[0].text).toBe("Report: June/APAC");
      expect(s.calls.filter((c) => c === "report")).toHaveLength(1);
    });
  });

  test("a file in a raw part fills an Image parameter; a file out comes back as raw bytes", async () => {
    await using(async (s) => {
      const raw = PNG.toString("base64");
      const described = await send(s, "", { skill: "Describe", parts: [{ raw, filename: "dot.png", mediaType: "image/png" }, { text: "what is it" }] });
      expect(described.result.task.status.state).toBe("TASK_STATE_COMPLETED");
      expect(s.calls).toContain("describe:1");
      const kept = await send(s, "", { skill: "Keep", parts: [{ raw, mediaType: "image/png" }] });
      expect(kept.result.task.status.state).toBe("TASK_STATE_COMPLETED");
      expect(kept.result.task.artifacts[0].parts).toEqual([{ raw, mediaType: "image/png" }]);
      // Too many files, bad base64, a bad media type, and a file where there is no place for one.
      expect((await send(s, "", { skill: "Describe", parts: [{ raw, mediaType: "image/png" }, { raw, mediaType: "image/png" }] })).error.message).toMatch(/no Image, Document, Audio or Video parameter left/);
      expect((await send(s, "", { skill: "Describe", parts: [{ raw: "@@@", mediaType: "image/png" }] })).error.message).toMatch(/isn't base64/);
      expect((await send(s, "", { skill: "Describe", parts: [{ raw, mediaType: "png" }] })).error.message).toMatch(/isn't a media type/);
      expect((await send(s, "", { skill: "Summarize", parts: [{ raw, mediaType: "image/png" }] })).error.code).toBe(-32602);
      // A file named by address isn't fetched, whichever way it comes.
      const byUrl = await send(s, "", { skill: "Describe", parts: [{ url: "https://example.com/a.png", mediaType: "image/png" }] });
      expect(byUrl.error).toMatchObject({ code: -32005, data: [{ reason: "CONTENT_TYPE_NOT_SUPPORTED" }] });
      const byData = await send(s, "", { skill: "Describe", parts: [{ data: { photo: "https://example.com/a.png" } }] });
      expect(byData.error.code).toBe(-32602);
    });
  });

  test("a peer's url part is refused, and nothing runs", async () => {
    await using(async (s) => {
      const res = await send(s, "", { skill: "Count", headers: HR, parts: [{ url: "https://example.com/x", mediaType: "text/plain" }] });
      expect(res.error.code).toBe(-32005);
      expect(s.calls).toEqual([]);
    });
  });

  test("acceptedOutputModes that name nothing Halo produces are refused", async () => {
    await using(async (s) => {
      expect((await send(s, "May", { skill: "Summarize", config: { acceptedOutputModes: ["application/xml", "audio/x-fancy"] } })).error.code).toBe(-32005);
      expect(s.calls).toEqual([]);
      for (const modes of [["text/plain"], ["application/json; charset=utf-8"], ["*/*"], ["image/*"], ["application/xml", "image/png"], []]) {
        expect((await send(s, "May", { skill: "Summarize", config: { acceptedOutputModes: modes } })).result.task.status.state).toBe("TASK_STATE_COMPLETED");
      }
    });
  });

  test("contextId: a client's valid one is kept (and groups tasks); an invalid one is refused", async () => {
    await using(async (s) => {
      const a = await send(s, "May", { skill: "Summarize", msg: { contextId: "ctx-1.a:b" } });
      expect(a.result.task.contextId).toBe("ctx-1.a:b");
      expect(a.result.task.history[0].contextId).toBe("ctx-1.a:b");
      const b = await send(s, "June", { skill: "Summarize", msg: { contextId: "ctx-1.a:b" } });
      expect(b.result.task.contextId).toBe("ctx-1.a:b");
      expect(b.result.task.id).not.toBe(a.result.task.id);
      for (const bad of ["has space", "x".repeat(129), "../etc", "a/b"]) {
        const res = await send(s, "May", { skill: "Summarize", msg: { contextId: bad } });
        expect(res.error).toMatchObject({ code: -32602, message: expect.stringContaining("contextId") });
      }
      expect(s.calls).toHaveLength(2);
    });
  });

  test("the same messageId is the same task, for the same caller only", async () => {
    await using(async (s) => {
      const msg = { messageId: "m-1" };
      const one = await send(s, "May", { skill: "Summarize", msg });
      const two = await send(s, "May", { skill: "Summarize", msg });
      expect(two.result.task.id).toBe(one.result.task.id);
      expect(two.result.task.contextId).toBe(one.result.task.contextId);
      expect(two.result.task.status.state).toBe("TASK_STATE_COMPLETED");
      expect(s.calls.filter((c) => c.startsWith("summarize"))).toHaveLength(1);
      // Alice's m-1 is hers: it doesn't find the operator's task.
      const alice = await send(s, "May", { skill: "Summarize", msg, headers: ALICE });
      expect(alice.result.task.id).not.toBe(one.result.task.id);
      const aliceAgain = await send(s, "May", { skill: "Summarize", msg, headers: ALICE });
      expect(aliceAgain.result.task.id).toBe(alice.result.task.id);
      expect(s.calls.filter((c) => c.startsWith("summarize"))).toHaveLength(2);
      expect((await send(s, "May", { skill: "Summarize", msg: { messageId: "m".repeat(181) } })).error.code).toBe(-32602);
    });
  });

  test("the Halo call headers hold here too: a loop, and a bad budget", async () => {
    await using(async (s) => {
      const loop = await send(s, "May", { skill: "Summarize", headers: { ...OP, "Halo-Call-Chain": "finance/Summarize" } });
      expect(loop.error).toMatchObject({ code: -32602, message: expect.stringMatching(/already in this chain of calls/) });
      const deep = await send(s, "May", { skill: "Summarize", headers: { ...OP, "Halo-Call-Chain": "a/A,b/B,c/C,d/D" } });
      expect(deep.error.message).toMatch(/deep/);
      const budget = await send(s, "May", { skill: "Summarize", headers: { ...OP, "Halo-Budget": "lots" } });
      expect(budget.error.message).toMatch(/halo-budget must be an amount of USD/);
      const fine = await send(s, "May", { skill: "Summarize", headers: { ...OP, "Halo-Call-Chain": "hr/Report" } });
      expect(fine.result.task.status.state).toBe("TASK_STATE_COMPLETED");
      expect(s.calls.filter((c) => c.startsWith("summarize"))).toHaveLength(1);
    });
  });

  test("returnImmediately answers at once (submitted), then GetTask follows the task to its end", async () => {
    await using(async (s) => {
      const res = await send(s, "5", { skill: "Slow", config: { returnImmediately: true } });
      const t = res.result.task;
      expect(t.status.state).toBe("TASK_STATE_SUBMITTED");
      expect(t.artifacts).toBeUndefined();
      const working = await getTask(s, t.id);
      expect(working.result.status.state).toBe("TASK_STATE_WORKING");
      s.release();
      const done = await until(async () => {
        const r = (await getTask(s, t.id)).result;
        return r.status.state === "TASK_STATE_COMPLETED" && r;
      }, "the task to complete");
      expect(done.artifacts[0].parts[0].text).toBe("slow done");
    });
  });

  test("a blocking send waits at most blockMs, then answers with the task as it is", async () => {
    await using(
      async (s) => {
        const t0 = Date.now();
        const t = await task(s, "Slow", "5");
        expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
        expect(Date.now() - t0).toBeLessThan(2000);
        expect(t.status.state).toBe("TASK_STATE_WORKING");
        expect(t.artifacts).toBeUndefined();
        s.release();
        await until(async () => (await getTask(s, t.id)).result.status.state === "TASK_STATE_COMPLETED", "completion");
      },
      { a2a: { ...ON, blockMs: 150 } },
    );
  });

  test("a task that fails is FAILED with the error; one that halts is REJECTED with its condition", async () => {
    await using(async (s) => {
      const failed = await task(s, "Boom", "1");
      expect(failed.status.state).toBe("TASK_STATE_FAILED");
      expect(textOfStatus(failed)).toContain("the model fell over");
      expect(failed.status.message).toMatchObject({ role: "ROLE_AGENT", taskId: failed.id, contextId: failed.contextId, messageId: expect.any(String) });
      expect(failed.artifacts).toBeUndefined();
      const halted = await task(s, "Halting", "1");
      expect(halted.status.state).toBe("TASK_STATE_REJECTED");
      expect(textOfStatus(halted)).toMatch(/Halting halted: its gate "context\.data\.c == "never"" closed/);
      // Later reads agree.
      expect((await getTask(s, failed.id)).result.status.state).toBe("TASK_STATE_FAILED");
      expect((await getTask(s, halted.id)).result.status.state).toBe("TASK_STATE_REJECTED");
    });
  });
});

describe("tasks that wait", () => {
  test("a yield is INPUT_REQUIRED, says a person at this instance answers it, and the operator gets the link in metadata", async () => {
    await using(async (s) => {
      const t = await task(s, "Gated", "release notes");
      expect(t.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
      expect(textOfStatus(t)).toContain("Publish this draft?");
      expect(textOfStatus(t)).toContain("A person at this instance answers this, not the calling agent.");
      const link = t.metadata.halo.approveUrl as string;
      expect(t.metadata.halo).toEqual({ runId: t.id, pipeline: "Gated", waitingFor: "yield", approveUrl: link });
      expect(link).toMatch(new RegExp(`/approve/${t.id}\\?sig=[0-9a-f]{32}$`));
      // The link is the real one.
      expect(link).toBe((await s.approvalUrl(t.id))!);
    });
  });

  test("a peer is never given an approval link, anywhere", async () => {
    await using(async (s) => {
      const res = await rpc(s, "SendMessage", { message: message([{ text: "notes" }]), metadata: { skill: "Gated" } }, HR);
      const t = res.result.task;
      expect(t.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
      expect(t.metadata.halo).toEqual({ runId: t.id, pipeline: "Gated", waitingFor: "yield" });
      const everything = [JSON.stringify(res), JSON.stringify(await getTask(s, t.id, HR)), JSON.stringify(await rpc(s, "ListTasks", {}, HR))].join("\n");
      expect(everything).not.toContain("/approve/");
      expect(everything).not.toContain("sig=");
      expect(everything).not.toContain("approveUrl");
      // The operator's view of the same task has it.
      expect(((await getTask(s, t.id)).result.metadata.halo as any).approveUrl).toContain(`/approve/${t.id}?sig=`);
    });
  });

  test("a follow-up to a yield is not an answer by default: the task is told so and stays paused", async () => {
    await using(async (s) => {
      const t = await task(s, "Gated", "notes");
      const res = await rpc(s, "SendMessage", { message: message([{ text: "approve" }], { taskId: t.id }) });
      expect(res.result.task.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
      expect(textOfStatus(res.result.task)).toMatch(/Publish this draft\?.*answered by a person at this instance, not by the calling agent/);
      const paused = (await (await get(s, `/api/runs/${t.id}`)).json()) as any;
      expect(paused.paused.waitingFor).toBe("yield");
      expect(s.calls).not.toContain("publish");
      // The follow-up is in the task's history.
      expect(res.result.task.history.map((m: any) => m.parts[0].text)).toEqual(["notes", "approve"]);
    });
  });

  test("with answerGates, the operator (or a user who owns the run) can answer a yield; a peer never can; nobody else's", async () => {
    await using(
      async (s) => {
        const t = await task(s, "Gated", "notes");
        const answered = await rpc(s, "SendMessage", { message: message([{ text: "approve" }], { taskId: t.id }) });
        expect(answered.result.task.status.state).toBe("TASK_STATE_COMPLETED");
        expect(answered.result.task.artifacts[0].parts[0].text).toBe("Published: Draft about notes");
        // A rejection halts it.
        const t2 = await task(s, "Gated", "other");
        const rejected = await rpc(s, "SendMessage", { message: message([{ text: "reject" }], { taskId: t2.id }) });
        expect(rejected.result.task.status.state).toBe("TASK_STATE_REJECTED");
        expect(s.calls.filter((c) => c === "publish")).toHaveLength(1);

        const mine = await task(s, "Gated", "alice's", ALICE);
        const bobs = await rpc(s, "SendMessage", { message: message([{ text: "approve" }], { taskId: mine.id }) }, BOB);
        expect(bobs.error.code).toBe(-32001);
        const hers = await rpc(s, "SendMessage", { message: message([{ data: { approved: true, action: "approve" } }], { taskId: mine.id }) }, ALICE);
        expect(hers.result.task.status.state).toBe("TASK_STATE_COMPLETED");

        // A peer asks for the same and is told it is not its to answer.
        const theirs = await task(s, "Gated", "peer's", HR);
        const peer = await rpc(s, "SendMessage", { message: message([{ text: "approve" }], { taskId: theirs.id }) }, HR);
        expect(peer.result.task.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
        expect(textOfStatus(peer.result.task)).toContain("not by the calling agent");
        expect(s.calls.filter((c) => c === "publish")).toHaveLength(2);
        // Not even the operator's own token on a peer's task, as the operator doesn't own it.
        const byOperator = await rpc(s, "SendMessage", { message: message([{ text: "approve" }], { taskId: theirs.id }) });
        expect(byOperator.result.task.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
        expect(s.calls.filter((c) => c === "publish")).toHaveLength(2);
      },
      { a2a: { ...ON, answerGates: true } },
    );
  });

  test("a task waiting on ~> listen names the event, and a message answers it", async () => {
    await using(async (s) => {
      const t = await task(s, "Waiter", "invoice", HR);
      expect(t.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
      expect(textOfStatus(t)).toMatch(/Waiting for the event "Payment"\. Send a message to this task/);
      expect(t.metadata.halo.waitingFor).toBe("Payment");
      expect(t.metadata.halo.approveUrl).toBeUndefined();
      // A wrong context is refused; the right message goes through, as the event's payload.
      const wrong = await rpc(s, "SendMessage", { message: message([{ data: { paid: 1 } }], { taskId: t.id, contextId: "somewhere-else" }) }, HR);
      expect(wrong.error.code).toBe(-32602);
      const msg = message([{ data: { amount: 42 } }], { taskId: t.id, contextId: t.contextId });
      const done = await rpc(s, "SendMessage", { message: msg }, HR);
      expect(done.result.task.status.state).toBe("TASK_STATE_COMPLETED");
      expect(done.result.task.artifacts[0].parts[0].text).toBe('Paid: {"amount":42}');
      expect(done.result.task.history.map((m: any) => m.parts[0].data ?? m.parts[0].text)).toEqual(["invoice", { amount: 42 }]);
      // Sent again (a retry), it isn't an error and it doesn't run anything twice.
      const retry = await rpc(s, "SendMessage", { message: msg }, HR);
      expect(retry.result.task.status.state).toBe("TASK_STATE_COMPLETED");
      expect(s.calls.filter((c) => c === "finish")).toHaveLength(1);
      // A finished task takes no more messages.
      const late = await rpc(s, "SendMessage", { message: message([{ text: "more" }], { taskId: t.id }) }, HR);
      expect(late.error).toMatchObject({ code: -32004, message: expect.stringContaining("a finished task takes no more messages"), data: [{ reason: "UNSUPPORTED_OPERATION" }] });
    });
  });

  test("text answers a listen too, as a word becomes an event", async () => {
    await using(async (s) => {
      const t = await task(s, "Waiter", "invoice", HR);
      const done = await rpc(s, "SendMessage", { message: message([{ text: '{"amount": 7}' }], { taskId: t.id }) }, HR);
      expect(done.result.task.artifacts[0].parts[0].text).toBe('Paid: {"amount":7}');
      const t2 = await task(s, "Waiter", "invoice", HR);
      const word = await rpc(s, "SendMessage", { message: message([{ text: "paid" }], { taskId: t2.id }) }, HR);
      expect(word.result.task.artifacts[0].parts[0].text).toContain('"action":"paid"');
      const empty = await task(s, "Waiter", "invoice", HR);
      expect((await rpc(s, "SendMessage", { message: message([{ raw: "AAAA" }], { taskId: empty.id }) }, HR)).error.code).toBe(-32602);
    });
  });

  test("a message to a task that is still working changes nothing and says so", async () => {
    await using(
      async (s) => {
        const t = await task(s, "Slow", "1");
        const res = await rpc(s, "SendMessage", { message: message([{ text: "hurry" }], { taskId: t.id }), configuration: { returnImmediately: true } });
        expect(res.result.task.status.state).toBe("TASK_STATE_WORKING");
        expect(textOfStatus(res.result.task)).toContain("still working");
        expect(s.calls.filter((c) => c === "slow")).toHaveLength(1);
      },
      { a2a: { ...ON, blockMs: 100 } },
    );
  });

  test("a connection is AUTH_REQUIRED, made out of band: the operator may be given the link, a peer never", async () => {
    await using(async (s) => {
      const op = await task(s, "Linked", "x");
      expect(op.status.state).toBe("TASK_STATE_AUTH_REQUIRED");
      expect(textOfStatus(op)).toMatch(/Waiting for the connection "Acme", which must be made out of band by a person at this instance/);
      expect(op.metadata.halo.waitingFor).toBe("connect:Acme");
      expect(op.metadata.halo.connectUrl).toMatch(/\/connect\/[\w-]+\/Acme\?exp=\d+&sig=[0-9a-f]{32}$/);
      expect(textOfStatus(op)).toContain(op.metadata.halo.connectUrl);
      // A message can't make the connection.
      const poke = await rpc(s, "SendMessage", { message: message([{ text: "here is my token" }], { taskId: op.id }) });
      expect(poke.result.task.status.state).toBe("TASK_STATE_AUTH_REQUIRED");
      expect(textOfStatus(poke.result.task)).toContain("out of band");

      const peer = await task(s, "Linked", "x", HR);
      expect(peer.status.state).toBe("TASK_STATE_AUTH_REQUIRED");
      expect(JSON.stringify(peer)).not.toMatch(/connectUrl|\/connect\/|sig=/);
      expect(textOfStatus(peer)).not.toContain("http");
    });
  });
});

describe("GetTask, ListTasks and CancelTask", () => {
  test("GetTask: history length, unknown ids, and someone else's task all read the same", async () => {
    await using(async (s) => {
      const t = await task(s, "Summarize", "May");
      expect((await getTask(s, t.id)).result.history).toHaveLength(1);
      expect((await getTask(s, t.id, OP, { historyLength: 0 })).result.history).toBeUndefined();
      expect((await getTask(s, t.id, OP, { historyLength: 5 })).result.history).toHaveLength(1);
      expect((await getTask(s, t.id, OP, { historyLength: -1 })).error.code).toBe(-32602);
      expect((await getTask(s, t.id, OP, { historyLength: 1.5 })).error.code).toBe(-32602);
      expect((await rpc(s, "GetTask", {})).error.code).toBe(-32602);

      const mine = await task(s, "Summarize", "June", ALICE);
      const unknown = await getTask(s, "00000000-0000-0000-0000-000000000000", ALICE);
      const foreign = await getTask(s, t.id, ALICE);
      const other = await getTask(s, mine.id, BOB);
      for (const miss of [unknown, foreign, other]) expect(miss.error).toMatchObject({ code: -32001, message: "Task not found", data: [{ reason: "TASK_NOT_FOUND" }] });
      // Ids that aren't ids never reach the run store.
      for (const id of ["../../etc/passwd", "a/b", "", "x".repeat(200)]) expect((await getTask(s, id)).error.code).toBe(id ? -32001 : -32602);
      // An admin sees anyone's.
      expect((await getTask(s, mine.id)).result.id).toBe(mine.id);
    });
  });

  test("peers see only their own tasks; the operator sees theirs too", async () => {
    await using(async (s) => {
      const hr = await task(s, "Count", "1", HR);
      const ops = await task(s, "Count", "2", OPS);
      expect((await getTask(s, hr.id, HR)).result.id).toBe(hr.id);
      expect((await getTask(s, hr.id, OPS)).error.code).toBe(-32001);
      expect((await getTask(s, ops.id, HR)).error.code).toBe(-32001);
      expect(((await rpc(s, "ListTasks", {}, HR)).result.tasks as any[]).map((t) => t.id)).toEqual([hr.id]);
      expect(((await rpc(s, "ListTasks", {}, OPS)).result.tasks as any[]).map((t) => t.id)).toEqual([ops.id]);
      expect(((await rpc(s, "ListTasks", {})).result.tasks as any[]).map((t) => t.id).sort()).toEqual([hr.id, ops.id].sort());
      expect((await rpc(s, "CancelTask", { id: hr.id }, OPS)).error.code).toBe(-32001);
    });
  });

  test("ListTasks: filters, paging with tokens, an empty last token, no artifacts unless asked, only your own", async () => {
    await using(async (s) => {
      const a1 = await task(s, "Summarize", "a1", ALICE);
      const a2 = (await send(s, "a2", { skill: "Summarize", headers: ALICE, msg: { contextId: "alice-ctx" } })).result.task;
      const a3 = (await send(s, "a3", { skill: "Summarize", headers: ALICE, msg: { contextId: "alice-ctx" } })).result.task;
      const a4 = await task(s, "Boom", "1", { ...ALICE });
      const b1 = await task(s, "Summarize", "b1", BOB);
      expect(a4.status.state).toBe("TASK_STATE_FAILED");

      const list = async (params: Record<string, unknown>, h = ALICE) => (await rpc(s, "ListTasks", params, h)).result;
      const all = await list({});
      expect(all).toMatchObject({ pageSize: 50, totalSize: 4, nextPageToken: "" });
      expect(all.tasks.map((t: any) => t.id)).not.toContain(b1.id);
      // The tasks are the most recently updated first.
      const stamps = all.tasks.map((t: any) => t.status.timestamp);
      expect([...stamps].sort().reverse()).toEqual(stamps);
      expect(all.tasks.every((t: any) => !("artifacts" in t))).toBe(true);
      expect((await list({ includeArtifacts: true })).tasks.filter((t: any) => t.artifacts)).toHaveLength(3);

      expect((await list({ contextId: "alice-ctx" })).tasks.map((t: any) => t.id).sort()).toEqual([a2.id, a3.id].sort());
      expect((await list({ status: "TASK_STATE_FAILED" })).tasks.map((t: any) => t.id)).toEqual([a4.id]);
      expect((await list({ status: "TASK_STATE_WORKING" })).tasks).toEqual([]);
      expect((await list({ status: "TASK_STATE_COMPLETED" })).totalSize).toBe(3);
      const future = await list({ statusTimestampAfter: new Date(Date.now() + 60_000).toISOString() });
      expect(future).toEqual({ tasks: [], nextPageToken: "", pageSize: 50, totalSize: 0 });
      expect((await list({ statusTimestampAfter: "2000-01-01T00:00:00Z" })).totalSize).toBe(4);

      // Paging.
      const p1 = await list({ pageSize: 3 });
      expect(p1).toMatchObject({ pageSize: 3, totalSize: 4 });
      expect(p1.tasks).toHaveLength(3);
      expect(p1.nextPageToken).toMatch(/^[\w-]+$/);
      const p2 = await list({ pageSize: 3, pageToken: p1.nextPageToken });
      expect(p2.tasks).toHaveLength(1);
      expect(p2.nextPageToken).toBe("");
      expect([...p1.tasks, ...p2.tasks].map((t: any) => t.id).sort()).toEqual([a1.id, a2.id, a3.id, a4.id].sort());
      // A task started after the first page doesn't shift the later ones.
      await task(s, "Summarize", "a5", ALICE);
      expect((await list({ pageSize: 3, pageToken: p1.nextPageToken })).tasks.map((t: any) => t.id)).toEqual(p2.tasks.map((t: any) => t.id));

      // The operator sees everyone's.
      expect((await rpc(s, "ListTasks", { pageSize: 100 })).result.totalSize).toBeGreaterThanOrEqual(6);
      expect((await rpc(s, "ListTasks", { contextId: b1.contextId }, BOB)).result.tasks.map((t: any) => t.id)).toEqual([b1.id]);

      for (const bad of [{ pageSize: 0 }, { pageSize: 101 }, { pageSize: "ten" }, { pageSize: 1.5 }, { status: "TASK_STATE_RUNNING" }, { pageToken: "garbage" }, { pageToken: 5 }, { statusTimestampAfter: "yesterday" }, { includeArtifacts: "yes" }, { historyLength: -2 }, { contextId: 3 }]) {
        expect((await rpc(s, "ListTasks", bad, ALICE)).error?.code).toBe(-32602);
      }
    });
  });

  test("ListTasks answers history by historyLength", async () => {
    await using(async (s) => {
      await task(s, "Summarize", "May");
      expect((await rpc(s, "ListTasks", {})).result.tasks[0].history).toHaveLength(1);
      expect((await rpc(s, "ListTasks", { historyLength: 0 })).result.tasks[0].history).toBeUndefined();
    });
  });

  test("CancelTask stops a running task, and stays canceled; canceling again is the same; a finished task can't be canceled", async () => {
    await using(
      async (s) => {
        const t = await task(s, "Slow", "1");
        expect(t.status.state).toBe("TASK_STATE_WORKING");
        const canceled = await rpc(s, "CancelTask", { id: t.id });
        expect(canceled.result.status.state).toBe("TASK_STATE_CANCELED");
        expect(textOfStatus(canceled.result)).toBe("The task was canceled.");
        expect(canceled.result.id).toBe(t.id);
        expect((await rpc(s, "CancelTask", { id: t.id })).result.status.state).toBe("TASK_STATE_CANCELED");
        s.release();
        await Bun.sleep(50);
        expect((await getTask(s, t.id)).result.status.state).toBe("TASK_STATE_CANCELED");
        expect(((await rpc(s, "ListTasks", { status: "TASK_STATE_CANCELED" })).result.tasks as any[]).map((x) => x.id)).toEqual([t.id]);
        // The run itself was stopped, not only relabeled.
        const run = (await (await get(s, `/api/runs/${t.id}`)).json()) as any;
        expect(run.running).toBe(false);
        expect(run.controls.stopped).toBe(true);

        const done = await task(s, "Summarize", "May");
        const refused = await rpc(s, "CancelTask", { id: done.id });
        expect(refused.error).toMatchObject({ code: -32002, message: expect.stringContaining("already completed"), data: [{ reason: "TASK_NOT_CANCELABLE" }] });
        const failed = await task(s, "Boom", "1");
        expect((await rpc(s, "CancelTask", { id: failed.id })).error.code).toBe(-32002);
        expect((await rpc(s, "CancelTask", { id: "00000000-0000-0000-0000-000000000000" })).error.code).toBe(-32001);
        expect((await rpc(s, "CancelTask", {})).error.code).toBe(-32602);
      },
      { a2a: { ...ON, blockMs: 100 } },
    );
  });

  test("CancelTask on a task waiting for a person rejects the answer; on one waiting for an event it ends the run", async () => {
    await using(async (s) => {
      const gated = await task(s, "Gated", "notes");
      expect(gated.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
      const canceled = await rpc(s, "CancelTask", { id: gated.id });
      expect(canceled.result.status.state).toBe("TASK_STATE_CANCELED");
      expect(s.calls).not.toContain("publish");
      // Its approval link no longer answers anything.
      expect(await s.approvalUrl(gated.id)).toBeUndefined();
      expect((await getTask(s, gated.id)).result.status.state).toBe("TASK_STATE_CANCELED");

      const waiter = await task(s, "Waiter", "invoice", HR);
      expect((await rpc(s, "CancelTask", { id: waiter.id }, OPS)).error.code).toBe(-32001);
      const ended = await rpc(s, "CancelTask", { id: waiter.id }, HR);
      expect(ended.result.status.state).toBe("TASK_STATE_CANCELED");
      expect(s.calls).not.toContain("finish");
      expect((await getTask(s, waiter.id, HR)).result.status.state).toBe("TASK_STATE_CANCELED");
      // A message to it now is to a finished task.
      expect((await rpc(s, "SendMessage", { message: message([{ text: "paid" }], { taskId: waiter.id }) }, HR)).error.code).toBe(-32004);
      const resumed = await rpc(s, "SendMessage", { message: message([{ text: "x" }], { taskId: gated.id }) });
      expect(resumed.error.code).toBe(-32004);

      const linked = await task(s, "Linked", "x");
      expect((await rpc(s, "CancelTask", { id: linked.id })).result.status.state).toBe("TASK_STATE_CANCELED");
    });
  });
});

describe("streaming", () => {
  test("a normal run: the task, then the artifact, then COMPLETED, and the stream closes", async () => {
    await using(async (s) => {
      const res = await stream(s, "Summarize", "May");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      const evs = await events(res).all();
      expect(evs.length).toBeGreaterThanOrEqual(3);
      for (const e of evs) {
        expect(Object.keys(e).sort()).toEqual(["id", "jsonrpc", "result"]);
        expect(Object.keys(e.result)).toHaveLength(1);
      }
      expect(kindOf(evs[0])).toBe("task");
      const t = evs[0].result.task;
      expect(t.status.state).toBe("TASK_STATE_WORKING");
      expect(t.artifacts).toBeUndefined();
      const kinds = evs.map(kindOf);
      expect(kinds.at(-1)).toBe("statusUpdate");
      expect(kinds.at(-2)).toBe("artifactUpdate");
      expect(evs.at(-1).result.statusUpdate).toMatchObject({ taskId: t.id, contextId: t.contextId, status: { state: "TASK_STATE_COMPLETED" } });
      expect(evs.at(-2).result.artifactUpdate).toEqual({ taskId: t.id, contextId: t.contextId, artifact: { artifactId: "output", name: "output", parts: [{ text: "Summary of May", mediaType: "text/plain" }] }, lastChunk: true });
      // Anything between is progress.
      for (const e of evs.slice(1, -2)) expect(e.result.statusUpdate.status.state).toBe("TASK_STATE_WORKING");
      expect((await getTask(s, t.id)).result.status.state).toBe("TASK_STATE_COMPLETED");
    });
  });

  test("a slow run reports its stage; a second stream joins midway and both see the end, in order", async () => {
    await using(async (s) => {
      const first = events(await stream(s, "Slow", "1"));
      const e0 = await first.next();
      expect(kindOf(e0)).toBe("task");
      const id = e0.result.task.id;
      const e1 = await first.next();
      expect(e1.result.statusUpdate).toMatchObject({ taskId: id, status: { state: "TASK_STATE_WORKING", message: { role: "ROLE_AGENT", parts: [{ text: expect.stringMatching(/^Running stage \d+: Writer\.slow$/) }] } } });

      const second = events(await call(s, "SubscribeToTask", { id }));
      const s0 = await second.next();
      expect(kindOf(s0)).toBe("task");
      expect(s0.result.task).toMatchObject({ id, status: { state: "TASK_STATE_WORKING" } });
      s.release();
      const a = [e0, e1, ...(await first.all())];
      const b = [s0, ...(await second.all())];
      const tail = (evs: any[]) => evs.slice(evs.findIndex((e) => kindOf(e) === "artifactUpdate")).map((e) => [kindOf(e), stateOf(e) ?? e.result.artifactUpdate.artifact.parts[0].text]);
      expect(tail(a)).toEqual([["artifactUpdate", "slow done"], ["statusUpdate", "TASK_STATE_COMPLETED"]]);
      expect(tail(b)).toEqual(tail(a));
      expect(a.at(-1).result.statusUpdate.status.state).toBe("TASK_STATE_COMPLETED");
    });
  });

  test("subscribing to a finished task is refused (a JSON-RPC error, not a stream); to an unknown or foreign one, not found", async () => {
    await using(async (s) => {
      const t = await task(s, "Summarize", "May");
      const res = await call(s, "SubscribeToTask", { id: t.id });
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(((await res.json()) as any).error).toMatchObject({ code: -32004, data: [{ reason: "UNSUPPORTED_OPERATION" }] });
      expect((await rpc(s, "SubscribeToTask", { id: t.id }, ALICE)).error.code).toBe(-32001);
      expect((await rpc(s, "SubscribeToTask", { id: "nope" })).error.code).toBe(-32001);
      expect((await rpc(s, "SubscribeToTask", {})).error.code).toBe(-32602);
    });
  });

  test("a client that goes away doesn't cancel the task", async () => {
    await using(async (s) => {
      const evs = events(await stream(s, "Slow", "1"));
      const t = (await evs.next()).result.task;
      await evs.cancel();
      await Bun.sleep(100);
      expect((await getTask(s, t.id)).result.status.state).toBe("TASK_STATE_WORKING");
      s.release();
      const done = await until(async () => {
        const r = (await getTask(s, t.id)).result;
        return r.status.state === "TASK_STATE_COMPLETED" && r;
      }, "the task to complete");
      expect(done.artifacts[0].parts[0].text).toBe("slow done");
      // Another can still follow a task whose first stream is gone.
      const again = await call(s, "SubscribeToTask", { id: t.id });
      expect(((await again.json()) as any).error.code).toBe(-32004);
    });
  });

  test("a task that waits for a person ends the stream (INPUT_REQUIRED); a subscriber stays to see it answered", async () => {
    await using(async (s) => {
      const evs = await events(await stream(s, "Gated", "notes")).all();
      expect(kindOf(evs[0])).toBe("task");
      expect(evs.at(-1).result.statusUpdate.status).toMatchObject({ state: "TASK_STATE_INPUT_REQUIRED", message: { parts: [{ text: expect.stringContaining("Publish this draft?") }] } });
      expect(evs.at(-1).result.statusUpdate.status.message.taskId).toBe(evs[0].result.task.id);
      const id = evs[0].result.task.id;

      // Subscribing to it keeps the stream open until it is answered.
      const sub = events(await call(s, "SubscribeToTask", { id }));
      const first = await sub.next();
      expect(first.result.task.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
      // The read that loses the race stays pending: it is the next event, and must not be read twice.
      const pending = sub.next();
      const quiet = await Promise.race([pending, Bun.sleep(400).then(() => "quiet")]);
      expect(quiet).toBe("quiet");
      const answered = await post(s, `/api/runs/${id}/signal`, { answer: "approve" });
      expect(answered.status).toBe(202);
      const rest = [await pending, ...(await sub.all())];
      expect(rest.map(kindOf).slice(-2)).toEqual(["artifactUpdate", "statusUpdate"]);
      expect(rest.at(-1).result.statusUpdate.status.state).toBe("TASK_STATE_COMPLETED");
      expect(rest.some((e) => stateOf(e) === "TASK_STATE_WORKING")).toBe(true);
    });
  });

  test("a peer's stream carries no approval link", async () => {
    await using(async (s) => {
      const res = events(await stream(s, "Gated", "notes", HR));
      await res.all();
      const text = res.raw.join("\n");
      expect(text).toContain("TASK_STATE_INPUT_REQUIRED");
      expect(text).not.toContain("approve");
      expect(text).not.toContain("sig=");
    });
  });

  test("a streaming send to a paused task answers the gate's refusal and closes; to a listen it continues the task", async () => {
    await using(async (s) => {
      const gated = await task(s, "Gated", "notes");
      const refused = await call(s, "SendStreamingMessage", { message: message([{ text: "approve" }], { taskId: gated.id }) });
      const evs = await events(refused).all();
      expect(evs).toHaveLength(1);
      expect(evs[0].result.task.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
      expect(textOfStatus(evs[0].result.task)).toContain("not by the calling agent");

      const waiter = await task(s, "Waiter", "invoice", HR);
      const cont = await rpc(s, "SendStreamingMessage", {}, HR);
      expect(cont.error.code).toBe(-32602);
      const stream2 = await call(s, "SendStreamingMessage", { message: message([{ data: { amount: 1 } }], { taskId: waiter.id }) }, HR);
      const out = await events(stream2).all();
      expect(out.at(-1).result.statusUpdate.status.state).toBe("TASK_STATE_COMPLETED");
      expect(out.at(-2).result.artifactUpdate.artifact.parts[0].text).toBe('Paid: {"amount":1}');
    });
  });

  test("streaming off: SendStreamingMessage and SubscribeToTask are UnsupportedOperationError, and the card says so", async () => {
    await using(
      async (s) => {
        const sent = await rpc(s, "SendStreamingMessage", { message: message([{ text: "May" }]), metadata: { skill: "Summarize" } });
        expect(sent.error).toMatchObject({ code: -32004, data: [{ reason: "UNSUPPORTED_OPERATION" }] });
        expect((await rpc(s, "SubscribeToTask", { id: "x" })).error.code).toBe(-32004);
        expect(s.calls).toEqual([]);
        expect((await send(s, "May", { skill: "Summarize" })).result.task.status.state).toBe("TASK_STATE_COMPLETED");
      },
      { a2a: { ...ON, streaming: false } },
    );
  });

  test("a bad streaming request is a JSON-RPC error before any stream", async () => {
    await using(async (s) => {
      const res = await call(s, "SendStreamingMessage", { message: message([{ text: "x" }]), metadata: { skill: "Nope" } });
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(((await res.json()) as any).error.code).toBe(-32602);
      const bare = await post(s, "/a2a", { jsonrpc: "2.0", id: 1, method: "SendStreamingMessage", params: {} }, OP);
      expect(((await bare.json()) as any).error.code).toBe(-32009);
    });
  });
});

describe("what A2A keeps", () => {
  test("contexts, history and cancellations survive a restart", async () => {
    const dir = mkdtempSync(join(tmp, "restart-"));
    const first = await serve({}, dir);
    let canceledId: string;
    let doneId: string;
    try {
      const done = (await send(first, "May", { skill: "Summarize", msg: { contextId: "keep-me" } })).result.task;
      doneId = done.id;
      const slow = await task(first, "Slow", "1", OP, { returnImmediately: true });
      canceledId = slow.id;
      await rpc(first, "CancelTask", { id: canceledId });
    } finally {
      first.release();
      await first.stop();
    }
    expect(existsSync(join(dir, ".halo", "a2a-tasks.json"))).toBe(true);
    const again = await serve({}, dir);
    try {
      const t = (await getTask(again, doneId!)).result;
      expect(t.contextId).toBe("keep-me");
      expect(t.status.state).toBe("TASK_STATE_COMPLETED");
      expect(t.history).toHaveLength(1);
      expect(t.artifacts[0].parts[0].text).toBe("Summary of May");
      expect((await getTask(again, canceledId!)).result.status.state).toBe("TASK_STATE_CANCELED");
      expect((await rpc(again, "ListTasks", { contextId: "keep-me" })).result.totalSize).toBe(1);
    } finally {
      again.release();
      await again.stop();
    }
  });

  test("a run started through the API is a task whose context is its own id", async () => {
    await using(async (s) => {
      const res = (await (await post(s, "/api/pipelines/Summarize/runs", { args: { month: "May" }, wait: true })).json()) as any;
      const t = (await getTask(s, res.runId)).result;
      expect(t).toMatchObject({ id: res.runId, contextId: res.runId, status: { state: "TASK_STATE_COMPLETED" } });
      expect(t.history).toBeUndefined();
      expect(t.artifacts[0].parts[0].text).toBe("Summary of May");
      // Alice can't see the operator's run.
      expect((await getTask(s, res.runId, ALICE)).error.code).toBe(-32001);
    });
  });
});

describe("configuration", () => {
  test("a bad a2a block is refused at startup, every problem listed", async () => {
    const bad = (a2a: unknown) => serve({ a2a: a2a as any });
    await expect(bad({ enabled: true, entry: "Nope", blockMs: 0, streaming: "yes", wat: 1, provider: { organization: "Acme" }, documentationUrl: "ftp://x" })).rejects.toThrow(
      /Problems with a2a:[\s\S]*a2a\.wat isn't a setting[\s\S]*a2a\.streaming is true or false[\s\S]*a2a\.documentationUrl is an http\(s\) URL[\s\S]*a2a\.provider is[\s\S]*a2a\.entry names Nope, which this instance doesn't serve[\s\S]*a2a\.blockMs is a number/,
    );
    await expect(bad("yes")).rejects.toThrow(/a2a is an object/);
    await expect(bad({ enabled: true, name: "" })).rejects.toThrow(/a2a\.name is a non-empty string/);
    await expect(bad({ enabled: true, blockMs: 999_999 })).rejects.toThrow(/a2a\.blockMs/);
    // Valid ones start.
    const ok = await serve({ a2a: { enabled: true, entry: "Summarize", blockMs: 1000 } });
    await ok.stop();
  });

  test("a2a with a package is ignored (a package serves its own endpoints), and answerGates warns", async () => {
    const warnings: string[] = [];
    const s = await serve({ a2a: { ...ON, answerGates: true }, logger: { ...quiet, warn: (m: string) => void warnings.push(m) } });
    await s.stop();
    expect(warnings.join("\n")).toMatch(/a2a\.answerGates is on/);
  });
});

describe("keepalive", () => {
  test("a stream sends a comment now and then, so a proxy doesn't cut it", async () => {
    const view: RunView = { runId: "r1", pipeline: "P", status: "running", updatedAt: Date.now() };
    const dir = mkdtempSync(join(tmp, "fake-"));
    const backend: A2ABackend = {
      settings: a2aSettings({ enabled: true }, "fake"),
      version: "0.0.0",
      url: () => "http://localhost",
      tasks: new TaskIndex(join(dir, "t.json")),
      logger: quiet,
      pipelines: () => [],
      start: async () => ({ runId: "r1", duplicate: false }),
      load: async () => view,
      ownerOf: async () => "operator",
      list: async () => [],
      settled: () => new Promise(() => {}),
      answer: async () => ({ error: "no" }),
      stop: () => false,
      discard: async () => false,
      watch: () => () => {},
      readBlob: async () => undefined,
    };
    const a2a = createA2AServer(backend, { keepaliveMs: 20 });
    const res = await a2a.handle(new Request("http://localhost/a2a", { method: "POST", headers: { "A2A-Version": "1.0", "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SubscribeToTask", params: { id: "r1" } }) }), { owner: "operator", admin: true });
    const evs = events(res);
    expect(kindOf(await evs.next())).toBe("task");
    await until(async () => evs.raw.some((c) => c.startsWith(": keepalive")) || (await Promise.race([evs.next(), Bun.sleep(30)]), evs.raw.some((c) => c.startsWith(": keepalive"))), "a keepalive");
    expect(evs.raw.some((c) => c === ": keepalive")).toBe(true);
    a2a.close();
    expect(await evs.next()).toBeUndefined();
  });
});
