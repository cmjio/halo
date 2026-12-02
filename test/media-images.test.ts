/** Generated images as values: the Images tool, what it costs, what policies say about it, and how halo test stands in for it. */

import { describe, expect, test } from "bun:test";
import { parse } from "../src/parser/index";
import { validate } from "../src/parser/validate";
import { formatPlan, plan } from "../src/plan";
import { BUILTIN_PROVIDER_INFO } from "../src/runtime/provider-info";
import { imagePrice } from "../src/runtime/prices";
import { isMediaRef, MemoryBlobStore, sniff } from "../src/runtime/media";
import { mockEverything } from "../src/runtime/mocks";
import { imageRequest, mockGenerate, placeholderImage } from "../src/runtime/providers/images";
import { HaloRuntime, useTool, type MockRequest, type RuntimeEvent } from "../src/runtime/runtime";

const quiet = { log() {}, warn() {} };
const KEY = "sk-test-0123456789abcdefghij";

interface Seen {
  url: string;
  auth: string | null;
  body: Record<string, any>;
}

/** An OpenAI images endpoint that answers with `n` distinct pictures, after a short wait (so calls overlap). */
function endpoint(options: { reply?: (seen: Seen) => Response | undefined; wait?: number } = {}) {
  const requests: Seen[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const seen: Seen = { url: String(url), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body ?? "{}")) };
    requests.push(seen);
    await Bun.sleep(options.wait ?? 0);
    const custom = options.reply?.(seen);
    if (custom) return custom;
    const data = Array.from({ length: seen.body.n ?? 1 }, (_, i) => ({ b64_json: Buffer.from(placeholderImage(`${seen.body.prompt}/${i}`)).toString("base64") }));
    return Response.json({ data });
  }) as typeof fetch;
  return { requests, fetch: fetchImpl };
}

function runtime(src: string, config: ConstructorParameters<typeof HaloRuntime>[0] = {}) {
  const ast = parse(src);
  expect(ast.errors).toEqual([]);
  return new HaloRuntime({ env: { OPENAI_API_KEY: KEY }, blobs: new MemoryBlobStore(), logger: quiet, ...config }).load(ast);
}

const DRAW = (decl = "Images(openai)", call = `Art.generate("a fox, {{prompt}}", n: 2, name: "fox")`) => `tool Art : ${decl}
pipeline Draw(prompt: String) -> Result:
  prompt |> ${call}`;

describe("prices", () => {
  test("OpenAI's image prices by model, size and quality; anything else has none", () => {
    expect(imagePrice("gpt-image-1", "1024x1024", "low")).toBe(0.011);
    expect(imagePrice("gpt-image-1", "1536x1024", "high")).toBe(0.25);
    expect(imagePrice("dall-e-3", "1792x1024", "hd")).toBe(0.12);
    expect(imagePrice("dall-e-2", "512x512")).toBe(0.018);
    expect(imagePrice("gpt-image-1", "1024x1024", "auto")).toBeUndefined();
    expect(imagePrice("gpt-image-1", "800x600", "low")).toBeUndefined();
    expect(imagePrice("flux-dev", "1024x1024")).toBeUndefined();
    expect(imagePrice("__proto__", "1024x1024")).toBeUndefined();
    expect(imagePrice("gpt-image-1", "constructor", "low")).toBeUndefined();
  });
});

describe("the arguments", () => {
  test("a prompt, a size that looks like one, and n from 1 to 10", () => {
    expect(imageRequest("Art.generate", ["a fox"], {})).toEqual({ prompt: "a fox", model: "gpt-image-1", size: "1024x1024", n: 1, quality: "medium", name: "image" });
    expect(imageRequest("Art.generate", [], { prompt: "a fox", model: "dall-e-3", n: "3", size: "1792x1024", name: "fox.png" })).toMatchObject({ model: "dall-e-3", n: 3, size: "1792x1024", quality: "standard", name: "fox" });
    expect(() => imageRequest("Art.generate", [{ a: 1 }], {})).toThrow(/needs a prompt/);
    expect(() => imageRequest("Art.generate", ["x"], { n: 0 })).toThrow(/n must be a whole number from 1 to 10/);
    expect(() => imageRequest("Art.generate", ["x"], { n: 11 })).toThrow(/from 1 to 10/);
    expect(() => imageRequest("Art.generate", ["x"], { n: 1.5 })).toThrow(/whole number/);
    expect(() => imageRequest("Art.generate", ["x"], { size: "big" })).toThrow(/size must look like "1024x1024"/);
  });
});

