import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type HaloServer, type ServeOptions } from "../src/serve/server";
import type { MockRequest } from "../src/runtime/runtime";
import { MediaBytes } from "../src/runtime/media";
import { H, type Manifest, type ManifestPipeline, type PublicManifest } from "../src/remote/types";

const tmp = mkdtempSync(join(tmpdir(), "halo-remote-serve-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const quiet = { log() {}, warn() {}, error() {} };

const FLOW = `
agent Writer [openai/gpt-4o]
tool Store : VectorStore(namespace: "drafts")

// Counts things, for other departments.
pipeline Count(n: Number) -> Result:
  n |> Writer.count()

pipeline Secret(n: Number) -> Result:
  n |> Writer.secret()

pipeline Gated(topic: String) -> Result:
  topic
    |> Writer.draft("Draft a note about {{topic}}") as draft
    |! yield(msg: "Publish this draft?") as review
    |? (context.data.review.approved == true)
    |> Writer.publish(context.data.draft)

pipeline Slow(n: Number) -> Result:
  n |> Writer.slow()

pipeline Boom(n: Number) -> Result:
  n |> Writer.boom()

pipeline Halting(n: Number) -> Result:
  n
    |> Writer.count() as c
    |? (context.data.c == "never")
    |> Writer.count()
`;

const PRICES = { "openai/gpt-4o": { input: 2.5, output: 10 } };

const DISCOVERY = {
  instance: { name: "finance", environment: "prod", owner: "finance-platform@corp.example" },
  expose: [
    { pipeline: "Count", to: "*" },
    { pipeline: "Gated", to: "*", description: "Asks a person at finance before it publishes" },
    { pipeline: "Slow", to: ["hr"] },
    { pipeline: "Boom", to: ["peer:hr"] },
    { pipeline: "Halting", to: ["hr"] },
  ],
};

const OP = { Authorization: "Bearer op-token" };
const HR = { Authorization: "Bearer hr-token" };
const OPS = { Authorization: "Bearer ops-token" };

type Served = HaloServer & { calls: string[]; release: () => void };

async function serve(extra: Partial<ServeOptions> = {}, flow = FLOW, dir = mkdtempSync(join(tmp, "app-"))): Promise<Served> {
  await Bun.write(join(dir, "flow.halo"), flow);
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
    peers: { hr: { token: "hr-token" }, ops: { token: "ops-token" } },
    discovery: DISCOVERY,
    prices: PRICES,
    onRuntime: (rt) =>
      rt.mockAll({
        "Writer.count": (r: MockRequest) => (calls.push(`count:${r.input}`), `count ${r.input}`),
        "Writer.secret": () => (calls.push("secret"), "classified"),
        "Writer.draft": (r: MockRequest) => (calls.push(`draft:${r.input}`), `Draft about ${r.input}`),
        "Writer.publish": (r: MockRequest) => (calls.push("publish"), `Published: ${r.args[0]}`),
        "Writer.slow": async () => (calls.push("slow"), await gate, "slow done"),
        "Writer.boom": () => {
          calls.push("boom");
          throw new Error("the model fell over");
        },
      }),
    ...extra,
  });
  return Object.assign(server, { calls, release });
}

/** Runs `fn` against a server, then lets gated runs finish and stops it. */
async function using<T>(fn: (s: Served) => Promise<T>, extra: Partial<ServeOptions> = {}, flow = FLOW): Promise<T> {
  const s = await serve(extra, flow);
  try {
    return await fn(s);
  } finally {
    s.release();
    await s.stop();
  }
}

