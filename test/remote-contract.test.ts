import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonical,
  chainProblem,
  contractChange,
  contractDigest,
  costChange,
  diffPipelines,
  effectsChange,
  effectsDigest,
  formatChain,
  hop,
  instanceDigest,
  normalizeEffects,
  parseChain,
} from "../src/remote/digest";
import { discoveryProblems, exposeRules, mayCall, peerName } from "../src/remote/expose";
import { buildManifest, manifestProblem, pipelineEntry, planOf, publicManifest } from "../src/remote/manifest";
import { MAX_CALL_DEPTH, remoteKey, type ManifestEffect, type ManifestPlan, type PinnedPipeline } from "../src/remote/types";
import { parse } from "../src/parser/index";
import { HaloRuntime } from "../src/runtime/runtime";
import { readAnyLock, readLockV2, readRemotes, writeLockV2, writeRemotes } from "../src/registry/lockfile";

const tmp = mkdtempSync(join(tmpdir(), "halo-remote-contract-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const plan = (effects: ManifestEffect[], pauses = false, maxCost: number | null = 0.1): ManifestPlan => ({ effects, maxCost, costBasis: "plan-worst-case", pauses });
const base = { name: "Close", params: [{ name: "month", type: "String" }], returns: "Report", schemas: { Report: { total: "Number" } } };

describe("digests", () => {
  test("canonical text ignores key order and undefined fields", () => {
    expect(canonical({ b: 1, a: { d: [2, { z: 1, y: undefined }], c: null } })).toBe(canonical({ a: { c: null, d: [2, { z: 1 }] }, b: 1 }));
    expect(canonical({ a: 1 })).not.toBe(canonical({ a: "1" }));
  });

  test("the contract digest moves with the signature, and with nothing else", () => {
    const d = contractDigest(base);
    expect(d).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(contractDigest({ ...base, schemas: { Report: { total: "Number" } } })).toBe(d);
    expect(contractDigest({ ...base, name: "Close2" })).not.toBe(d);
    expect(contractDigest({ ...base, params: [...base.params, { name: "dry", type: "Boolean?" }] })).not.toBe(d);
    expect(contractDigest({ ...base, returns: "Other" })).not.toBe(d);
    expect(contractDigest({ ...base, schemas: { Report: { total: "String" } } })).not.toBe(d);
  });

  test("the effects digest is a set: order doesn't matter, an approval or a pause does", () => {
    const a: ManifestEffect = { target: "Ledger.post", effect: "write" };
    const b: ManifestEffect = { target: "Mail.send", effect: "external" };
    expect(effectsDigest({ effects: [a, b], pauses: false })).toBe(effectsDigest({ effects: [b, a, a], pauses: false }));
    expect(effectsDigest({ effects: [a, b], pauses: false })).not.toBe(effectsDigest({ effects: [a, b], pauses: true }));
    expect(effectsDigest({ effects: [a, b], pauses: false })).not.toBe(effectsDigest({ effects: [{ ...a, approval: true }, b], pauses: false }));
    expect(effectsDigest({ effects: [a], pauses: false })).not.toBe(effectsDigest({ effects: [{ ...a, effect: "external" }], pauses: false }));
  });

  test("a call counts as asked-about only when every way it is reached is", () => {
    const merged = normalizeEffects([
      { target: "Ledger.post", effect: "write", approval: true },
      { target: "Ledger.post", effect: "write" },
    ]);
    expect(merged).toEqual([{ target: "Ledger.post", effect: "write" }]);
  });

  test("the instance digest covers every pipeline's two digests, in any order", () => {
    const x = { name: "A", contract: "c1", effectsDigest: "e1" };
    const y = { name: "B", contract: "c2", effectsDigest: "e2" };
    expect(instanceDigest([x, y])).toBe(instanceDigest([y, x]));
    expect(instanceDigest([x, y])).not.toBe(instanceDigest([x, { ...y, effectsDigest: "e3" }]));
    expect(instanceDigest([x])).not.toBe(instanceDigest([x, y]));
  });
});

describe("what changed", () => {
  test("an added optional parameter or field is additive; anything else is breaking", () => {
    expect(contractChange(base, base)).toBe("same");
    expect(contractChange(base, { ...base, params: [...base.params, { name: "dry", type: "Boolean?" }] })).toBe("additive");
    expect(contractChange(base, { ...base, params: [...base.params, { name: "dry", type: "Boolean" }] })).toBe("breaking");
    expect(contractChange(base, { ...base, params: [{ name: "month", type: "Number" }] })).toBe("breaking");
    expect(contractChange(base, { ...base, params: [] })).toBe("breaking");
    expect(contractChange(base, { ...base, returns: "Other" })).toBe("breaking");
    expect(contractChange(base, { ...base, schemas: { Report: { total: "Number", note: "String?" } } })).toBe("additive");
    expect(contractChange(base, { ...base, schemas: { Report: { total: "Number", note: "String" } } })).toBe("breaking");
    expect(contractChange(base, { ...base, schemas: { Report: { total: "String" } } })).toBe("breaking");
    expect(contractChange(base, { ...base, schemas: {} })).toBe("breaking");
  });

  test("a reordered parameter list breaks callers that pass arguments by position", () => {
    const two = { ...base, params: [{ name: "a", type: "String" }, { name: "b", type: "String" }] };
    expect(contractChange(two, { ...two, params: [two.params[1]!, two.params[0]!] })).toBe("breaking");
  });

  test("effects widen when a target is new, reaches further, loses its approval, or the run can now pause", () => {
    const post: ManifestEffect = { target: "Ledger.post", effect: "write", approval: true };
    const before = plan([post]);
    expect(effectsChange(before, plan([post]))).toBe("same");
    expect(effectsChange(before, plan([post, { target: "Mail.send", effect: "external" }]))).toBe("widened");
    expect(effectsChange(before, plan([{ ...post, effect: "external" }]))).toBe("widened");
    expect(effectsChange(before, plan([{ ...post, approval: undefined }]))).toBe("widened");
    expect(effectsChange(plan([post], false), plan([post], true))).toBe("widened");
    expect(effectsChange(plan([post], true), plan([post], false))).toBe("narrowed");
    expect(effectsChange(before, plan([]))).toBe("narrowed");
    expect(effectsChange(before, plan([{ ...post, effect: "read" }]))).toBe("narrowed");
    expect(effectsChange(before, plan([{ ...post, effect: "unknown" }]))).toBe("widened");
    // Narrower in one place and wider in another counts as wider.
    expect(effectsChange(plan([post, { target: "A.b", effect: "external" }]), plan([{ target: "A.b", effect: "read" }, { target: "C.d", effect: "write" }]))).toBe("widened");
  });

  test("a cost has to move by more than a tenth to count", () => {
    expect(costChange(0.05, 0.052)).toBe("same");
    expect(costChange(0.4, 0.43)).toBe("same");
    expect(costChange(0.4, 0.5)).toBe("up");
    expect(costChange(0.4, 0.2)).toBe("down");
    expect(costChange(0, 0.0005)).toBe("same");
    expect(costChange(0, 0.5)).toBe("up");
    expect(costChange(null, null)).toBe("same");
    expect(costChange(0.4, null)).toBe("unknown");
    expect(costChange(null, 0.4)).toBe("unknown");
  });

  test("diffPipelines names what was added, removed, changed and left alone", () => {
    const pin = (name: string, p: Partial<PinnedPipeline> = {}): PinnedPipeline => {
      const parts = { name, params: [{ name: "x", type: "String" }], returns: "R" };
      const pl = plan([{ target: "T.m", effect: "read" }]);
      return { params: parts.params, returns: parts.returns, plan: pl, contract: contractDigest(parts), effectsDigest: effectsDigest(pl), ...p };
    };
    const live = (name: string, o: { params?: { name: string; type: string }[]; plan?: ManifestPlan } = {}) => {
      const params = o.params ?? [{ name: "x", type: "String" }];
      const pl = o.plan ?? plan([{ target: "T.m", effect: "read" }]);
      return { name, params, returns: "R", plan: pl, contract: contractDigest({ name, params, returns: "R" }), effectsDigest: effectsDigest(pl) };
    };
    const diff = diffPipelines(
      { Same: pin("Same"), Gone: pin("Gone"), Wider: pin("Wider"), Breaks: pin("Breaks") },
      [live("Same"), live("Wider", { plan: plan([{ target: "T.m", effect: "write" }]) }), live("Breaks", { params: [{ name: "x", type: "Number" }] }), live("Fresh")],
    );
    expect(diff.map((d) => [d.name, d.kind])).toEqual([["Breaks", "changed"], ["Fresh", "added"], ["Gone", "removed"], ["Same", "same"], ["Wider", "changed"]]);
    expect(diff.find((d) => d.name === "Breaks")).toMatchObject({ contract: "breaking", effects: "same" });
    expect(diff.find((d) => d.name === "Wider")).toMatchObject({ contract: "same", effects: "widened" });
  });
});

describe("call chains", () => {
  test("a chain round-trips, and junk in the header is dropped", () => {
    expect(parseChain(formatChain(["hr/Close", "finance/Count"]))).toEqual(["hr/Close", "finance/Count"]);
    expect(parseChain("hr/Close, <script>, finance/Count,, nothing")).toEqual(["hr/Close", "finance/Count"]);
    expect(parseChain(null)).toEqual([]);
    expect(parseChain(Array.from({ length: 100 }, (_, i) => `i${i}/P`).join(","))).toHaveLength(32);
    expect(hop("finance", "Count")).toBe("finance/Count");
  });

  test("a pipeline already in the chain is a loop, and a chain has a depth limit", () => {
    expect(chainProblem([], "finance/Count")).toBeUndefined();
    expect(chainProblem(["hr/Close"], "finance/Count")).toBeUndefined();
    expect(chainProblem(["hr/Close", "finance/Ping"], "finance/Ping")).toMatchObject({ code: "loop" });
    const long = Array.from({ length: MAX_CALL_DEPTH }, (_, i) => `i${i}/P`);
    expect(chainProblem(long, "x/Y")).toMatchObject({ code: "too_deep" });
    expect(chainProblem(long.slice(1), "x/Y")).toBeUndefined();
    expect(chainProblem(long, "x/Y", 10)).toBeUndefined();
  });
});

describe("exposure", () => {
  const rules = exposeRules([{ pipeline: "A", to: ["hr", "peer:legal"] }, { pipeline: "B", to: "*" }, "C"]);

  test("peers are named with or without the owner prefix, and * means every peer", () => {
    expect(peerName("peer:hr")).toBe("hr");
    expect(mayCall(rules, "A", "hr")).toBe(true);
    expect(mayCall(rules, "A", "peer:legal")).toBe(true);
    expect(mayCall(rules, "A", "ops")).toBe(false);
    expect(mayCall(rules, "B", "ops")).toBe(true);
    expect(mayCall(rules, "C", "anyone")).toBe(true);
    expect(mayCall(rules, "Missing", "hr")).toBe(false);
    expect(mayCall("all", "Anything", "hr")).toBe(true);
    expect(mayCall(exposeRules(undefined), "A", "hr")).toBe(false);
  });

  test("a discovery block is checked against the pipelines and peers there are", () => {
    const ok = { instance: { name: "finance" }, expose: [{ pipeline: "A", to: ["hr"] }] };
    expect(discoveryProblems(ok, ["A"], ["hr"])).toEqual([]);
    expect(discoveryProblems(undefined, [], [])).toEqual([]);
    expect(discoveryProblems({ ...ok, expose: [{ pipeline: "Nope" }] }, ["A"], ["hr"])[0]).toContain("Nope");
    expect(discoveryProblems({ ...ok, expose: [{ pipeline: "A", to: ["ghost"] }] }, ["A"], ["hr"])[0]).toContain('"ghost"');
    expect(discoveryProblems({ ...ok, expose: ["A", "A"] }, ["A"], [])[0]).toContain("twice");
    expect(discoveryProblems({ expose: "all" }, ["A"], [])[0]).toContain("instance.name");
    expect(discoveryProblems({ ...ok, maxDepth: 0 }, ["A"], ["hr"])[0]).toContain("maxDepth");
    expect(discoveryProblems({ ...ok, instance: { name: "has space" } }, ["A"], ["hr"])[0]).toContain("instance.name");
  });
});

describe("the manifest", () => {
  const SRC = `agent Writer [openai/gpt-4o]
tool Ledger : POST("https://ledger.example/api")

// Posts the month's entries.
pipeline Close(month: String) -> Report:
  month
    |> Writer.summarise()
    |> Ledger.post()

schema Report { total: Number, note: String? }
`;
  const ast = parse(SRC);
  const decl = ast.pipelines[0]!;
  const rt = new HaloRuntime({ logger: { log() {}, warn() {} } });
  const options = { providerInfo: (p: string) => rt.toolProviderInfo(p), prices: { "openai/gpt-4o": { input: 2.5, output: 10 } } };

  test("a pipeline's entry says what it takes, gives, can do and may cost", () => {
    const e = pipelineEntry({ decl, ast, source: SRC }, options);
    expect(e).toMatchObject({ name: "Close", description: "Posts the month's entries.", params: [{ name: "month", type: "String" }], returns: "Report" });
    expect(e.schemas).toEqual({ Report: { total: "Number", note: "String?" } });
    expect(e.plan.costBasis).toBe("plan-worst-case");
    expect(e.plan.maxCost).toBeGreaterThan(0);
    expect(e.plan.effects.map((x) => x.target)).toContain("Ledger.post");
    expect(e.contract).toBe(contractDigest({ name: "Close", params: e.params, returns: e.returns, schemas: e.schemas }));
    expect(e.effectsDigest).toBe(effectsDigest(e.plan));
  });

  test("the digests ignore a prompt or a model, and an expose rule's description wins over the comment", () => {
    const edited = SRC.replace("agent Writer [openai/gpt-4o]", 'agent Writer [openai/gpt-4o, temp: 0.9]\n  system "Be brief."');
    const ast2 = parse(edited);
    const a = pipelineEntry({ decl, ast, source: SRC }, options);
    const b = pipelineEntry({ decl: ast2.pipelines[0]!, ast: ast2, source: edited }, options, { description: "Closes the books" });
    expect(b.contract).toBe(a.contract);
    expect(b.effectsDigest).toBe(a.effectsDigest);
    expect(b.description).toBe("Closes the books");
  });

  test("a pipeline that can't be planned says its effects are unknown rather than none", () => {
    const p = planOf(ast, "Nope", options);
    expect(p.effects).toEqual([{ target: "*", effect: "unknown" }]);
    expect(p.maxCost).toBeNull();
    expect(p.pauses).toBe(true);
    expect(p.costNote).toContain("couldn't be planned");
  });

  test("the public view says who this is and nothing about its pipelines", () => {
    const full = buildManifest({ halo: "1.2.3", instance: { name: "finance", environment: "prod" }, pipelines: [pipelineEntry({ decl, ast, source: SRC }, options)], mcp: true });
    expect(full.digest).toBe(instanceDigest(full.pipelines));
    expect(full.endpoints.mcp).toBe("/mcp");
    const pub = publicManifest(full);
    expect(Object.keys(pub).sort()).toEqual(["auth", "endpoints", "halo", "instance", "manifest"]);
    expect(JSON.stringify(pub)).not.toContain("Ledger");
    expect(JSON.stringify(pub)).not.toContain("sha256");
  });

  test("manifestProblem names what is wrong with a document", () => {
    const full = buildManifest({ halo: "1", instance: { name: "finance" }, pipelines: [pipelineEntry({ decl, ast, source: SRC }, options)] });
    expect(manifestProblem(full)).toBeUndefined();
    expect(manifestProblem(null)).toContain("isn't a JSON object");
    expect(manifestProblem({ ...full, manifest: 2 })).toContain("version 2");
    expect(manifestProblem({ ...full, instance: {} })).toContain("no instance name");
    expect(manifestProblem(publicManifest(full))).toContain("no pipelines");
    expect(manifestProblem({ ...full, pipelines: [{ name: "X" }] })).toContain("pipeline X");
  });
});

describe("remote keys and the lock", () => {
  test("a remote is keyed by its name, else its address without a trailing slash", () => {
    expect(remoteKey({ remote: "finance" })).toBe("finance");
    expect(remoteKey({ url: "https://Finance.Corp.example/" })).toBe("https://finance.corp.example");
    expect(remoteKey({ url: "https://finance.corp.example///" })).toBe("https://finance.corp.example");
  });

  const pin = (name: string) => ({ url: `https://${name}.example`, digest: "sha256:x", pipelines: {}, lockedAt: "2026-12-04T00:00:00Z" });

  test("pins are kept when packages are written, and packages when pins are", () => {
    const root = mkdtempSync(join(tmp, "lock-"));
    expect(readRemotes(root)).toEqual({});
    writeRemotes(root, { b: pin("b"), a: pin("a") });
    const lock = readLockV2(root);
    expect(lock.packages).toEqual({});
    expect(Object.keys(JSON.parse(readFileSync(join(root, "halo.lock"), "utf8")).remotes)).toEqual(["a", "b"]);

    const withPackage = { ...lock, packages: { "@acme/kit": { version: "1.0.0", source: "registry:@acme/kit", sha256: "abc", dependencies: {}, permissions: { network: [], env: [], spawn: [], code: false } as never, direct: true } } };
    writeLockV2(root, withPackage);
    expect(Object.keys(readRemotes(root))).toEqual(["a", "b"]);
    writeRemotes(root, { a: pin("a") });
    expect(Object.keys(readLockV2(root).packages)).toEqual(["@acme/kit"]);
    expect(Object.keys(readRemotes(root))).toEqual(["a"]);
  });

  test("a lock with no pins is written without a remotes key, and a v1 lock reads as having none", () => {
    const root = mkdtempSync(join(tmp, "lock-"));
    writeLockV2(root, { lockfileVersion: 2, packages: {}, remotes: {} });
    expect(JSON.parse(readFileSync(join(root, "halo.lock"), "utf8"))).toEqual({ lockfileVersion: 2, packages: {} });
    const old = mkdtempSync(join(tmp, "lock-"));
    writeFileSync(join(old, "halo.lock"), JSON.stringify({ tools: {} }));
    expect(readAnyLock(old).version).toBe(1);
    expect(readRemotes(old)).toEqual({});
  });
});