describe("the Images tool", () => {
  test("a request goes to /images/generations with the key; the pictures come back as files of the run, and cost is counted", async () => {
    const api = endpoint();
    const r = await runtime(DRAW(), { fetch: api.fetch }).run("Draw", { prompt: "at dawn" });
    const out = r.output as { images: unknown[]; model: string; size: string; quality: string; cost: number };
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]).toMatchObject({ url: "https://api.openai.com/v1/images/generations", auth: `Bearer ${KEY}` });
    // gpt-image models always answer in base64 and refuse response_format; a fixed quality keeps the cost known.
    expect(api.requests[0]!.body).toEqual({ model: "gpt-image-1", prompt: "a fox, at dawn", n: 2, size: "1024x1024", quality: "medium" });
    expect(out.images).toHaveLength(2);
    expect(out.images.every(isMediaRef)).toBe(true);
    expect(out.images.map((i: any) => [i.$media, i.type, i.name])).toEqual([["image", "image/png", "fox-1.png"], ["image", "image/png", "fox-2.png"]]);
    expect((out.images[0] as any).sha256).not.toBe((out.images[1] as any).sha256);
    expect(out).toMatchObject({ model: "gpt-image-1", size: "1024x1024", quality: "medium" });
    expect(out.cost).toBeCloseTo(0.084, 6);
    expect(r.context.meta.cost).toBeCloseTo(0.084, 6);
    expect(r.context.meta.calls.map((c) => c.target)).toEqual(["Art.generate"]);
  });

  test("other models: dall-e asks for base64 itself; a single picture is named plainly; a revised prompt comes back", async () => {
    const api = endpoint({ reply: (s) => (s.body.model === "dall-e-3" ? Response.json({ data: [{ b64_json: Buffer.from(placeholderImage("x")).toString("base64"), revised_prompt: "A fox at dawn, in detail" }] }) : undefined) });
    const r = await runtime(DRAW(`Images(openai, model: "dall-e-3")`, `Art.generate("a fox", name: "fox", size: "1792x1024")`), { fetch: api.fetch }).run("Draw", { prompt: "" });
    expect(api.requests[0]!.body).toMatchObject({ model: "dall-e-3", response_format: "b64_json", quality: "standard", size: "1792x1024", n: 1 });
    const out = r.output as any;
    expect(out.images[0].name).toBe("fox.png");
    expect(out.revised_prompts).toEqual(["A fox at dawn, in detail"]);
    expect(out.cost).toBe(0.08);
  });

  test("settings on the declaration and per-call arguments: the call wins", async () => {
    const api = endpoint();
    await runtime(DRAW(`Images(openai, model: "gpt-image-1-mini", quality: "low")`, `Art.generate("a fox", quality: "high", size: "1536x1024")`), { fetch: api.fetch }).run("Draw", { prompt: "x" });
    expect(api.requests[0]!.body).toMatchObject({ model: "gpt-image-1-mini", quality: "high", size: "1536x1024" });
  });

  test("the first picture can be taken out of the answer and passed on (the Poster in docs/guide/files.md)", async () => {
    const api = endpoint();
    const r = await runtime(
      `tool Art  : Images(openai)
tool Rows : Data()
pipeline Poster(subject: String) -> Image:
  subject
    |> Art.generate("{{subject}}, in the style of a woodcut", size: "1024x1024", name: "poster") as made
    |> Rows.get(context.data.made, path: "images.0")`,
      { fetch: api.fetch },
    ).run("Poster", { subject: "a harbour" });
    expect(r.output).toMatchObject({ $media: "image", type: "image/png", name: "poster.png" });
    expect(api.requests[0]!.body.prompt).toBe("a harbour, in the style of a woodcut");
  });

  test("the flowing value is the prompt when no other is given", async () => {
    const api = endpoint();
    await runtime(DRAW("Images(openai)", "Art.generate(n: 1)"), { fetch: api.fetch }).run("Draw", { prompt: "a quiet harbour" });
    expect(api.requests[0]!.body.prompt).toBe("a quiet harbour");
  });

  test("a link in the answer is fetched, from public addresses only", async () => {
    const png = placeholderImage("linked");
    const api = endpoint({
      reply: (s) => (s.url.includes("/images/generations") ? Response.json({ data: [{ url: "https://93.184.216.34/pic.png" }] }) : new Response(png)),
    });
    const r = await runtime(DRAW(`Images(openai, model: "dall-e-2", size: "256x256")`, `Art.generate("a fox", name: "fox")`), { fetch: api.fetch }).run("Draw", { prompt: "x" });
    expect((r.output as any).images[0]).toMatchObject({ $media: "image", type: "image/png", name: "fox.png" });
    expect(api.requests.map((q) => q.url)).toEqual(["https://api.openai.com/v1/images/generations", "https://93.184.216.34/pic.png"]);

    const local = endpoint({ reply: (s) => (s.url.includes("/images/generations") ? Response.json({ data: [{ url: "https://127.0.0.1/pic.png" }] }) : undefined) });
    await expect(runtime(DRAW(`Images(openai, model: "dall-e-2", size: "256x256")`), { fetch: local.fetch }).run("Draw", { prompt: "x" })).rejects.toThrow(/private address/);
  });

  test("an answer that is not a picture is an error, and costs nothing", async () => {
    const api = endpoint({ reply: () => Response.json({ data: [{ b64_json: Buffer.from("not a picture at all").toString("base64") }] }) });
    const rt = runtime(DRAW(), { fetch: api.fetch });
    await expect(rt.run("Draw", { prompt: "x" })).rejects.toThrow(/not a PNG, JPEG, GIF or WebP image/);
    const empty = runtime(DRAW(), { fetch: endpoint({ reply: () => Response.json({ data: [] }) }).fetch });
    await expect(empty.run("Draw", { prompt: "x" })).rejects.toThrow(/returned no images/);
  });

  test("an HTTP error says what the service said, without the key if the service quoted it, and costs nothing", async () => {
    const api = endpoint({ reply: () => new Response(`{"error":{"message":"Incorrect API key provided: ${KEY}"}}`, { status: 401 }) });
    const rt = runtime(DRAW(), { fetch: api.fetch });
    const err = await rt.run("Draw", { prompt: "x" }).catch((e: Error) => e);
    expect((err as Error).message).toContain("failed (401)");
    expect((err as Error).message).toContain("[secret OPENAI_API_KEY]");
    expect((err as Error).message).not.toContain(KEY);
  });

  test("a key written in the declaration is masked too, and sent only to the endpoint it is for", async () => {
    const written = "tg-written-key-0123456789";
    const api = endpoint({ reply: () => new Response(`bad key ${written}`, { status: 403 }) });
    const rt = runtime(DRAW(`Images(openai, baseUrl: "https://images.example.com/v1", apiKey: "${written}", model: "flux", price: 0.003)`), { fetch: api.fetch });
    const err = (await rt.run("Draw", { prompt: "x" }).catch((e: Error) => e)) as Error;
    expect(api.requests[0]).toMatchObject({ url: "https://images.example.com/v1/images/generations", auth: `Bearer ${written}` });
    expect(err.message).not.toContain(written);
    expect(err.message).toContain("[secret Art_API_KEY]");
  });

  test("OpenAI's key from the environment is never sent to another endpoint", async () => {
    const api = endpoint();
    const rt = runtime(DRAW(`Images(openai, baseUrl: "http://localhost:7860/v1", model: "local", price: 0)`), { fetch: api.fetch });
    const r = await rt.run("Draw", { prompt: "x" });
    expect(api.requests[0]!.auth).toBeNull();
    expect(JSON.stringify(api.requests)).not.toContain(KEY);
    expect((r.output as any).cost).toBe(0);
    expect(api.requests[0]!.body).toMatchObject({ model: "local", response_format: "b64_json" });
  });

  test("with no key, the error says what to set, and nothing is sent", async () => {
    const api = endpoint();
    await expect(runtime(DRAW(), { fetch: api.fetch, env: {} }).run("Draw", { prompt: "x" })).rejects.toThrow(/needs OPENAI_API_KEY/);
    expect(api.requests).toHaveLength(0);
  });

  test("a model with no price is refused before anything is sent, until the tool says what it costs", async () => {
    const api = endpoint();
    await expect(runtime(DRAW(`Images(openai, model: "flux-dev")`), { fetch: api.fetch }).run("Draw", { prompt: "x" })).rejects.toThrow(/no price for flux-dev at 1024x1024.*price: 0\.04/);
    expect(api.requests).toHaveLength(0);
    // auto quality can't be priced either.
    await expect(runtime(DRAW(`Images(openai)`, `Art.generate("x", quality: "auto")`), { fetch: api.fetch }).run("Draw", { prompt: "x" })).rejects.toThrow(/no price for gpt-image-1 at 1024x1024, auto/);
    const r = await runtime(DRAW(`Images(openai, model: "flux-dev", price: 0.01)`), { fetch: api.fetch }).run("Draw", { prompt: "x" });
    expect((r.output as any).cost).toBeCloseTo(0.02, 6);
    expect(r.context.meta.cost).toBeCloseTo(0.02, 6);
  });

  test("bad settings and arguments say so before a request", async () => {
    const api = endpoint();
    await expect(runtime(DRAW(`Images(stability)`), { fetch: api.fetch }).run("Draw", { prompt: "x" })).rejects.toThrow(/Images\(stability\) names no service/);
    await expect(runtime(DRAW(`Images(openai, price: -1)`), { fetch: api.fetch }).run("Draw", { prompt: "x" })).rejects.toThrow(/price: must be a number of USD an image/);
    await expect(runtime(DRAW(`Images(openai)`, `Art.generate("x", n: 11)`), { fetch: api.fetch }).run("Draw", { prompt: "x" })).rejects.toThrow(/from 1 to 10/);
    await expect(runtime(DRAW(`Images(openai)`, `Art.edit("x")`), { fetch: api.fetch }).run("Draw", { prompt: "x" })).rejects.toThrow(/has no method "edit"/);
    expect(api.requests).toHaveLength(0);
  });

  test("declared like the other tools: it validates, and halo tools lists it", () => {
    expect(validate(parse(DRAW()))).toEqual([]);
    const methods = BUILTIN_PROVIDER_INFO.Images!.methods as Array<{ name: string; effect: string; spends?: boolean; produces?: string }>;
    expect(methods).toHaveLength(1);
    expect(methods[0]).toMatchObject({ name: "generate", effect: "external", spends: true, produces: "image" });
  });
});