const get = (s: HaloServer, path: string, headers: Record<string, string> = OP) => fetch(`${s.url}${path}`, { headers });
const post = (s: HaloServer, path: string, body: unknown = {}, headers: Record<string, string> = OP) =>
  fetch(`${s.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const run = (s: HaloServer, name: string, args: unknown, headers: Record<string, string> = OP, extra: Record<string, unknown> = {}) =>
  post(s, `/api/pipelines/${name}/runs`, { args, ...extra }, headers);
const manifestOf = async (s: HaloServer, headers: Record<string, string> = OP) => (await (await get(s, "/.well-known/halo.json", headers)).json()) as Manifest;
const names = (m: Manifest) => m.pipelines.map((p) => p.name);
const mcp = async (s: HaloServer, method: string, params: unknown, headers: Record<string, string> = OP) =>
  (await (await post(s, "/mcp", { jsonrpc: "2.0", id: 1, method, params }, headers)).json()) as any;

describe("the manifest", () => {
  test("the operator sees every pipeline, with plans and digests", async () => {
    await using(async (s) => {
      const res = await get(s, "/.well-known/halo.json");
      expect(res.status).toBe(200);
      const m = (await res.json()) as Manifest;
      expect(m.manifest).toBe(1);
      expect(m.instance).toEqual({ name: "finance", environment: "prod", owner: "finance-platform@corp.example" });
      expect(names(m)).toEqual(["Boom", "Count", "Gated", "Halting", "Secret", "Slow"]);
      expect(m.endpoints).toMatchObject({ run: "/api/pipelines/{name}/runs", plan: "/api/pipelines/{name}/plan", manifest: "/.well-known/halo.json", mcp: "/mcp" });
      const count = m.pipelines.find((p) => p.name === "Count")!;
      expect(count).toMatchObject({ params: [{ name: "n", type: "Number" }], returns: "Result", description: "Counts things, for other departments." });
      expect(count.contract).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(count.effectsDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(count.plan.maxCost).toBeGreaterThan(0);
      expect(count.plan.pauses).toBe(false);
      expect(m.pipelines.find((p) => p.name === "Gated")!.plan.pauses).toBe(true);
      // The tag covers the whole document (cost and description too), not only the digest of contracts and effects.
      expect(res.headers.get("etag")).toMatch(/^"[0-9a-f]{64}"$/);
      expect(res.headers.get("etag")).not.toBe(`"${m.digest}"`);
      expect(res.headers.get("cache-control")).toBe("private, no-cache");
      expect(res.headers.get("vary")).toBe("Authorization");
    });
  });

  test("without a token it is refused, unless the instance publishes a public view", async () => {
    await using(async (s) => {
      expect((await fetch(`${s.url}/.well-known/halo.json`)).status).toBe(401);
      expect((await get(s, "/.well-known/halo.json", { Authorization: "Bearer nope" })).status).toBe(401);
    });
    await using(
      async (s) => {
        const anon = await fetch(`${s.url}/.well-known/halo.json`);
        expect(anon.status).toBe(200);
        expect(anon.headers.get("cache-control")).toBe("public, max-age=60");
        const pub = (await anon.json()) as PublicManifest & { pipelines?: unknown; digest?: unknown };
        expect(pub).toEqual({ manifest: 1, halo: expect.any(String), instance: { name: "finance", environment: "prod", owner: "finance-platform@corp.example" }, endpoints: { manifest: "/.well-known/halo.json" }, auth: { schemes: ["bearer"] } });
        expect(JSON.stringify(pub)).not.toContain("Count");
        // A wrong token gets the same public view; a right one still gets everything.
        expect((await get(s, "/.well-known/halo.json", { Authorization: "Bearer nope" })).status).toBe(200);
        expect(names(await manifestOf(s))).toContain("Secret");
        expect(names(await manifestOf(s, HR))).toEqual(["Boom", "Count", "Gated", "Halting", "Slow"]);
      },
      { discovery: { ...DISCOVERY, public: true } },
    );
  });

  test("If-None-Match gets 304 until the pipelines change", async () => {
    await using(async (s) => {
      const first = await get(s, "/.well-known/halo.json");
      const etag = first.headers.get("etag")!;
      const again = await get(s, "/.well-known/halo.json", { ...OP, "If-None-Match": etag });
      expect(again.status).toBe(304);
      expect(await again.text()).toBe("");
      expect(again.headers.get("etag")).toBe(etag);
      expect((await get(s, "/.well-known/halo.json", { ...OP, "If-None-Match": `W/${etag}, "other"` })).status).toBe(304);
      expect((await get(s, "/.well-known/halo.json", { ...OP, "If-None-Match": '"other"' })).status).toBe(200);
      // A peer sees fewer pipelines, so its tag differs from the operator's.
      expect((await get(s, "/.well-known/halo.json", { ...HR, "If-None-Match": etag })).status).toBe(200);
    });
  });

  test("a peer sees only what is exposed to it, in the manifest, the list, the plan and over MCP", async () => {
    await using(async (s) => {
      const hr = await manifestOf(s, HR);
      const ops = await manifestOf(s, OPS);
      expect(names(hr)).toEqual(["Boom", "Count", "Gated", "Halting", "Slow"]);
      expect(names(ops)).toEqual(["Count", "Gated"]);
      expect(hr.digest).not.toBe(ops.digest);
      // A rule's description applies in every view.
      expect(ops.pipelines.find((p) => p.name === "Gated")!.description).toBe("Asks a person at finance before it publishes");
      expect((await manifestOf(s)).pipelines.find((p) => p.name === "Gated")!.description).toBe("Asks a person at finance before it publishes");

      const list = async (h: Record<string, string>) => ((await (await get(s, "/api/pipelines", h)).json()) as Array<{ name: string }>).map((p) => p.name);
      expect(await list(HR)).toEqual(["Count", "Gated", "Slow", "Boom", "Halting"]);
      expect(await list(OPS)).toEqual(["Count", "Gated"]);
      expect(await list(OP)).toContain("Secret");

      expect((await get(s, "/api/pipelines/Count/plan", OPS)).status).toBe(200);
      expect((await get(s, "/api/pipelines/Slow/plan", OPS)).status).toBe(404);
      expect((await get(s, "/api/pipelines/Secret/plan", HR)).status).toBe(404);
      expect((await get(s, "/api/pipelines/Nothing/plan", HR)).status).toBe(404);
      expect((await get(s, "/api/pipelines/Secret/plan", OP)).status).toBe(200);

      const tools = (h: Record<string, string>) => mcp(s, "tools/list", {}, h).then((r) => r.result.tools.map((t: { name: string }) => t.name).sort());
      expect(await tools(OPS)).toEqual(["Count", "Gated"]);
      expect(await tools(HR)).toEqual(["Boom", "Count", "Gated", "Halting", "Slow"]);
      expect(await tools(OP)).toContain("Secret");
    });
  });

  test("peers named in a rule, with or without the peer: prefix, are the same", async () => {
    await using(async (s) => {
      expect(names(await manifestOf(s, HR))).toContain("Boom");
      expect(names(await manifestOf(s, OPS))).not.toContain("Boom");
    });
  });

  test("exposing \"all\" shows every pipeline to every peer", async () => {
    await using(
      async (s) => {
        expect(names(await manifestOf(s, OPS))).toEqual(["Boom", "Count", "Gated", "Halting", "Secret", "Slow"]);
      },
      { discovery: { instance: { name: "finance" }, expose: "all" } },
    );
  });

  test("a server without discovery behaves as before: the operator sees everything, a peer nothing", async () => {
    await using(
      async (s) => {
        expect(names(await manifestOf(s))).toHaveLength(6);
        expect((await manifestOf(s)).instance).toEqual({ name: "halo" });
        expect(await (await get(s, "/api/pipelines", HR)).json()).toEqual([]);
      },
      { discovery: undefined },
    );
  });
});

describe("digests", () => {
  const entry = (m: Manifest, name: string): ManifestPipeline => m.pipelines.find((p) => p.name === name)!;

  test("are stable across restarts and across prompt, model and price edits", async () => {
    const dir = mkdtempSync(join(tmp, "stable-"));
    const a = await serve({}, FLOW, dir);
    const before = await manifestOf(a);
    await a.stop();
    const b = await serve({}, FLOW, dir);
    const after = await manifestOf(b);
    await b.stop();
    expect(after).toEqual(before);

    const edited = FLOW.replace("agent Writer [openai/gpt-4o]", "agent Writer [openai/gpt-4o-mini, temp: 0.2]").replace("Draft a note about {{topic}}", "Write a short, friendly post about {{topic}}");
    const c = await serve({}, edited);
    const changed = await manifestOf(c);
    await c.stop();
    for (const p of before.pipelines) {
      expect(entry(changed, p.name).contract).toBe(p.contract);
      expect(entry(changed, p.name).effectsDigest).toBe(p.effectsDigest);
    }
    expect(changed.digest).toBe(before.digest);
  });

  test("a new parameter changes the contract, and only the contract", async () => {
    const before = await using(manifestOf);
    const after = await using(manifestOf, {}, FLOW.replace("pipeline Count(n: Number)", "pipeline Count(n: Number, label: String?)"));
    expect(entry(after, "Count").contract).not.toBe(entry(before, "Count").contract);
    expect(entry(after, "Count").effectsDigest).toBe(entry(before, "Count").effectsDigest);
    expect(entry(after, "Count").params).toEqual([{ name: "n", type: "Number" }, { name: "label", type: "String?" }]);
    expect(entry(after, "Secret").contract).toBe(entry(before, "Secret").contract);
    expect(after.digest).not.toBe(before.digest);
  });

  test("a new tool call changes the effects, and only the effects", async () => {
    const before = await using(manifestOf);
    const after = await using(manifestOf, {}, FLOW.replace("pipeline Count(n: Number) -> Result:\n  n |> Writer.count()", "pipeline Count(n: Number) -> Result:\n  n |> Store.add(n) |> Writer.count()"));
    expect(entry(after, "Count").effectsDigest).not.toBe(entry(before, "Count").effectsDigest);
    expect(entry(after, "Count").contract).toBe(entry(before, "Count").contract);
    expect(entry(after, "Count").plan.effects.map((e) => e.target)).toContain("Store.add");
    expect(after.digest).not.toBe(before.digest);
  });
});

describe("the plan endpoint", () => {
  test("matches the manifest's entry and carries the pins as headers", async () => {
    await using(async (s) => {
      const m = await manifestOf(s, HR);
      for (const p of m.pipelines) {
        const res = await get(s, `/api/pipelines/${p.name}/plan`, HR);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(p);
        expect(res.headers.get(H.contract)).toBe(p.contract);
        expect(res.headers.get(H.effects)).toBe(p.effectsDigest);
        expect(res.headers.get(H.instance)).toBe("finance");
      }
    });
  });

  test("needs a token", async () => {
    await using(async (s) => {
      expect((await fetch(`${s.url}/api/pipelines/Count/plan`)).status).toBe(401);
    });
  });
});

describe("starting runs", () => {
  test("an unexposed pipeline is 404 for a peer, the same as one that doesn't exist; the operator may run it", async () => {
    await using(async (s) => {
      const unexposed = await run(s, "Secret", { n: 1 }, HR);
      const missing = await run(s, "Nothing", { n: 1 }, HR);
      expect(unexposed.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(await unexposed.json()).toEqual(await missing.json());
      expect((await run(s, "Slow", { n: 1 }, OPS)).status).toBe(404);
      expect(s.calls).toEqual([]);

      const ok = await run(s, "Secret", { n: 1 }, OP, { wait: true });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ status: "completed", output: "classified" });
    });
  });

  test("a peer starts an exposed pipeline, owns the run, and every answer carries the pins", async () => {
    await using(async (s) => {
      const pin = ((await (await get(s, "/api/pipelines/Count/plan", HR)).json()) as ManifestPipeline);
      const started = await run(s, "Count", { n: 3 }, HR);
      expect(started.status).toBe(202);
      expect(started.headers.get(H.contract)).toBe(pin.contract);
      expect(started.headers.get(H.effects)).toBe(pin.effectsDigest);
      expect(started.headers.get(H.instance)).toBe("finance");
      const { runId } = (await started.json()) as { runId: string };
      expect((await s.settled(runId))?.context.meta.owner).toBe("peer:hr");

      const waited = await run(s, "Count", { n: 4 }, HR, { wait: true });
      expect(waited.status).toBe(200);
      expect(waited.headers.get(H.contract)).toBe(pin.contract);
      expect(await waited.json()).toMatchObject({ status: "completed", output: "count 4", cost: expect.any(Number) });
    });
  });

  test("the operator's other behavior is unchanged: a bad call is still a 400", async () => {
    await using(async (s) => {
      expect(await (await run(s, "Count", {}, OP)).json()).toEqual({ error: "Count needs n" });
      expect(await (await run(s, "Nope", {}, OP)).json()).toMatchObject({ error: expect.stringContaining('Unknown pipeline "Nope"') });
    });
  });

  test("a peer's idempotency keys are its own", async () => {
    await using(async (s) => {
      const first = (await (await run(s, "Count", { n: 1 }, HR, { idempotencyKey: "k1" })).json()) as { runId: string };
      const again = (await (await run(s, "Count", { n: 1 }, HR, { idempotencyKey: "k1" })).json()) as { runId: string; duplicate?: boolean };
      expect(again).toMatchObject({ runId: first.runId, duplicate: true });
      const other = (await (await run(s, "Count", { n: 1 }, OPS, { idempotencyKey: "k1" })).json()) as { runId: string; duplicate?: boolean };
      expect(other.runId).not.toBe(first.runId);
      expect(other.duplicate).toBeUndefined();
      const operator = (await (await run(s, "Count", { n: 1 }, OP, { idempotencyKey: "k1" })).json()) as { runId: string };
      expect(operator.runId).not.toBe(first.runId);
    });
  });
});

describe("preconditions", () => {
  const pins = async (s: HaloServer) => (await (await get(s, "/api/pipelines/Count/plan", HR)).json()) as ManifestPipeline;

  test("a changed contract, effects or cost is a 409 before anything runs", async () => {
    await using(async (s) => {
      const pin = await pins(s);

      const contract = await run(s, "Count", { n: 1 }, { ...HR, [H.expectContract]: "sha256:old" }, { wait: true });
      expect(contract.status).toBe(409);
      expect(await contract.json()).toMatchObject({ code: "contract_changed", contract: pin.contract, effectsDigest: pin.effectsDigest, maxCost: pin.plan.maxCost });
      expect(contract.headers.get(H.contract)).toBe(pin.contract);
      expect(contract.headers.get(H.effects)).toBe(pin.effectsDigest);
      expect(contract.headers.get(H.instance)).toBe("finance");

      const effects = await run(s, "Count", { n: 1 }, { ...HR, [H.expectEffects]: "sha256:old" });
      expect(effects.status).toBe(409);
      expect(await effects.json()).toMatchObject({ code: "effects_changed" });

      const cost = await run(s, "Count", { n: 1 }, { ...HR, [H.maxCost]: "0.001" });
      expect(cost.status).toBe(409);
      expect(await cost.json()).toMatchObject({ code: "cost_changed", maxCost: pin.plan.maxCost });

      expect(s.calls).toEqual([]);
      expect(await (await get(s, "/api/runs")).json()).toEqual([]);
    });
  });

  test("matching pins, and a limit at or above the plan's worst case, let the run start", async () => {
    await using(async (s) => {
      const pin = await pins(s);
      const res = await run(s, "Count", { n: 2 }, { ...HR, [H.expectContract]: pin.contract, [H.expectEffects]: pin.effectsDigest, [H.maxCost]: String(pin.plan.maxCost) }, { wait: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: "completed", output: "count 2" });
      expect((await run(s, "Count", { n: 2 }, { ...HR, [H.maxCost]: "5" })).status).toBe(202);
    });
  });

  test("they apply to any caller that sends the headers, the operator included", async () => {
    await using(async (s) => {
      expect((await run(s, "Count", { n: 1 }, { ...OP, [H.expectContract]: "sha256:old" })).status).toBe(409);
      expect((await run(s, "Secret", { n: 1 }, { ...OP, [H.expectEffects]: "sha256:old" })).status).toBe(409);
      expect(s.calls).toEqual([]);
    });
  });

  test("a cost that is unknown can't be held to a limit", async () => {
    await using(
      async (s) => {
        expect((await pins(s)).plan.maxCost).toBeNull();
        const res = await run(s, "Count", { n: 1 }, { ...HR, [H.maxCost]: "100" });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: "cost_changed", maxCost: null });
        expect(s.calls).toEqual([]);
        // With no limit asked for, it runs as ever.
        expect((await run(s, "Count", { n: 1 }, HR)).status).toBe(202);
      },
      { prices: undefined },
      FLOW.replace("agent Writer [openai/gpt-4o]", "agent Writer [openrouter/openai/o1-pro]"),
    );
  });

  test("a malformed Halo-Max-Cost or Halo-Budget is a 400", async () => {
    await using(async (s) => {
      for (const [header, value] of [[H.maxCost, "cheap"], [H.maxCost, ""], [H.maxCost, "-1"], [H.budget, "lots"], [H.budget, "-0.5"], [H.budget, "Infinity"]] as const) {
        const res = await run(s, "Count", { n: 1 }, { ...HR, [header]: value });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: expect.stringContaining(header) });
      }
      expect(s.calls).toEqual([]);
    });
  });
});

describe("call chains", () => {
  test("a call that would come round again is a 508 loop_detected, before anything runs", async () => {
    await using(async (s) => {
      const res = await run(s, "Count", { n: 1 }, { ...HR, [H.callChain]: "hr/Report,finance/Count,hr/Other" });
      expect(res.status).toBe(508);
      expect(await res.json()).toMatchObject({ code: "loop_detected" });
      expect(res.headers.get(H.instance)).toBe("finance");
      expect(s.calls).toEqual([]);
    });
  });

  test("a chain already as deep as allowed is a 508 chain_too_deep", async () => {
    await using(async (s) => {
      const res = await run(s, "Count", { n: 1 }, { ...HR, [H.callChain]: "a/A,b/B,c/C,d/D" });
      expect(res.status).toBe(508);
      expect(await res.json()).toMatchObject({ code: "chain_too_deep" });
      expect((await run(s, "Count", { n: 1 }, { ...HR, [H.callChain]: "a/A,b/B,c/C" })).status).toBe(202);
    });
    await using(
      async (s) => {
        expect((await run(s, "Count", { n: 1 }, { ...HR, [H.callChain]: "a/A,b/B" })).status).toBe(508);
        expect((await run(s, "Count", { n: 1 }, { ...HR, [H.callChain]: "a/A" })).status).toBe(202);
      },
      { discovery: { ...DISCOVERY, maxDepth: 2 } },
    );
  });

  test("a started run carries the chain, with this hop added", async () => {
    await using(async (s) => {
      const { runId } = (await (await run(s, "Count", { n: 1 }, { ...HR, [H.callChain]: "hr/Report" })).json()) as { runId: string };
      expect((await s.settled(runId))?.context.meta.callChain).toEqual(["hr/Report", "finance/Count"]);
      const local = (await (await run(s, "Count", { n: 1 }, OP)).json()) as { runId: string };
      expect((await s.settled(local.runId))?.context.meta.callChain).toEqual(["finance/Count"]);
    });
  });
});

describe("Halo-Budget", () => {
  test("is the run's cap, and a run that has spent it stops before its next model call", async () => {
    await using(async (s) => {
      const capped = (await (await run(s, "Count", { n: 1 }, { ...HR, [H.budget]: "0.25" })).json()) as { runId: string };
      expect((await s.settled(capped.runId))?.context.meta.budgetCap).toBe(0.25);

      // A budget of nothing: the run is refused at its first model call, so the model is never asked.
      const none = await run(s, "Count", { n: 2 }, { ...HR, [H.budget]: "0" }, { wait: true });
      expect(none.status).toBe(200);
      expect(await none.json()).toMatchObject({ status: "error", error: expect.stringContaining("Budget exceeded") });
      expect(s.calls).toEqual(["count:1"]);
    });
  });

  test("without the header a run has no cap", async () => {
    await using(async (s) => {
      const { runId } = (await (await run(s, "Count", { n: 1 }, HR)).json()) as { runId: string };
      expect((await s.settled(runId))?.context.meta.budgetCap).toBeUndefined();
    });
  });
});

describe("a paused run over the API", () => {
  test("wait=true says what it waits for and where this instance's people can answer", async () => {
    await using(async (s) => {
      const res = await run(s, "Gated", { topic: "tides" }, HR, { wait: true });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { runId: string; status: string; waitingFor: string; approveUrl?: string };
      expect(body).toMatchObject({ status: "paused", waitingFor: "yield" });
      // The link answers the pause for whoever opens it, so a peer isn't given it: Finance's own people answer, in Finance's own channel.
      expect(body.approveUrl).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain("/approve/");
      expect(res.headers.get(H.instance)).toBe("finance");
      // The operator is, as before.
      const own = (await (await run(s, "Gated", { topic: "tides" }, OP, { wait: true })).json()) as { runId: string; approveUrl: string };
      expect(own.approveUrl).toBe((await s.approvalUrl(own.runId))!);
      expect(own.approveUrl).toContain(`/approve/${own.runId}?sig=`);
    });
  });
});

describe("a run's result", () => {
  const result = async (s: HaloServer, runId: string, headers: Record<string, string> = OP) => {
    const res = await get(s, `/api/runs/${runId}/result`, headers);
    return { status: res.status, body: (await res.json()) as any };
  };

  test("running, then completed", async () => {
    await using(async (s) => {
      const { runId } = (await (await run(s, "Slow", { n: 1 }, HR)).json()) as { runId: string };
      await Bun.sleep(30);
      expect(await result(s, runId, HR)).toEqual({ status: 200, body: { runId, status: "running", done: false } });
      s.release();
      await s.settled(runId);
      const done = await result(s, runId, HR);
      expect(done.body).toMatchObject({ runId, status: "completed", done: true, output: "slow done", cost: expect.any(Number), durationMs: expect.any(Number) });
      expect(done.body.error).toBeUndefined();
      expect(done.body.paused).toBeUndefined();
    });
  });

  test("halted, with the condition that closed", async () => {
    await using(async (s) => {
      const { runId } = (await (await run(s, "Halting", { n: 1 }, HR)).json()) as { runId: string };
      await s.settled(runId);
      const r = await result(s, runId, HR);
      expect(r.body).toMatchObject({ status: "halted", done: true });
      expect(r.body.halted.condition).toBeString();
      expect(r.body.halted.condition).toContain("never");
    });
  });

  test("error, with why", async () => {
    await using(async (s) => {
      const { runId } = (await (await run(s, "Boom", { n: 1 }, HR)).json()) as { runId: string };
      await s.settled(runId);
      const r = await result(s, runId, HR);
      expect(r.body).toMatchObject({ status: "error", done: true, error: expect.stringContaining("the model fell over") });
    });
  });

  test("a file in the output is an address for the operator and inline bytes for a peer, who can't fetch this server's blobs", async () => {
    const flow = 'tool Files : Clock()\n\npipeline Render(n: Number) -> Result:\n  n |> Files.make()\n';
    const png = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
    await using(
      async (s) => {
        const { runId } = (await (await run(s, "Render", { n: 1 }, HR)).json()) as { runId: string };
        await s.settled(runId);
        const peer = await result(s, runId, HR);

        expect(peer.body.output).toMatchObject({ type: "image/png", data: Buffer.from(png).toString("base64") });
        expect(peer.body.output.url).toBeUndefined();
        const operator = await result(s, runId, OP);
        expect(operator.body.output.url).toBe(`/api/blobs/${operator.body.output.sha256}`);
        expect(operator.body.output.data).toBeUndefined();
        // The peer's wait=true answer inlines it too.
        const waited = (await (await run(s, "Render", { n: 2 }, HR, { wait: true })).json()) as any;
        expect(waited.output.data).toBe(Buffer.from(png).toString("base64"));
      },
      {
        discovery: { ...DISCOVERY, expose: [{ pipeline: "Render", to: "*" }] },
        onRuntime: (rt) => rt.mockAll({ "Files.make": () => new MediaBytes(png, { name: "chart.png" }) }),
      },
      flow,
    );
  });

  test("paused, which isn't done, with what it waits for", async () => {
    await using(async (s) => {
      const { runId } = (await (await run(s, "Gated", { topic: "x" }, HR)).json()) as { runId: string };
      await s.settled(runId);
      const r = await result(s, runId, HR);
      expect(r.body).toEqual({ runId, status: "paused", done: false, paused: { waitingFor: "yield", message: "Publish this draft?" } });
      // The owner of the run's instance (the operator) does get the link.
      const operator = await result(s, runId, OP);
      expect(operator.body).toMatchObject({ status: "paused", paused: { approveUrl: (await s.approvalUrl(runId))! } });
    });
  });

  test("a finished run is still there after a restart, and an unknown run is a 404", async () => {
    const dir = mkdtempSync(join(tmp, "result-"));
    const a = await serve({}, FLOW, dir);
    const { runId } = (await (await run(a, "Count", { n: 7 }, HR)).json()) as { runId: string };
    await a.settled(runId);
    const boom = (await (await run(a, "Boom", { n: 1 }, HR)).json()) as { runId: string };
    await a.settled(boom.runId);
    await a.stop();
    const b = await serve({}, FLOW, dir);
    try {
      expect((await result(b, runId, HR)).body).toMatchObject({ status: "completed", done: true, output: "count 7" });
      expect((await result(b, boom.runId, HR)).body).toMatchObject({ status: "error", done: true, error: expect.stringContaining("the model fell over") });
      expect((await result(b, "00000000-0000-0000-0000-000000000000")).status).toBe(404);
      expect((await result(b, "00000000-0000-0000-0000-000000000000", HR)).status).toBe(404);
    } finally {
      await b.stop();
    }
  });

  test("a peer reads only its own runs", async () => {
    await using(async (s) => {
      const { runId } = (await (await run(s, "Count", { n: 1 }, HR)).json()) as { runId: string };
      await s.settled(runId);
      expect((await result(s, runId, HR)).status).toBe(200);
      expect((await result(s, runId, OPS)).status).toBe(404);
      expect((await result(s, runId, OP)).status).toBe(200);
      expect((await get(s, `/api/runs/${runId}/result`, {})).status).toBe(401);
    });
  });
});

describe("what a peer can't do", () => {
  const FORBIDDEN = { error: "Peers can't use this endpoint", code: "peer_forbidden" };

  test("only the small API: everything else is 403 peer_forbidden", async () => {
    await using(async (s) => {
      const { runId } = (await (await run(s, "Gated", { topic: "x" }, HR)).json()) as { runId: string };
      await s.settled(runId);
      const sha = "0".repeat(64);
      const refused: Array<[string, string, unknown?]> = [
        ["GET", `/api/runs/${runId}`],
        ["GET", "/api/runs"],
        ["GET", `/api/runs/${runId}/steps`],
        ["POST", `/api/runs/${runId}/signal`, { answer: "approve" }],
        ["POST", `/api/runs/${runId}/resume`, {}],
        ["POST", `/api/runs/${runId}/rewind`, { step: 1 }],
        ["POST", `/api/runs/${runId}/budget`, { add: 5 }],
        ["GET", `/api/blobs/${sha}`],
        ["GET", "/api/evolve"],
        ["POST", "/api/evolve/runs", {}],
        ["GET", "/api/health"],
        ["GET", "/api/usage"],
      ];
      for (const [method, path, body] of refused) {
        const res = method === "GET" ? await get(s, path, HR) : await post(s, path, body, HR);
        expect([method, path, res.status, await res.json()]).toEqual([method, path, 403, FORBIDDEN]);
      }
      // Operators are unaffected by the peer limits.
      expect((await get(s, "/api/health")).status).toBe(200);
      expect((await get(s, `/api/runs/${runId}`)).status).toBe(200);
      expect((await get(s, "/api/runs")).status).toBe(200);

      const me = (await (await get(s, "/api/me", HR)).json()) as Record<string, unknown>;
      expect(me).toMatchObject({ owner: "peer:hr", admin: false, peer: "hr" });
    });
  });

  test("a peer can never answer a run's approval", async () => {
    await using(async (s) => {
      const { runId } = (await (await run(s, "Gated", { topic: "x" }, HR)).json()) as { runId: string };
      await s.settled(runId);
      expect(s.calls).toEqual(["draft:x"]);

      // Its own run, paused for a person at this instance: every way of answering it is closed to the peer,
      // whichever peer it is.
      for (const who of [HR, OPS]) {
        for (const body of [{ answer: "approve" }, { event: "yield", payload: { approved: true } }, { answer: "reject" }]) {
          const res = await post(s, `/api/runs/${runId}/signal`, body, who);
          expect(res.status).toBe(403);
          expect(await res.json()).toEqual(FORBIDDEN);
        }
        expect((await post(s, `/api/runs/${runId}/resume`, {}, who)).status).toBe(403);
        expect((await get(s, `/api/runs/${runId}`, who)).status).toBe(403);
      }
      // Nor over MCP: the tools there start runs, and none answers one.
      expect((await mcp(s, "tools/call", { name: "Gated", arguments: { topic: "y" } }, HR)).result.structuredContent).toMatchObject({ status: "paused" });
      expect(s.calls).toEqual(["draft:x", "draft:y"]);

      expect((await get(s, `/api/runs/${runId}/result`, HR).then((r) => r.json())) as { status: string }).toMatchObject({ status: "paused" });
      expect(s.calls).not.toContain("publish");

      // This instance's own people still can.
      const approved = await post(s, `/api/runs/${runId}/signal`, { answer: "approve", wait: true }, OP);
      expect(await approved.json()).toMatchObject({ status: "completed", output: "Published: Draft about x" });
      expect(s.calls).toContain("publish");
    });
  });

  test("a peer can't stop another peer's run, but can stop its own", async () => {
    await using(async (s) => {
      const { runId } = (await (await run(s, "Slow", { n: 1 }, HR)).json()) as { runId: string };
      await Bun.sleep(30);
      // ops has no right to Slow's runs: another peer's run is not its to stop.
      expect((await post(s, `/api/runs/${runId}/stop`, {}, OPS)).status).toBe(403);
      expect(((await get(s, `/api/runs/${runId}/result`, HR).then((r) => r.json())) as { status: string }).status).toBe("running");

      const stopping = post(s, `/api/runs/${runId}/stop`, { reason: "no longer needed" }, HR);
      await Bun.sleep(30);
      s.release();
      const res = await stopping;
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ runId, status: "stopped" });
      const after = (await get(s, `/api/runs/${runId}/result`, HR).then((r) => r.json())) as { status: string; done: boolean };
      expect(after).toMatchObject({ status: "error", done: true });
    });
  });

  test("MCP: a peer calls what is exposed, owns the run, and gets Unknown tool for the rest", async () => {
    await using(async (s) => {
      const ok = await mcp(s, "tools/call", { name: "Count", arguments: { n: 5 } }, HR);
      expect(ok.result.content[0].text).toBe("count 5");
      expect(s.calls).toEqual(["count:5"]);
      const runs = (await (await get(s, "/api/runs")).json()) as Array<{ owner: string; pipeline: string }>;
      expect(runs.find((r) => r.pipeline === "Count")!.owner).toBe("peer:hr");

      const no = await mcp(s, "tools/call", { name: "Secret", arguments: { n: 1 } }, HR);
      expect(no.error.message).toBe("Unknown tool: Secret");
      expect((await mcp(s, "tools/call", { name: "Slow", arguments: { n: 1 } }, OPS)).error.message).toBe("Unknown tool: Slow");
      expect(s.calls).toEqual(["count:5"]);
      // The operator isn't limited by what is exposed.
      expect((await mcp(s, "tools/call", { name: "Secret", arguments: { n: 1 } }, OP)).result.content[0].text).toBe("classified");
      expect((await post(s, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: "Bearer wrong" })).status).toBe(401);
    });
  });
});

describe("who is a peer", () => {
  const sha = (t: string) => `sha256:${createHash("sha256").update(t).digest("hex")}`;

  test("tokens may be plain, an Env.NAME, or a sha256 hash; the wrong token is nobody", async () => {
    await using(
      async (s) => {
        for (const token of ["plain-token", "from-env", "hashed-token"]) {
          const me = await get(s, "/api/me", { Authorization: `Bearer ${token}` });
          expect(me.status).toBe(200);
        }
        expect(((await (await get(s, "/api/me", { Authorization: "Bearer from-env" })).json()) as { peer: string }).peer).toBe("b");
        expect(((await (await get(s, "/api/me", { Authorization: "Bearer hashed-token" })).json()) as { peer: string }).peer).toBe("c");
        // The hash itself is not a token.
        expect((await get(s, "/api/me", { Authorization: `Bearer ${sha("hashed-token")}` })).status).toBe(401);
        expect((await get(s, "/api/me", { Authorization: "Bearer plain-token-" })).status).toBe(401);
      },
      { peers: { a: { token: "plain-token" }, b: { token: "Env.PEER_B" }, c: { token: sha("hashed-token") } }, env: { PEER_B: "from-env" }, discovery: { instance: { name: "finance" }, expose: "all" } },
    );
  });

  test("users are still users, and a user isn't limited by what is exposed", async () => {
    await using(
      async (s) => {
        const me = (await (await get(s, "/api/me", { Authorization: "Bearer alice-token" })).json()) as { owner: string; peer?: string };
        expect(me).toMatchObject({ owner: "user:alice" });
        expect(me.peer).toBeUndefined();
        expect(names(await manifestOf(s, { Authorization: "Bearer alice-token" }))).toContain("Secret");
        expect((await run(s, "Secret", { n: 1 }, { Authorization: "Bearer alice-token" }, { wait: true })).status).toBe(200);
      },
      { users: { alice: { token: "alice-token" } } },
    );
  });

  test("a peer can use peers with only users configured (no operator token)", async () => {
    await using(
      async (s) => {
        expect((await get(s, "/api/me", HR)).status).toBe(200);
        expect(names(await manifestOf(s, HR))).toEqual(["Boom", "Count", "Gated", "Halting", "Slow"]);
      },
      { token: undefined, users: { alice: { token: "alice-token" } } },
    );
  });
});

describe("config problems refuse to start", () => {
  const refuses = async (extra: Partial<ServeOptions>, message: string | RegExp) => {
    const err = await serve(extra).then(
      (s) => (s.stop(), undefined),
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("Error");
    expect((err as Error).message).toMatch(message);
  };

  test("an unknown pipeline in expose", async () => {
    await refuses({ discovery: { ...DISCOVERY, expose: [{ pipeline: "Nonesuch" }] } }, /discovery\.expose names Nonesuch, which this instance doesn't serve/);
  });

  test("an unknown peer in `to`", async () => {
    await refuses({ discovery: { ...DISCOVERY, expose: [{ pipeline: "Count", to: ["treasury"] }] } }, /Count is exposed to "treasury", which isn't in "peers"/);
  });

  test("no instance name", async () => {
    await refuses({ discovery: { expose: "all" } }, /discovery\.instance\.name is missing/);
  });

  test("a bad maxDepth, and every problem at once", async () => {
    await refuses({ discovery: { expose: [{ pipeline: "Nonesuch" }], maxDepth: 99 } }, /Nonesuch[\s\S]*maxDepth[\s\S]*instance\.name is missing/);
  });

  test("two peers with one token", async () => {
    await refuses({ peers: { a: { token: "same" }, b: { token: "same" } }, discovery: undefined }, /peers\.b\.token is the same as another peer's token/);
    await refuses({ peers: { a: { token: "tok" }, b: { token: `sha256:${createHash("sha256").update("tok").digest("hex")}` } }, discovery: undefined }, /peers\.b\.token is the same as another peer's token/);
  });

  test("a peer with the operator's or a user's token", async () => {
    await refuses({ peers: { a: { token: "op-token" } }, discovery: undefined }, /peers\.a\.token is the same as the operator's or a user's token/);
    await refuses({ peers: { a: { token: "alice-token" } }, users: { alice: { token: "alice-token" } }, discovery: undefined }, /peers\.a\.token is the same as the operator's or a user's token/);
  });

  test("peers without a token or users", async () => {
    await refuses({ token: undefined, peers: { a: { token: "tok" } }, discovery: undefined }, /peers need a token or users/);
  });

  test("a token that names an unset variable, a missing one, a bad name, a bad hash", async () => {
    await refuses({ peers: { a: { token: "Env.NOT_SET" } }, discovery: undefined }, /peers\.a\.token "Env\.NOT_SET" is empty or not set/);
    await refuses({ peers: { a: {} as { token: string } }, discovery: undefined }, /peers\.a\.token is missing/);
    await refuses({ peers: { "a b": { token: "tok" } }, discovery: undefined }, /"a b" can't be a peer's name/);
    await refuses({ peers: { a: { token: "sha256:abc" } }, discovery: undefined }, /peers\.a\.token looks like a hash/);
  });

  test("a warning, not a refusal, when peers are configured but nothing is exposed", async () => {
    const warnings: string[] = [];
    await using(async () => {}, { logger: { log() {}, error() {}, warn: (m: string) => void warnings.push(String(m)) }, discovery: { instance: { name: "finance" } } });
    expect(warnings.some((w) => w.includes("exposes no pipeline"))).toBe(true);
    const none: string[] = [];
    await using(async () => {}, { logger: { log() {}, error() {}, warn: (m: string) => void none.push(String(m)) } });
    expect(none.some((w) => w.includes("exposes no pipeline"))).toBe(false);
  });
});
