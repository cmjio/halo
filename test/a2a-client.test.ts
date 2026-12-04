import { afterAll, describe, expect, test } from "bun:test";
import { chooseInterface, pinOf } from "../src/a2a/client";
import { createA2AProvider, type A2AProviderOptions } from "../src/a2a/provider";
import { a2aKey, type A2aPins, type AgentCard, type Message } from "../src/a2a/types";
import { parse } from "../src/parser/index";
import type { Arg, ToolDeclaration } from "../src/parser/types";
import { checkFence } from "../src/fence";
import { formatPlan, plan } from "../src/plan";
import { HaloError } from "../src/runtime/errors";
import { MediaBytes } from "../src/runtime/media";
import { HaloRuntime, MemoryRunStore } from "../src/runtime/runtime";
import type { ToolAuth } from "../src/runtime/oauth";
import type { ToolCall, ToolMethod, ToolServices } from "../src/runtime/tools";
import { fakeAgent, rpcFailure, stopAgents, textIn, TOKEN, type FakeAgent, type FakeOptions, type FakeTask } from "./a2a-fake-agent";

afterAll(stopAgents);

const quiet = { log() {}, warn() {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (done: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await sleep(5);
  if (!done()) throw new Error("timed out waiting");
};

// ── Calling the provider directly ──

const decl = (name = "Benefits", argList: Arg[] = []): ToolDeclaration => ({ name, provider: "A2A", args: [], namedArgs: {}, argList });

function callOf(method: string, settings: Record<string, unknown>, extra: Partial<ToolCall> = {}): ToolCall {
  return { tool: decl(), method, positional: [], named: {}, config: (k) => settings[String(k)], viaAgent: false, signal: new AbortController().signal, idempotencyKey: "idem-1", ...extra };
}

interface Spy extends ToolServices {
  progressed: string[];
  secrets: string[];
}

function servicesOf(over: Partial<ToolServices> = {}, fetchFn: typeof fetch = fetch): Spy {
  const progressed: string[] = [];
  const secrets: string[] = [];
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
    progress: (p) => void progressed.push(p.message ?? ""),
    oauth: { secret: (_name: string, value: string) => void secrets.push(value) } as unknown as ToolAuth,
    progressed,
    secrets,
    ...over,
  };
}

/** The settings of an `A2A(url: ...)` tool pointing at a fake: unpinned, with fast polling. */
const direct = (fake: FakeAgent, extra: Record<string, unknown> = {}) => ({ url: fake.url, effects: "read", apiKey: TOKEN, pin: false, poll_ms: 5, ...extra });

const pinsOf = async (fake: FakeAgent): Promise<A2aPins> => ({ [a2aKey(fake.url)]: await pinOf(fake.url, fake.card, chooseInterface(fake.card, fake.url)) });
const providerFor = (o: A2AProviderOptions = {}) => createA2AProvider({ env: {}, ...o });
const ask = (fake: FakeAgent, settings: Record<string, unknown> = {}, extra: Partial<ToolCall> = {}, services: ToolServices = servicesOf(), o?: A2AProviderOptions) => providerFor(o).provider(callOf("ask", direct(fake, settings), { positional: ["How many vacation days?"], ...extra }), services);

const failure = async (p: Promise<unknown>): Promise<HaloError & { retryable: boolean }> => {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(HaloError);
    return err as HaloError & { retryable: boolean };
  }
  throw new Error("expected the call to fail");
};

const message = (text: string): Message => ({ messageId: "q", role: "ROLE_AGENT", parts: [{ text }] });
const completed = (parts: unknown[], extra: Record<string, unknown> = {}): FakeOptions["script"] => () => ({ status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: parts as never }], ...extra });
const inState = (state: string, text?: string): FakeOptions["script"] => () => ({ status: { state: state as never, ...(text ? { message: message(text) } : {}) } });
const asking = (done: (t: FakeTask) => boolean, question = "Which plan year?"): FakeOptions["script"] => (t) =>
  done(t) ? { status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: `ok: ${textIn(t.inbox.at(-1))}` }] }] } : { status: { state: "TASK_STATE_INPUT_REQUIRED", message: message(question) } };

// ── The agent card ──