describe("a pictured pipeline in a replay", () => {
  test("a replay answers from the recording: no request, no cost", async () => {
    const { replayMocks } = await import("../src/runtime/replay");
    const calls: any[] = [];
    const api = endpoint();
    const first = await runtime(DRAW(), { fetch: api.fetch, recorder: (c) => calls.push(c) }).run("Draw", { prompt: "x" });
    expect(api.requests).toHaveLength(1);
    const again = endpoint();
    const rt = runtime(DRAW(), { fetch: again.fetch });
    rt.mockAll(replayMocks({ runId: "r", pipeline: "Draw", args: first.context.input, startedAt: "", calls } as any));
    const r = await rt.run("Draw", first.context.input as Record<string, unknown>);
    expect(again.requests).toHaveLength(0);
    expect(r.context.meta.cost).toBe(0);
    expect((r.output as any).images.map((i: any) => i.sha256)).toEqual((first.output as any).images.map((i: any) => i.sha256));
  });
});

describe("what an agent that chooses the call may do", () => {
  const agentSrc = (rules: string, requires = "requires Policy") => `${rules}
tool Art : Images(openai, quality: "low")
agent Artist [openai/gpt-4o] equips Art
  ${requires}
pipeline Make(subject: String) -> Result:
  subject |> Artist.work(tools: [Art])`;
  const script = (...steps: unknown[]) => {
    const seen: MockRequest[] = [];
    return { seen, mock: (req: MockRequest) => (seen.push(structuredClone({ ...req })), steps[Math.min((req.step ?? 1) - 1, steps.length - 1)]) };
  };
  const violations = (events: RuntimeEvent[]) => events.filter((e) => e.type === "violation") as Array<Extract<RuntimeEvent, { type: "violation" }>>;

  test("the picture is shown to the agent that asked for it", async () => {
    const api = endpoint();
    const { mock, seen } = script([useTool("Art.generate", { prompt: "a fox", n: 2 })], "Here you go.");
    const rt = runtime(agentSrc("policy Policy : MaxWords(100)"), { fetch: api.fetch });
    rt.mockAll({ "Artist.work": mock });
    const r = await rt.run("Make", { subject: "fox" });
    expect(r.output).toBe("Here you go.");
    expect(api.requests).toHaveLength(1);
    expect(seen[1]!.messages!.find((m) => m.role === "tool")!.media).toHaveLength(2);
    expect(r.context.meta.calls.find((c) => c.target === "Art.generate")?.agent).toBe("Artist");
  });

  test("MaxSpend: a call that couldn't fit is refused before anything is sent", async () => {
    const api = endpoint();
    const events: RuntimeEvent[] = [];
    const { mock, seen } = script([useTool("Art.generate", { prompt: "a fox", n: 4 })], "Couldn't.");
    const rt = runtime(agentSrc("policy Policy : MaxSpend(0.02)"), { fetch: api.fetch, onEvent: (e) => events.push(e) });
    rt.mockAll({ "Artist.work": mock });
    const r = await rt.run("Make", { subject: "fox" });
    expect(api.requests).toHaveLength(0);
    expect(r.context.meta.cost).toBe(0);
    expect(seen[1]!.messages!.at(-1)!.content).toMatch(/Error: Budget exceeded: spent \$0\.0000 of \$0\.02, and Art\.generate would cost up to \$0\.0440 more/);
    expect(violations(events)).toMatchObject([{ policy: "Policy", rule: "MaxSpend", phase: "budget" }]);
  });

  test("MaxSpend: what fits is made, and counts toward what the agent may spend", async () => {
    const api = endpoint();
    const { mock, seen } = script([useTool("Art.generate", { prompt: "a fox", n: 2 })], [useTool("Art.generate", { prompt: "a hare", n: 2 })], "Done.");
    const rt = runtime(agentSrc("policy Policy : MaxSpend(0.03)"), { fetch: api.fetch });
    rt.mockAll({ "Artist.work": mock });
    const r = await rt.run("Make", { subject: "fox" });
    // $0.022 for the first two; the next two would take it to $0.044.
    expect(api.requests).toHaveLength(1);
    expect(r.context.meta.cost).toBeCloseTo(0.022, 6);
    expect(seen[2]!.messages!.at(-1)!.content).toMatch(/Budget exceeded: spent \$0\.0220 of \$0\.03, and Art\.generate would cost up to \$0\.0220 more/);
  });

  test("MaxSpend: calls running at once see each other's holds, so together they stay inside the budget", async () => {
    const api = endpoint({ wait: 20 });
    const rt = runtime(
      `policy Policy : MaxSpend(0.025)
tool Art : Images(openai, quality: "low")
agent Artist [openai/gpt-4o] equips Art
  requires Policy
pipeline Make(subject: String) -> Result:
  subject |* each(style in ["a", "b", "c"], concurrency: 3) => Artist.work("{{style}}", tools: [Art]) as made`,
      { fetch: api.fetch },
    );
    rt.mockAll({ "Artist.work": (req: MockRequest) => ((req.step ?? 1) === 1 ? [useTool("Art.generate", { prompt: req.prompt })] : String((req.messages!.at(-1) as { content: string }).content.startsWith("Error") ? "refused" : "made")) });
    const r = await rt.run("Make", { subject: "x" });
    // Each wants $0.011: two fit in $0.025, the third doesn't.
    expect(api.requests).toHaveLength(2);
    expect((r.output as string[]).slice().sort()).toEqual(["made", "made", "refused"]);
    expect(r.context.meta.cost).toBeCloseTo(0.022, 6);
  });

  test("a pipeline's own call isn't an agent's: it is counted in the run's cost, and later agent calls see it", async () => {
    const api = endpoint();
    const events: RuntimeEvent[] = [];
    const rt = runtime(
      `policy Tiny : MaxSpend(0.01)
tool Art : Images(openai, quality: "low")
agent Judge [openai/gpt-4o]
  requires Tiny
pipeline Pick(subject: String) -> Result:
  subject |> Art.generate("a fox", n: 2) as shots |> Judge.choose("Which?", context.data.shots)`,
      { fetch: api.fetch, onEvent: (e) => events.push(e) },
    );
    rt.mockAll({ Judge: "the first" });
    // Two pictures cost $0.022: the judge's own limit is $0.01, so it is refused.
    await expect(rt.run("Pick", { subject: "x" })).rejects.toThrow(/Budget exceeded/);
    expect(api.requests).toHaveLength(1);
  });

  test("AllowMedia: an agent whose policies keep out images isn't sent to make them, and nothing is spent", async () => {
    const api = endpoint();
    const events: RuntimeEvent[] = [];
    const { mock, seen } = script([useTool("Art.generate", { prompt: "a fox" })], "Couldn't.");
    const rt = runtime(agentSrc("policy Policy : Redact(PII)"), { fetch: api.fetch, onEvent: (e) => events.push(e) });
    rt.mockAll({ "Artist.work": mock });
    const r = await rt.run("Make", { subject: "fox" });
    expect(api.requests).toHaveLength(0);
    expect(seen[1]!.messages!.at(-1)!.content).toMatch(/Refused by policy "Policy": Art\.generate makes images: Agent "Artist" was sent an image, which Redact can't read\. Add AllowMedia\(image\)/);
    expect(violations(events)).toMatchObject([{ policy: "Policy", rule: "AllowMedia", phase: "tool" }]);
    expect(r.context.meta.cost).toBe(0);
  });

  test("AllowMedia(image) lets it, and AllowMedia(pdf) alone doesn't", async () => {
    const api = endpoint();
    const ok = script([useTool("Art.generate", { prompt: "a fox" })], "Done.");
    const a = runtime(agentSrc("policy Policy : Redact(PII) & AllowMedia(image)"), { fetch: api.fetch });
    a.mockAll({ "Artist.work": ok.mock });
    await a.run("Make", { subject: "fox" });
    expect(api.requests).toHaveLength(1);
    expect(ok.seen[1]!.messages!.find((m) => m.role === "tool")!.media).toHaveLength(1);

    const no = script([useTool("Art.generate", { prompt: "a fox" })], "Couldn't.");
    const b = runtime(agentSrc("policy Policy : AllowMedia(pdf)"), { fetch: api.fetch });
    b.mockAll({ "Artist.work": no.mock });
    await b.run("Make", { subject: "fox" });
    expect(api.requests).toHaveLength(1);
    expect(no.seen[1]!.messages!.at(-1)!.content).toMatch(/makes images: Agent "Artist" was sent an image, and its policy allows only pdf/);
  });

  test("AllowEffects(read) keeps it out: generating is an external call", async () => {
    const api = endpoint();
    const rt = runtime(agentSrc("policy Policy : AllowEffects(read)"), { fetch: api.fetch });
    rt.mockAll({ "Artist.work": "never asked" });
    await expect(rt.run("Make", { subject: "fox" })).rejects.toThrow(/its policies allow none of their methods/);
    expect(api.requests).toHaveLength(0);
    const ok = runtime(agentSrc("policy Policy : AllowEffects(read, external)"), { fetch: api.fetch });
    const { mock, seen } = script("fine");
    ok.mockAll({ "Artist.work": mock });
    await ok.run("Make", { subject: "fox" });
    expect(seen[0]!.tools).toContain("Art.generate");
  });
});

describe("halo plan", () => {
  test("shows an external call that costs money, for a pipeline's call and an agent's", () => {
    const direct = formatPlan(plan(parse(DRAW()), "Draw", { providerInfo: (p) => BUILTIN_PROVIDER_INFO[p] }));
    expect(direct).toContain("calls Art.generate: external");
    expect(direct).toContain("costs money on every call, billed by its service");
    expect(direct).toContain("Art.generate");
    const agent = formatPlan(
      plan(parse(`tool Art : Images(openai)\nagent A [openai/gpt-4o] equips Art\npipeline P(x: String) -> Result:\n  x |> A.go(tools: [Art])`), "P", { providerInfo: (p) => BUILTIN_PROVIDER_INFO[p] }),
    );
    expect(agent).toContain("may call Art.generate: external");
    expect(agent).toContain("Art.generate costs money on every call");
  });
});

describe("halo test", () => {
  test("every picture is a real, different file, and nothing is sent or spent", async () => {
    const api = endpoint();
    const program = parse(DRAW());
    const rt = new HaloRuntime({ env: {}, blobs: new MemoryBlobStore(), fetch: api.fetch, logger: quiet }).load(program);
    mockEverything(rt, program);
    const r = await rt.run("Draw", { prompt: "x" });
    const out = r.output as { images: any[]; cost: number; model: string };
    expect(api.requests).toHaveLength(0);
    expect(out.cost).toBe(0);
    expect(out.images.map((i) => i.name)).toEqual(["fox-1.png", "fox-2.png"]);
    expect(new Set(out.images.map((i) => i.sha256)).size).toBe(2);
    expect(r.context.meta.cost).toBe(0);
    // The stand-ins are files a gate, Studio or a later stage can read.
    expect(sniff(placeholderImage("a"))).toMatchObject({ kind: "image", type: "image/png", width: 72, height: 72 });
  });

  test("they are the same for the same prompt, and a bad call fails the test the way it would fail a run", () => {
    const a = mockGenerate("Art.generate", ["a fox"], {});
    const b = mockGenerate("Art.generate", ["a fox"], {});
    expect(a.images[0]!.bytes).toEqual(b.images[0]!.bytes);
    expect(mockGenerate("Art.generate", ["a hare"], {}).images[0]!.bytes).not.toEqual(a.images[0]!.bytes);
    expect(() => mockGenerate("Art.generate", ["a fox"], { n: 11 })).toThrow(/from 1 to 10/);
    expect(() => mockGenerate("Art.generate", [], {})).toThrow(/needs a prompt/);
  });

  test("a mocks file can still answer for the tool", async () => {
    const program = parse(DRAW());
    const rt = new HaloRuntime({ env: {}, blobs: new MemoryBlobStore(), logger: quiet }).load(program);
    mockEverything(rt, program);
    rt.mockAll({ "Art.generate": { images: [], model: "canned", size: "1x1", cost: 0 } });
    expect(((await rt.run("Draw", { prompt: "x" })).output as any).model).toBe("canned");
  });
});