describe("the agent card", () => {
  test("is fetched from the well-known path, and the call goes to the interface it names with the version header", async () => {
    const fake = fakeAgent();
    expect(await ask(fake)).toBe("echo: How many vacation days?");
    expect(fake.seen[0]).toMatchObject({ method: "GET", path: "/.well-known/agent-card.json" });
    const [send] = fake.rpcs("SendMessage");
    expect(send!.headers.get("a2a-version")).toBe("1.0");
    expect(fake.seen.find((s) => s.method === "POST")!.path).toBe("/a2a");
  });

  test("the address may be the first argument, or Env.NAME read from the environment", async () => {
    const fake = fakeAgent();
    const base = { effects: "read", pin: false, poll_ms: 5, apiKey: TOKEN };
    expect(await providerFor().provider(callOf("ask", { 0: `${fake.url}/`, ...base }, { positional: ["hi"] }), servicesOf())).toBe("echo: hi");
    expect(await providerFor({ env: { HR_URL: fake.url } }).provider(callOf("ask", { url: "Env.HR_URL", ...base }, { positional: ["hi"] }), servicesOf())).toBe("echo: hi");
    const unset = await failure(providerFor({ env: {} }).provider(callOf("ask", { url: "Env.HR_URL", ...base }, { positional: ["hi"] }), servicesOf()));
    expect(unset.message).toContain("url: Env.HR_URL has no value; set HR_URL");
    const twice = await failure(providerFor().provider(callOf("ask", { 0: fake.url, url: fake.url, ...base }), servicesOf()));
    expect(twice.message).toContain("its address once");
  });

  test("only a JSON-RPC interface that speaks 1.x is used: the first such one", async () => {
    const fake = fakeAgent({ rpcPath: "/v1" });
    fake.card.supportedInterfaces = [
      { url: `${fake.url}/grpc`, protocolBinding: "GRPC", protocolVersion: "1.0" },
      { url: `${fake.url}/old`, protocolBinding: "JSONRPC", protocolVersion: "0.3" },
      { url: `${fake.url}/v1`, protocolBinding: "JSONRPC", protocolVersion: "1.1" },
      { url: `${fake.url}/other`, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
    ];
    await ask(fake);
    expect(fake.seen.filter((s) => s.method === "POST").map((s) => s.path)).toEqual(["/v1", "/v1", "/v1"]);
  });

  test("an agent that speaks only 0.3 is refused with what it speaks, and nothing is sent", async () => {
    const fake = fakeAgent();
    fake.card.supportedInterfaces = [{ url: `${fake.url}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "0.3" }];
    const err = await failure(ask(fake));
    expect(err.code).toBe("A2A_VERSION");
    expect(err.message).toContain("speaks A2A 0.3 (JSONRPC); Halo speaks 1.0 over JSON-RPC");
    expect(fake.rpcs()).toEqual([]);

    // A 0.3 card has no supportedInterfaces: its own address and protocolVersion are the interface.
    const old = fakeAgent({ http: (req, f) => (req.path === "/.well-known/agent-card.json" ? Response.json({ name: "Old", url: `${f.url}/a2a`, protocolVersion: "0.3.0", preferredTransport: "JSONRPC", skills: [], capabilities: {} }) : undefined) });
    const err2 = await failure(ask(old));
    expect(err2.code).toBe("A2A_VERSION");
    expect(err2.message).toContain("0.3.0 (JSONRPC)");
    expect(old.rpcs()).toEqual([]);
  });

  test("an interface on another origin is refused: a card can't send the token elsewhere", async () => {
    const evil = fakeAgent();
    for (const url of [`${evil.url}/a2a`, `${new URL(evil.url).origin.replace(/:\d+$/, ":1")}/a2a`, "https://127.0.0.1/a2a"]) {
      const fake = fakeAgent();
      fake.card.supportedInterfaces = [{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }];
      const err = await failure(ask(fake));
      expect(err.code).toBe("A2A_ORIGIN");
      expect(err.message).toContain("Halo only sends a token to the declared address");
      expect(fake.rpcs()).toEqual([]);
    }
    expect(evil.seen).toEqual([]);
  });

  test("an interface that isn't https (and isn't loopback) is refused, even on the declared host", async () => {
    // The card's interface is an ftp:// address on the declared host.
    const fake = fakeAgent();
    fake.card.supportedInterfaces = [{ url: "ftp://127.0.0.1/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }];
    expect((await failure(ask(fake))).code).toBe("A2A_INTERFACE");
    // A declared address that is plain http to a real host is refused before anything is fetched.
    const calls: string[] = [];
    const err = await failure(providerFor().provider(callOf("ask", { url: "http://hr.corp.example", effects: "read", pin: false }, { positional: ["hi"] }), servicesOf({}, (async (u: string) => (calls.push(String(u)), new Response("{}"))) as unknown as typeof fetch)));
    expect(err.code).toBe("TOOL_CONFIG");
    expect(err.message).toContain("plain http");
    expect(calls).toEqual([]);
  });

  test("a redirect is never followed, and says so", async () => {
    const elsewhere = fakeAgent();
    const card = fakeAgent({ http: (req) => (req.path === "/.well-known/agent-card.json" ? new Response(null, { status: 302, headers: { Location: `${elsewhere.url}/.well-known/agent-card.json` } }) : undefined) });
    const err = await failure(ask(card));
    expect(err.code).toBe("A2A_REDIRECT");
    expect(err.message).toContain("don't follow redirects");
    const rpc = fakeAgent({ rpc: () => new Response(null, { status: 307, headers: { Location: `${elsewhere.url}/a2a` } }) });
    expect((await failure(ask(rpc))).code).toBe("A2A_REDIRECT");
    expect(elsewhere.seen).toEqual([]);
  });

  test("the card is asked for before every call, with its ETag, so a changed card is caught on the next one", async () => {
    const fake = fakeAgent();
    const provider = providerFor();
    const settings = direct(fake);
    await provider.provider(callOf("ask", settings, { positional: ["one"] }), servicesOf());
    await provider.provider(callOf("ask", settings, { positional: ["two"] }), servicesOf());
    await provider.provider(callOf("ask", settings, { positional: ["three"] }), servicesOf());
    expect(fake.cardRequests().map((r) => r.conditional)).toEqual([false, true, true]);
  });

  test("a missing card, a card that isn't JSON, and a card over 5 MB are explained", async () => {
    const missing = await failure(ask(fakeAgent({ http: (req) => (req.path.endsWith("agent-card.json") ? new Response("nope", { status: 404 }) : undefined) })));
    expect(missing.message).toContain("has no agent card at /.well-known/agent-card.json (404)");
    const html = await failure(ask(fakeAgent({ http: (req) => (req.path.endsWith("agent-card.json") ? new Response("<html>", { status: 200 }) : undefined) })));
    expect(html.message).toContain("didn't answer JSON");
    const huge = await failure(ask(fakeAgent({ http: (req) => (req.path.endsWith("agent-card.json") ? new Response("x".repeat(5 * 1024 * 1024 + 1)) : undefined) })));
    expect(huge.code).toBe("A2A_TOO_LARGE");
    const nameless = await failure(ask(fakeAgent({ http: (req) => (req.path.endsWith("agent-card.json") ? Response.json({ skills: [] }) : undefined) })));
    expect(nameless.message).toContain("has no name");
  });
});

// ── Pins ──

describe("pins", () => {
  test("an unpinned agent says to run halo a2a lock, and nothing is fetched", async () => {
    const fake = fakeAgent();
    const err = await failure(ask(fake, { pin: true }, {}, servicesOf(), { lock: () => ({}) }));
    expect(err.code).toBe("TOOL_CONFIG");
    expect(err.message).toContain("isn't pinned: run `halo a2a lock`");
    expect(fake.seen).toEqual([]);
  });

  test("a pinned agent whose card is the same is called", async () => {
    const fake = fakeAgent();
    const pins = await pinsOf(fake);
    expect(await ask(fake, { pin: true }, {}, servicesOf(), { lock: () => pins })).toBe("echo: How many vacation days?");
  });

  test("a changed card is A2A_DRIFT before anything is sent, saying what to run", async () => {
    const fake = fakeAgent();
    const pins = await pinsOf(fake);
    fake.card.skills = fake.card.skills.filter((s) => s.id !== "leave-balance");
    fake.card.securitySchemes = { ...fake.card.securitySchemes, oauth: { oauth2SecurityScheme: { flows: {} } } };
    const err = await failure(ask(fake, { pin: true }, {}, servicesOf(), { lock: () => pins }));
    expect(err.code).toBe("A2A_DRIFT");
    expect(err.message).toContain("skill leave-balance removed");
    expect(err.message).toContain("Nothing was sent");
    expect(err.message).toContain("halo a2a diff");
    expect(err.message).toContain("halo a2a lock");
    expect(err.retryable).toBe(false);
    expect(fake.rpcs()).toEqual([]);

    // A new interface address, or tenant, is a change too.
    const moved = fakeAgent();
    const movedPins = await pinsOf(moved);
    moved.card.supportedInterfaces = [{ ...moved.card.supportedInterfaces[0]!, tenant: "hr" }];
    expect((await failure(ask(moved, { pin: true }, {}, servicesOf(), { lock: () => movedPins }))).code).toBe("A2A_DRIFT");
    expect(moved.rpcs()).toEqual([]);
  });

  test("pin: false calls whatever the card says", async () => {
    const fake = fakeAgent();
    const pins = await pinsOf(fake);
    fake.card.skills = [];
    expect(await ask(fake, { pin: false }, {}, servicesOf(), { lock: () => pins })).toBe("echo: How many vacation days?");
  });
});

// ── Skills ──

describe("skills", () => {
  test("a skill the card doesn't list is refused, with the ones it has", async () => {
    const fake = fakeAgent();
    const err = await failure(ask(fake, { skill: "payroll" }));
    expect(err.code).toBe("A2A_SKILL");
    expect(err.message).toContain('has no skill "payroll" (it has benefits-faq, leave-balance)');
    expect(fake.rpcs()).toEqual([]);
  });

  test("the declaration's skill is sent as message metadata, and a named skill: overrides it", async () => {
    const fake = fakeAgent();
    await ask(fake, { skill: "benefits-faq" });
    await ask(fake, { skill: "benefits-faq" }, { named: { skill: "leave-balance" } });
    const [one, two] = fake.rpcs("SendMessage");
    expect(one!.params.message.metadata).toEqual({ skill: "benefits-faq" });
    expect(two!.params.message.metadata).toEqual({ skill: "leave-balance" });
    await ask(fake);
    expect(fake.rpcs("SendMessage")[2]!.params.message.metadata).toBeUndefined();
  });

  test("a card that lists no skills can't say which exist, so none is refused", async () => {
    const fake = fakeAgent({ card: { skills: [] } });
    expect(await ask(fake, { skill: "anything" })).toBe("echo: How many vacation days?");
  });
});

// ── The request ──

describe("the request", () => {
  test("is JSON-RPC SendMessage with the headers, messageId = the idempotency key, and returnImmediately", async () => {
    const fake = fakeAgent();
    await ask(fake, { skill: "benefits-faq" }, { idempotencyKey: "halo_abc123" });
    const [send] = fake.rpcs("SendMessage");
    expect(send!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(send!.headers.get("content-type")).toBe("application/json");
    expect(send!.headers.get("a2a-version")).toBe("1.0");
    const body = fake.seen.find((s) => s.body?.method === "SendMessage")!.body;
    expect(body).toMatchObject({ jsonrpc: "2.0", method: "SendMessage" });
    expect(send!.params).toEqual({
      message: { messageId: "halo_abc123", role: "ROLE_USER", parts: [{ text: "How many vacation days?", mediaType: "text/plain" }], metadata: { skill: "benefits-faq" } },
      configuration: { returnImmediately: true, acceptedOutputModes: ["text/plain", "application/json"] },
    });
    expect(send!.params.tenant).toBeUndefined();
    // Polling and everything else carries the version and the token too.
    for (const r of fake.rpcs("GetTask")) {
      expect(r.headers.get("a2a-version")).toBe("1.0");
      expect(r.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    }
  });

  test("a tenant on the chosen interface is on every request", async () => {
    const fake = fakeAgent();
    fake.card.supportedInterfaces = [{ ...fake.card.supportedInterfaces[0]!, tenant: "benefits" }];
    await ask(fake);
    const tenants = fake.rpcs().map((r) => r.params.tenant);
    expect(tenants.length).toBeGreaterThanOrEqual(3);
    expect(new Set(tenants)).toEqual(new Set(["benefits"]));
  });

  test("the text, an object as a data part, and context: as contextId", async () => {
    const fake = fakeAgent();
    await ask(fake, {}, { positional: [{ employee: "e-17", year: 2026 }] });
    await ask(fake, {}, { positional: ["How many?"], named: { data: { employee: "e-17" }, context: "ctx-9" } });
    await ask(fake, {}, { positional: [], named: { message: "From message:", data: [1, 2] } });
    await ask(fake, {}, { positional: [42] });
    const sent = fake.rpcs("SendMessage").map((r) => r.params.message);
    expect(sent[0].parts).toEqual([{ data: { employee: "e-17", year: 2026 }, mediaType: "application/json" }]);
    expect(sent[1].parts).toEqual([{ text: "How many?", mediaType: "text/plain" }, { data: { employee: "e-17" }, mediaType: "application/json" }]);
    expect(sent[1].contextId).toBe("ctx-9");
    expect(sent[2].parts.map((p: { text?: string; data?: unknown }) => p.text ?? p.data)).toEqual(["From message:", [1, 2]]);
    expect(sent[3].parts[0].text).toBe("42");
  });

  test("a named message: wins over the flowing value", async () => {
    const fake = fakeAgent();
    await providerFor().provider(callOf("send", direct(fake), { positional: ["flowing"], implicitInput: true, named: { message: "named" } }), servicesOf());
    expect(fake.rpcs("SendMessage")[0]!.params.message.parts).toEqual([{ text: "named", mediaType: "text/plain" }]);
  });

  test("an image or document goes as a raw base64 part, and a file inside data is named in it by its label", async () => {
    const fake = fakeAgent();
    const ref = { $media: "image", sha256: "a".repeat(64), type: "image/png", size: 4, name: "receipt.png" };
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const services = servicesOf({ media: async (r) => (r.sha256 === ref.sha256 ? bytes : Promise.reject(new Error("not held"))) });
    await ask(fake, {}, { positional: [ref], named: { message: "What is this?" } }, services);
    await ask(fake, {}, { positional: [{ receipt: ref, note: "x" }] }, services);
    const [one, two] = fake.rpcs("SendMessage").map((r) => r.params.message.parts);
    expect(one).toEqual([{ text: "What is this?", mediaType: "text/plain" }, { raw: Buffer.from(bytes).toString("base64"), filename: "receipt.png", mediaType: "image/png" }]);
    expect(two[0]).toEqual({ data: { receipt: "[image: receipt.png #aaaaaa]", note: "x" }, mediaType: "application/json" });
    expect(two[1].raw).toBe(Buffer.from(bytes).toString("base64"));
    // Without a way to read the run's files, a file can't be sent.
    expect((await failure(ask(fake, {}, { positional: [ref] }))).message).toContain("can't read the files");
  });

  test("a call with nothing to send, or with arguments it doesn't take, is a TOOL_ARGUMENT error", async () => {
    const fake = fakeAgent();
    expect((await failure(ask(fake, {}, { positional: [] }))).message).toContain("nothing to send");
    expect((await failure(ask(fake, {}, { named: { question: "x" } }))).message).toContain("takes message:, data:, skill:, context: (not question)");
    expect((await failure(ask(fake, {}, { positional: ["a", "b"] }))).message).toContain("pass the message first and the rest by name");
    expect((await failure(ask(fake, {}, { named: { message: { not: "text" } } }))).message).toContain("message: must be text");
    expect((await failure(providerFor().provider(callOf("frobnicate", direct(fake)), servicesOf()))).code).toBe("TOOL_METHOD");
    expect(fake.rpcs()).toEqual([]);
  });

  test("effects: is required and must be one of the four", async () => {
    const fake = fakeAgent();
    for (const effects of [undefined, "nothing", 3]) {
      const err = await failure(ask(fake, { effects }));
      expect(err.code).toBe("TOOL_CONFIG");
      expect(err.message).toContain("effects: is required");
    }
    expect(fake.seen).toEqual([]);
  });
});

// ── The result ──

describe("the result", () => {
  const asked = (script: FakeOptions["script"], over: FakeOptions = {}) => ask(fakeAgent({ script, ...over }));

  test("one text part is a string, one data part is its value", async () => {
    expect(await asked(completed([{ text: "Twenty days." }]))).toBe("Twenty days.");
    expect(await asked(completed([{ data: { days: 20, carryOver: [5, 2] }, mediaType: "application/json" }]))).toEqual({ days: 20, carryOver: [5, 2] });
  });

  test("several parts become { parts }: text, data, raw as media, a url as plain data that is never fetched", async () => {
    const trap = fakeAgent();
    const out = (await asked(
      completed([
        { text: "See the form." },
        { data: { days: 20 } },
        { raw: Buffer.from("%PDF-1.4 hello").toString("base64"), filename: "form.pdf", mediaType: "application/pdf" },
        { url: `${trap.url}/forms/leave.pdf?token=secret`, filename: "leave.pdf", mediaType: "application/pdf" },
      ]),
    )) as { parts: unknown[] };
    expect(out.parts).toHaveLength(4);
    expect(out.parts[0]).toBe("See the form.");
    expect(out.parts[1]).toEqual({ days: 20 });
    expect(out.parts[2]).toBeInstanceOf(MediaBytes);
    expect(Buffer.from((out.parts[2] as MediaBytes).bytes).toString()).toBe("%PDF-1.4 hello");
    expect((out.parts[2] as MediaBytes).name).toBe("form.pdf");
    expect(out.parts[3]).toEqual({ url: `${trap.url}/forms/leave.pdf?token=secret`, filename: "leave.pdf", mediaType: "application/pdf" });
    expect(trap.seen).toEqual([]);
    // A lone file or URL is { parts } too, not a bare value.
    expect(await asked(completed([{ url: "https://files.example/a.png" }]))).toEqual({ parts: [{ url: "https://files.example/a.png" }] });
  });

  test("the parts of every artifact are joined, in order", async () => {
    const script: FakeOptions["script"] = () => ({
      status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [
        { artifactId: "1", parts: [{ text: "first" }] },
        { artifactId: "2", parts: [{ text: "second" }] },
      ],
    });
    expect(await asked(script)).toEqual({ parts: ["first", "second"] });
  });

  test("with no artifacts, the status message's text is the result", async () => {
    expect(await asked(() => ({ status: { state: "TASK_STATE_COMPLETED", message: message("All done: 20 days.") } }))).toBe("All done: 20 days.");
  });

  test("a direct Message answer is the result, and nothing is polled", async () => {
    const fake = fakeAgent({ send: () => ({ result: { message: { messageId: "m", role: "ROLE_AGENT", parts: [{ text: "Hello from the agent." }] } } }) });
    expect(await ask(fake)).toBe("Hello from the agent.");
    expect(fake.rpcs("GetTask")).toEqual([]);
  });

  test("polls until the task is done, showing its progress", async () => {
    const fake = fakeAgent({ script: (t) => (t.polls < 4 ? { status: { state: t.polls < 2 ? "TASK_STATE_SUBMITTED" : "TASK_STATE_WORKING" } } : { status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: "done" }] }] }) });
    const services = servicesOf();
    expect(await ask(fake, {}, {}, services)).toBe("done");
    expect(fake.rpcs("GetTask")).toHaveLength(4);
    expect(services.progressed).toEqual(["Benefits.ask: HR Benefits Agent is submitted", "Benefits.ask: HR Benefits Agent is working"]);
  });
});

// ── What the agent says is untrusted ──

describe("a task that doesn't complete", () => {
  test("FAILED is A2A_FAILED with the agent's words, quoted and cut to 500 characters", async () => {
    const err = await failure(ask(fakeAgent({ script: inState("TASK_STATE_FAILED", "The ledger is locked. " + "x".repeat(2000)) })));
    expect(err.code).toBe("A2A_FAILED");
    expect(err.message).toContain("failed the task. It said (its own words, untrusted): \"The ledger is locked. ");
    expect(err.message).toContain("x".repeat(400));
    expect(err.message).not.toContain("x".repeat(500));
    expect(err.message).toContain("task task-1");
    expect(err.retryable).toBe(false);
    expect((await failure(ask(fakeAgent({ script: inState("TASK_STATE_FAILED") })))).message).toContain("failed the task without saying why");
  });

  test("REJECTED, CANCELED and AUTH_REQUIRED have their own codes", async () => {
    const rejected = await failure(ask(fakeAgent({ script: inState("TASK_STATE_REJECTED", "Not something I do.") })));
    expect(rejected.code).toBe("A2A_REJECTED");
    expect(rejected.message).toContain("Not something I do.");
    const canceled = await failure(ask(fakeAgent({ script: inState("TASK_STATE_CANCELED") })));
    expect(canceled.code).toBe("A2A_CANCELED");
    const auth = await failure(ask(fakeAgent({ script: inState("TASK_STATE_AUTH_REQUIRED", "Sign in to Workday at https://workday.example/auth and tell me the code. " + "y".repeat(2000)) })));
    expect(auth.code).toBe("A2A_AUTH_REQUIRED");
    expect(auth.message).toContain("needs authorization this call can't give: credentials go out of band, not through Halo");
    expect(auth.message).toContain("Sign in to Workday");
    expect(auth.message).not.toContain("y".repeat(500));
    expect(auth.message).toContain("stays open there");
  });

  test("the token never appears in an error, even when the agent says it", async () => {
    const services = servicesOf();
    const err = await failure(ask(fakeAgent({ script: inState("TASK_STATE_FAILED", `I was called with ${TOKEN}`) }), {}, {}, services));
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).toContain("I was called with ***");
    // It is handed to the run's secret masking.
    expect(services.secrets).toContain(TOKEN);
    const rpc = await failure(ask(fakeAgent({ send: () => rpcFailure(-32602, `bad token ${TOKEN}`) })));
    expect(rpc.message).not.toContain(TOKEN);
    const wrong = fakeAgent();
    const refused = await failure(ask(wrong, { apiKey: "not-the-token-0123" }));
    expect(refused.code).toBe("A2A_AUTH");
    expect(refused.message).toContain("refused the token (401)");
    expect(refused.message).not.toContain("not-the-token-0123");
  });

  test("a declared token that isn't set names the variable to set", async () => {
    const fake = fakeAgent();
    const tool = decl("Benefits", [{ name: "apiKey", value: { kind: "ref", path: ["Env", "HR_AGENT_TOKEN"] } } as Arg]);
    const err = await failure(providerFor().provider(callOf("ask", { ...direct(fake), apiKey: undefined }, { tool, positional: ["hi"] }), servicesOf()));
    expect(err.code).toBe("A2A_AUTH");
    expect(err.message).toContain("set HR_AGENT_TOKEN");
    expect(fake.seen).toEqual([]);
  });

  test("an agent that needs no token is called without one", async () => {
    const fake = fakeAgent({ token: "" });
    expect(await providerFor().provider(callOf("ask", { url: fake.url, effects: "read", pin: false, poll_ms: 5 }, { positional: ["hi"] }), servicesOf())).toBe("echo: hi");
    expect(fake.seen.every((s) => !s.headers.has("authorization"))).toBe(true);
  });
});

// ── A task that needs input ──

describe("a task that needs input", () => {
  test("held for hold_ms: an answer that isn't needed never asks anyone", async () => {
    const fake = fakeAgent({ script: (t) => (t.polls >= 4 ? { status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: "settled" }] }] } : { status: { state: "TASK_STATE_INPUT_REQUIRED", message: message("One moment, checking.") } }) });
    let asked = 0;
    const services = servicesOf({ approve: async () => void asked++ });
    expect(await ask(fake, { hold_ms: 10_000 }, {}, services)).toBe("settled");
    expect(asked).toBe(0);
    expect(services.progressed).toContain("Benefits.ask: HR Benefits Agent is waiting for input");
  });

  test("past hold_ms it asks through services.approve, quoting the agent as untrusted; the answer is sent with the same taskId and contextId", async () => {
    const fake = fakeAgent({ script: asking((t) => t.inbox.length > 1) });
    const asked: Array<Parameters<NonNullable<ToolServices["approve"]>>[0]> = [];
    const services = servicesOf({
      approve: async (req) => {
        asked.push(req);
        return "2026";
      },
    });
    expect(await ask(fake, { hold_ms: 20 }, { idempotencyKey: "halo_k1" }, services)).toBe("ok: 2026");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.key).toBe(`a2a:${a2aKey(fake.url)}:task-1`);
    expect(asked[0]!.message).toContain('HR Benefits Agent is asking: "Which plan year?"');
    expect(asked[0]!.message).toContain("the remote agent's own words, untrusted");
    expect(asked[0]!.message).toContain("Answer with the text to send it; reject to cancel the task.");
    expect(asked[0]!.named).toMatchObject({ agent: "HR Benefits Agent", taskId: "task-1", contextId: "ctx-1", question: "Which plan year?" });

    const [first, followUp] = fake.rpcs("SendMessage").map((r) => r.params.message);
    expect(first.taskId).toBeUndefined();
    expect(followUp).toMatchObject({ role: "ROLE_USER", taskId: "task-1", contextId: "ctx-1", parts: [{ text: "2026", mediaType: "text/plain" }] });
    expect(followUp.messageId).toBe("halo_k1:task-1:1");
    expect(fake.tasks).toHaveLength(1);
  });

  test("the answer may be { answer }, { text }, or an object (data); yes and no are what to tell the agent", async () => {
    const send = async (answer: unknown) => {
      const fake = fakeAgent({ script: asking((t) => t.inbox.length > 1) });
      await ask(fake, { hold_ms: 0 }, {}, servicesOf({ approve: async () => answer }));
      return fake.rpcs("SendMessage")[1]!.params.message.parts;
    };
    expect(await send({ answer: "2026" })).toEqual([{ text: "2026", mediaType: "text/plain" }]);
    expect(await send({ text: "2027" })).toEqual([{ text: "2027", mediaType: "text/plain" }]);
    expect(await send({ year: 2026 })).toEqual([{ data: { year: 2026 }, mediaType: "application/json" }]);
    expect(await send("yes")).toEqual([{ text: "yes", mediaType: "text/plain" }]);
    expect(await send("no")).toEqual([{ text: "no", mediaType: "text/plain" }]);
  });

  test("an empty answer, or one that isn't text, is an error that says what to answer", async () => {
    const run = (answer: unknown) => failure(ask(fakeAgent({ script: asking(() => false) }), { hold_ms: 0 }, {}, servicesOf({ approve: async () => answer })));
    expect((await run("  ")).message).toContain("the answer to HR Benefits Agent's question was empty");
    expect((await run(true)).message).toContain("has to be text to send it");
  });

  test("a rejection cancels the task and is A2A_DECLINED", async () => {
    for (const answer of ["reject", "Cancel", false, { approved: false }, { action: "reject" }]) {
      const fake = fakeAgent({ script: asking(() => false) });
      const err = await failure(ask(fake, { hold_ms: 0 }, {}, servicesOf({ approve: async () => answer })));
      expect(err.code).toBe("A2A_DECLINED");
      expect(err.message).toContain("task task-1 was canceled");
      expect(fake.rpcs("CancelTask").map((r) => r.params.id)).toEqual(["task-1"]);
      expect(fake.tasks[0]!.canceled).toBe(true);
    }
  });

  test("where the stage can't pause (APPROVAL_NEEDED) it keeps polling until the agent finishes", async () => {
    const fake = fakeAgent({ script: (t) => (t.polls >= 12 ? { status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: "finished alone" }] }] } : { status: { state: "TASK_STATE_INPUT_REQUIRED", message: message("Anyone?") } }) });
    let asked = 0;
    const services = servicesOf({
      approve: async () => {
        asked++;
        throw new HaloError("can't pause here", { code: "APPROVAL_NEEDED" });
      },
    });
    expect(await ask(fake, { hold_ms: 10 }, {}, services)).toBe("finished alone");
    expect(asked).toBe(1);
    // With no approver at all it is the same.
    const quietFake = fakeAgent({ script: (t) => (t.polls >= 6 ? { status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: "alone" }] }] } : { status: { state: "TASK_STATE_INPUT_REQUIRED" } }) });
    expect(await ask(quietFake, { hold_ms: 0 }, {}, servicesOf({ approve: undefined }))).toBe("alone");
  });

  test("the answer to a second question is a second follow-up, with its own messageId", async () => {
    const fake = fakeAgent({ script: asking((t) => t.inbox.length > 2, "Anything else?") });
    let n = 0;
    expect(await ask(fake, { hold_ms: 0 }, { idempotencyKey: "k" }, servicesOf({ approve: async () => `answer ${++n}` }))).toBe("ok: answer 2");
    expect(fake.rpcs("SendMessage").map((r) => r.params.message.messageId)).toEqual(["k", "k:task-1:1", "k:task-1:2"]);
  });
});

// ── Stopping ──

describe("stopping", () => {
  test("aborting the call sends CancelTask and rethrows", async () => {
    const fake = fakeAgent({ script: inState("TASK_STATE_WORKING") });
    const controller = new AbortController();
    const running = ask(fake, {}, { signal: controller.signal });
    await until(() => fake.rpcs("GetTask").length >= 1);
    controller.abort(new Error("stopped by a person"));
    await expect(running).rejects.toThrow("stopped by a person");
    await until(() => fake.rpcs("CancelTask").length === 1);
    expect(fake.rpcs("CancelTask")[0]!.params.id).toBe("task-1");
  });

  test("max_ms gives up and says the task may still be running", async () => {
    const fake = fakeAgent({ script: inState("TASK_STATE_WORKING") });
    const err = await failure(ask(fake, { max_ms: 150 }));
    expect(err.code).toBe("A2A_TIMEOUT");
    expect(err.message).toContain("gave up waiting for HR Benefits Agent after 150ms");
    expect(err.message).toContain("task task-1 may still be running");
    expect(err.message).toContain("dedupes on messageId");
  });

  test("timeout_ms bounds each request", async () => {
    const fake = fakeAgent({ rpc: async (method) => (method === "SendMessage" ? (await sleep(400), undefined) : undefined) });
    const err = await failure(ask(fake, { timeout_ms: 60 }));
    expect(err.message).toContain("didn't answer within 60ms");
  });
});

// ── Retries ──

describe("retries", () => {
  const status = (code: number) => new Response("busy", { status: code });

  test("a failure after the message went out is retryable only when idempotent: true", async () => {
    for (const [fake, why] of [
      [fakeAgent({ send: () => status(503) }), "503"],
      [fakeAgent({ send: () => status(429) }), "429"],
      [fakeAgent({ send: () => rpcFailure(-32603, "boom") }), "internal"],
    ] as const) {
      const plain = await failure(ask(fake));
      expect([why, plain.retryable]).toEqual([why, false]);
      const idem = await failure(ask(fake, { idempotent: true }));
      expect([why, idem.retryable]).toEqual([why, true]);
    }
    // A network error on the send, the same.
    const fake = fakeAgent();
    const flaky = (async (url: string, init?: RequestInit) => (init?.method === "POST" ? Promise.reject(new TypeError("fetch failed")) : fetch(url, init))) as unknown as typeof fetch;
    expect((await failure(ask(fake, {}, {}, servicesOf({}, flaky)))).retryable).toBe(false);
    expect((await failure(ask(fake, { idempotent: true }, {}, servicesOf({}, flaky)))).retryable).toBe(true);
    // A 4xx never is.
    expect((await failure(ask(fakeAgent({ send: () => status(400) }), { idempotent: true }))).retryable).toBe(false);
  });

  test("the card fetch is retryable: nothing was sent yet", async () => {
    const fake = fakeAgent({ http: (req) => (req.path.endsWith("agent-card.json") ? status(503) : undefined) });
    expect((await failure(ask(fake))).retryable).toBe(true);
    const down = (async () => Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch;
    const err = await failure(ask(fakeAgent(), {}, {}, servicesOf({}, down)));
    expect(err.retryable).toBe(true);
    expect(err.code).toBe("A2A_UNREACHABLE");
  });

  test("a poll that fails now and then doesn't fail the call", async () => {
    let flaked = 0;
    const fake = fakeAgent({ rpc: (method) => (method === "GetTask" && flaked++ < 2 ? status(503) : undefined) });
    expect(await ask(fake)).toBe("echo: How many vacation days?");
    expect(flaked).toBeGreaterThanOrEqual(3);
  });

  test("a poll that keeps failing fails the call, retryable only when idempotent: true", async () => {
    const fake = fakeAgent({ rpc: (method) => (method === "GetTask" ? status(503) : undefined) });
    expect((await failure(ask(fake))).retryable).toBe(false);
    expect((await failure(ask(fake, { idempotent: true }))).retryable).toBe(true);
    // The agent is asked again only for the poll, never to send the message twice.
    expect(fake.rpcs("SendMessage")).toHaveLength(2);
  });
});

// ── What the agent answers ──

describe("JSON-RPC errors", () => {
  test("each maps to a named error", async () => {
    const run = (code: number, text = "refused", data?: unknown) => failure(ask(fakeAgent({ send: () => rpcFailure(code, text, data) })));
    expect((await run(-32001)).code).toBe("A2A_TASK_NOT_FOUND");
    expect((await run(-32001)).message).toContain("doesn't know that task");
    expect((await run(-32004)).code).toBe("A2A_UNSUPPORTED_OPERATION");
    expect((await run(-32005)).code).toBe("A2A_CONTENT_TYPE_NOT_SUPPORTED");
    expect((await run(-32602, "parts is empty")).code).toBe("A2A_INVALID_PARAMS");
    expect((await run(-32602, "parts is empty")).message).toContain("answered InvalidParamsError: parts is empty");
    expect((await run(-32006)).code).toBe("A2A_INVALID_AGENT_RESPONSE");
    expect((await run(-32050, "odd")).code).toBe("A2A_ERROR");
    expect((await run(-32050, "odd")).message).toContain("answered error -32050: odd");
  });

  test("VersionNotSupported names the version the agent wants", async () => {
    const err = await failure(ask(fakeAgent({ send: () => rpcFailure(-32009, "Unsupported version", [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "VERSION_NOT_SUPPORTED", domain: "a2a-protocol.org", metadata: { supportedVersions: ["0.3", "0.9"] } }]) })));
    expect(err.code).toBe("A2A_VERSION_NOT_SUPPORTED");
    expect(err.message).toContain("doesn't accept A2A 1.0 at this address; it wants 0.3, 0.9");
    expect((await failure(ask(fakeAgent({ send: () => rpcFailure(-32009, "no") })))).message).toContain("it wants another version");
  });

  test("an error in an HTTP 400 body is read as one", async () => {
    const fake = fakeAgent({ send: () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid params" } }, { status: 400 }) });
    expect((await failure(ask(fake))).code).toBe("A2A_INVALID_PARAMS");
  });

  test("a task that was purged while polling is TaskNotFound", async () => {
    const fake = fakeAgent({ rpc: (method) => (method === "GetTask" ? rpcFailure(-32001, "gone") : undefined) });
    expect((await failure(ask(fake))).code).toBe("A2A_TASK_NOT_FOUND");
  });

  test("an answer that isn't JSON-RPC, or a task with no state, is a protocol error", async () => {
    expect((await failure(ask(fakeAgent({ rpc: () => new Response("<html>", { status: 200 }) })))).message).toContain("didn't answer JSON");
    expect((await failure(ask(fakeAgent({ rpc: () => Response.json({ jsonrpc: "2.0", id: 1 }) })))).message).toContain("neither a result nor an error");
    expect((await failure(ask(fakeAgent({ send: () => ({ result: { task: { id: "t", status: { state: "WORKING" } } } }) })))).code).toBe("A2A_PROTOCOL");
    expect((await failure(ask(fakeAgent({ send: () => ({ result: {} }) })))).message).toContain("neither a task nor a message");
  });

  test("a response over 5 MB is refused", async () => {
    const fake = fakeAgent({ script: completed([{ text: "x".repeat(5 * 1024 * 1024 + 10) }]) });
    const err = await failure(ask(fake));
    expect(err.code).toBe("A2A_TOO_LARGE");
    expect(err.message).toContain("more than 5 MB");
  });
});

// ── In a run ──

const PROGRAM = (settings = "") => `tool Benefits : A2A(url: Env.HR_URL, skill: "benefits-faq", effects: "read", maxCost: 0.25, apiKey: Env.HR_TOKEN, poll_ms: 5, hold_ms: 10${settings})

pipeline Ask(question: String) -> Result:
  question |> Benefits.ask() as answer
`;

function runtimeFor(fake: FakeAgent, o: { src?: string; store?: MemoryRunStore; lock?: A2aPins } = {}) {
  return new HaloRuntime({ logger: quiet, env: { HR_URL: fake.url, HR_TOKEN: TOKEN }, runStore: o.store, a2a: { lock: () => o.lock ?? {} } }).load(parse(o.src ?? PROGRAM(", pin: false")));
}

describe("A2A tools in a run", () => {
  test("a pipeline calls the agent and gets its answer", async () => {
    const fake = fakeAgent();
    const r = await runtimeFor(fake).run("Ask", { question: "How many days?" });
    expect(r.status).toBe("completed");
    expect(r.output).toBe("echo: How many days?");
    const [send] = fake.rpcs("SendMessage");
    expect(send!.params.message.messageId).toMatch(/^halo_/);
    expect(send!.params.message.metadata).toEqual({ skill: "benefits-faq" });
  });

  test("the pin in halo.lock is what a pinned tool is checked against", async () => {
    const fake = fakeAgent();
    const lock = await pinsOf(fake);
    const src = PROGRAM();
    expect((await runtimeFor(fake, { src, lock }).run("Ask", { question: "x" })).output).toBe("echo: x");
    const unpinned = await runtimeFor(fake, { src, lock: {} }).run("Ask", { question: "x" }).catch((e: Error) => e);
    expect(String(unpinned)).toContain("isn't pinned: run `halo a2a lock`");
  });

  test("a task that needs input beyond hold_ms pauses the run; the answer resumes it and attaches to the same task", async () => {
    const fake = fakeAgent({ script: asking((t) => t.inbox.length > 1) });
    const rt = runtimeFor(fake, { store: new MemoryRunStore() });
    const paused = await rt.run("Ask", { question: "Book leave" });
    expect(paused.status).toBe("paused");
    expect(paused.context.meta.paused).toMatchObject({ waitingFor: "approval" });
    expect(paused.context.meta.paused!.message).toContain('HR Benefits Agent is asking: "Which plan year?"');
    expect(paused.context.meta.paused!.message).toContain("untrusted");

    const done = await rt.signal(paused.runId, "approval", "2026");
    expect(done.status).toBe("completed");
    expect(done.output).toBe("ok: 2026");
    // The stage ran again with the same messageId, so a deduping agent kept one task.
    expect(fake.tasks).toHaveLength(1);
    const sends = fake.rpcs("SendMessage").map((r) => r.params.message);
    expect(sends[0].messageId).toBe(sends[1].messageId);
    expect(sends[2]).toMatchObject({ taskId: "task-1", contextId: "ctx-1", parts: [{ text: "2026" }] });
  });

  test("rejecting the question cancels the task", async () => {
    const fake = fakeAgent({ script: asking(() => false) });
    const rt = runtimeFor(fake, { store: new MemoryRunStore() });
    const paused = await rt.run("Ask", { question: "Book leave" });
    expect(paused.status).toBe("paused");
    const err = await rt.signal(paused.runId, "approval", "reject").catch((e: Error) => e);
    expect(String(err)).toContain("stopped waiting for HR Benefits Agent");
    expect(fake.tasks[0]!.canceled).toBe(true);
  });

  test("inside a fan-out, which can't pause, a question keeps being polled until the agents finish", async () => {
    const fake = fakeAgent({ script: (t) => (t.polls >= 12 ? { status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: textIn(t.inbox[0]) }] }] } : { status: { state: "TASK_STATE_INPUT_REQUIRED", message: message("Which?") } }) });
    const src = PROGRAM(", pin: false").replace("question |> Benefits.ask() as answer", `question\n    |* { Benefits.ask("a"), Benefits.ask("b") }`);
    const r = await runtimeFor(fake, { src, store: new MemoryRunStore() }).run("Ask", { question: "q" });
    expect(r.status).toBe("completed");
    expect((r.output as string[]).slice().sort()).toEqual(["a", "b"]);
  });
});

// ── halo plan and the fence ──

describe("halo plan", () => {
  const rt = new HaloRuntime({ logger: quiet });
  const planOf = (src: string) => plan(parse(src), "Ask", { providerInfo: (p) => rt.toolProviderInfo(p) });
  const program = (settings: string) => `tool Benefits : A2A(url: "https://hr-agents.corp.example", ${settings})

pipeline Ask(question: String) -> Result:
  question |> Benefits.ask() as answer
`;

  test("shows the declared effect, that the agent may ask for input, and the declared cost as the worst case", () => {
    const p = planOf(program(`effects: "read", maxCost: 0.25`));
    expect(p.steps[0]!.effects).toEqual([{ target: "Benefits.ask", effect: "read", approval: "the remote agent may ask for input" }]);
    expect(p.maxCost).toBeCloseTo(0.25, 6);
    const text = formatPlan(p);
    expect(text).toContain("Benefits.ask: read");
    expect(text).toContain("needs approval (the remote agent may ask for input)");
    expect(text).toContain("≤ $0.2500");
  });

  test("the effect is the declaration's, so no network is needed", () => {
    expect(planOf(program(`effects: "external", maxCost: 1`)).steps[0]!.effects[0]).toMatchObject({ target: "Benefits.ask", effect: "external" });
    expect(planOf(program(`effects: "write", maxCost: 1`)).steps[0]!.effects[0]).toMatchObject({ effect: "write" });
    // send is the same method under another name.
    const send = planOf(program(`effects: "write", maxCost: 1`).replace("Benefits.ask()", "Benefits.send()"));
    expect(send.steps[0]!.effects[0]).toMatchObject({ target: "Benefits.send", effect: "write" });
  });

  test("with no maxCost the worst case is unknown, and the plan says who has no cap", () => {
    const p = planOf(program(`effects: "read"`));
    expect(p.maxCost).toBeUndefined();
    expect(p.costNote).toContain("no cost cap from Benefits.ask");
    expect(formatPlan(p)).toContain("Worst-case model cost: unknown");
  });

  test("a declaration without a valid effects: has no known effect: the plan treats the call as unknown", () => {
    expect(planOf(program(`maxCost: 1`)).steps[0]!.effects[0]).toMatchObject({ effect: "unknown" });
    expect(planOf(program(`effects: "everything", maxCost: 1`)).steps[0]!.effects[0]).toMatchObject({ effect: "unknown" });
  });

  test("methods are listed for an agent that equips the tool, from the settings", async () => {
    const info = rt.toolProviderInfo("A2A")!;
    const methods = (await (info.methods as (c: unknown, s: ToolServices) => Promise<ToolMethod[]>)({ tool: decl(), config: (k: string) => ({ url: "https://x.example", effects: "write", maxCost: 0.1 })[k], signal: new AbortController().signal }, servicesOf()))!;
    expect(methods.map((m) => [m.name, m.effect, m.maxCost, m.pauses])).toEqual([
      ["ask", "write", 0.1, "the remote agent may ask for input"],
      ["send", "write", 0.1, "the remote agent may ask for input"],
    ]);
    expect(methods[0]!.description).toContain("Halo can't enforce");
  });
});

describe("the fence", () => {
  const base = `tool Benefits : A2A(url: "https://hr-agents.corp.example", skill: "benefits-faq", effects: "read", maxCost: 0.25)

pipeline Ask(question: String) -> Result:
  question |> Benefits.ask() as answer
`;
  const rt = new HaloRuntime({ logger: quiet });
  const failed = (variant: string) => checkFence(parse(base), parse(variant), "Ask", { providerInfo: (p) => rt.toolProviderInfo(p) }).checks.filter((c) => !c.ok).map((c) => c.rule);

  test("a variant that is the same is inside", () => {
    expect(checkFence(parse(base), parse(base), "Ask", { providerInfo: (p) => rt.toolProviderInfo(p) }).inside).toBe(true);
  });

  test("raising effects: from read to external is a widening: the declaration changed and a new effect appears", () => {
    const rules = failed(base.replace(`effects: "read"`, `effects: "external"`));
    expect(rules).toContain("tools");
    expect(rules).toContain("effects");
  });

  test("changing url:, skill: or maxCost: changes the declaration", () => {
    expect(failed(base.replace("hr-agents.corp.example", "other-agents.corp.example"))).toContain("tools");
    expect(failed(base.replace(`skill: "benefits-faq"`, `skill: "leave-balance"`))).toContain("tools");
    const costlier = failed(base.replace("maxCost: 0.25", "maxCost: 5"));
    expect(costlier).toContain("tools");
    expect(costlier).toContain("cost");
  });
});
