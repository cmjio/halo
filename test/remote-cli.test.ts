import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { contractDigest, effectsDigest } from "../src/remote/digest";
import { buildManifest } from "../src/remote/manifest";
import type { Deprecation, ManifestPipeline, ManifestPlan, RemotePin, RemotesLock } from "../src/remote/types";

// Each test starts the real CLI a few times.
setDefaultTimeout(60_000);

const repo = resolve(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "halo-remote-cli-"));
afterAll(() => {
  stoppers.forEach((s) => s());
  rmSync(tmp, { recursive: true, force: true });
});
const stoppers: Array<() => void> = [];

const FINANCE_TOKEN = "finance-peer-token-123";
const LEGAL_TOKEN = "legal-peer-token-456";

// ── A fake instance whose pipelines a test can change ──

const entry = (name: string, params: Array<[string, string]>, p: Partial<ManifestPlan> = {}, o: { returns?: string; deprecated?: Deprecation; description?: string } = {}): ManifestPipeline => {
  const ps = params.map(([n, t]) => ({ name: n, type: t }));
  const planned: ManifestPlan = { effects: [], maxCost: 0, costBasis: "plan-worst-case", pauses: false, ...p };
  return {
    name,
    ...(o.description ? { description: o.description } : {}),
    params: ps,
    ...(o.returns ? { returns: o.returns } : {}),
    plan: planned,
    contract: contractDigest({ name, params: ps, returns: o.returns }),
    effectsDigest: effectsDigest(planned),
    ...(o.deprecated ? { deprecated: o.deprecated } : {}),
  };
};

const reconcile = (p: Partial<ManifestPlan> = {}, params: Array<[string, string]> = [["month", "String"], ["strict", "Boolean?"]]) =>
  entry("ReconcileLedger", params, { effects: [{ target: "Ledger.post", effect: "write", approval: true }], maxCost: 0.4, pauses: true, ...p }, { returns: "Report", description: "Reconcile the ledger for a month" });
const lookup = (o: { deprecated?: Deprecation } = {}) => entry("Lookup", [["id", "String"]], {}, o);

interface Fake {
  url: string;
  live: ManifestPipeline[];
  seen: string[];
}

function fakeInstance(name: string, token: string, live: ManifestPipeline[]): Fake {
  const fake: Fake = { url: "", live, seen: [] };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      fake.seen.push(`${req.method} ${url.pathname}`);
      if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response(JSON.stringify({ error: "no good token" }), { status: 401 });
      if (url.pathname !== "/.well-known/halo.json") return new Response("{}", { status: 404 });
      return new Response(JSON.stringify(buildManifest({ halo: "1.0.0", instance: { name, environment: "prod", owner: `${name}@corp.example` }, pipelines: fake.live })), { headers: { "Content-Type": "application/json" } });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}`;
  stoppers.push(() => server.stop(true));
  return fake;
}

// ── A project and the real CLI ──

let n = 0;
interface Project {
  dir: string;
  finance: Fake;
  legal: Fake;
  env: Record<string, string>;
}

const SOURCE = `tool Finance : Halo(remote: "finance")
tool Legal : Halo(url: Env.LEGAL_URL, apiKey: Env.LEGAL_PEER_TOKEN, pipelines: ["Lookup"])

pipeline Close(month: String) -> Result:
  month
    |> Finance.ReconcileLedger()
    |> Legal.Lookup(id: "clause-1")
`;

function project(over: { halo?: Record<string, unknown>; files?: Record<string, string> } = {}): Project {
  const dir = join(tmp, `p${++n}`);
  mkdirSync(join(dir, "flows"), { recursive: true });
  const finance = fakeInstance("finance", FINANCE_TOKEN, [reconcile(), lookup(), entry("Ping", [])]);
  const legal = fakeInstance("legal", LEGAL_TOKEN, [lookup(), entry("Other", [["x", "String"]], { effects: [{ target: "Docs.write", effect: "write" }], maxCost: 1 })]);
  writeFileSync(
    join(dir, "halo.json"),
    JSON.stringify({ environment: "Env.HALO_ENV", remotes: { finance: { prod: { url: finance.url, token: "Env.FINANCE_PEER_TOKEN" }, staging: { url: "http://127.0.0.1:1", token: "Env.FINANCE_PEER_TOKEN" } } }, ...over.halo }, null, 2),
  );
  writeFileSync(join(dir, "flows/close.halo"), SOURCE);
  for (const [path, text] of Object.entries(over.files ?? {})) writeFileSync(join(dir, path), text);
  return { dir, finance, legal, env: { HALO_ENV: "prod", FINANCE_PEER_TOKEN: FINANCE_TOKEN, LEGAL_URL: legal.url, LEGAL_PEER_TOKEN: LEGAL_TOKEN } };
}

async function cli(p: Project, args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", join(repo, "index.ts"), ...args], {
    cwd: p.dir,
    env: { ...Bun.env, NO_COLOR: "1", HALO_REGISTRY: "", HALO_TOKEN: "", HALO_HOME: join(tmp, "home"), HALO_ENV: "", ...p.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

const remote = (p: Project, ...args: string[]) => cli(p, ["remote", ...args]);
const lockOf = (p: Project) => JSON.parse(readFileSync(join(p.dir, "halo.lock"), "utf8")) as { lockfileVersion: number; packages: Record<string, unknown>; remotes?: RemotesLock };

const PACKAGE = { version: "1.0.0", source: "registry:default#kit@1.0.0", sha256: "abc", dependencies: {}, permissions: { network: [], env: [], spawn: [], code: false, hosted: [] }, direct: true };
const OTHER_PIN: RemotePin = { url: "https://other.example", instance: "other", digest: "sha256:o", pipelines: {}, lockedAt: "2026-01-01T00:00:00Z" };

describe("halo remote lock", () => {
  test("pins every pipeline of a name, only the pipelines: of an address, and prints what it found", async () => {
    const p = project();
    const r = await remote(p, "lock");
    expect(r.code).toBe(0);
    const lock = lockOf(p);
    expect(Object.keys(lock.remotes!).sort()).toEqual([p.legal.url, "finance"].sort());

    const finance = lock.remotes!.finance!;
    expect(finance).toMatchObject({ url: p.finance.url, instance: "finance", environment: "prod", halo: "1.0.0" });
    expect(Object.keys(finance.pipelines)).toEqual(["Lookup", "Ping", "ReconcileLedger"]);
    expect(finance.pipelines.ReconcileLedger).toMatchObject({ description: "Reconcile the ledger for a month", returns: "Report", plan: { maxCost: 0.4, pauses: true }, contract: p.finance.live[0]!.contract, effectsDigest: p.finance.live[0]!.effectsDigest });
    expect(finance.digest).toStartWith("sha256:");
    expect(new Date(finance.lockedAt).getTime()).toBeGreaterThan(0);
    // Legal is declared with pipelines: ["Lookup"]: Other isn't pinned.
    expect(Object.keys(lock.remotes![p.legal.url]!.pipelines)).toEqual(["Lookup"]);

    expect(r.out).toContain(`✓ finance (prod) at ${p.finance.url}: 3 pipelines pinned`);
    expect(r.out).toContain(`✓ legal (prod) at ${p.legal.url}: 1 pipeline pinned`);
    expect(r.out).toMatch(/ReconcileLedger {2}effects: write \(asks a person\) · worst case \$0\.40 · can pause for a person/);
    expect(r.out).toMatch(/Lookup {2}effects: no tool calls · worst case \$0\n/);
    // Tokens are never printed.
    expect(r.out + r.err).not.toContain(FINANCE_TOKEN);
    expect(r.out + r.err).not.toContain(LEGAL_TOKEN);
  });

  test("keeps the packages in halo.lock and the pins of remotes it doesn't lock now", async () => {
    const p = project();
    writeFileSync(join(p.dir, "halo.lock"), JSON.stringify({ lockfileVersion: 2, packages: { "@acme/kit": PACKAGE }, remotes: { other: OTHER_PIN, finance: { ...OTHER_PIN, instance: "stale" } } }));
    expect((await remote(p, "lock", "--only", "finance")).code).toBe(0);
    const lock = lockOf(p);
    expect(lock.packages).toEqual({ "@acme/kit": PACKAGE });
    expect(lock.remotes!.other).toEqual(OTHER_PIN);
    expect(lock.remotes!.finance!.instance).toBe("finance");
    // --only finance left the address-based remote alone.
    expect(lock.remotes![p.legal.url]).toBeUndefined();
    expect(p.legal.seen).toEqual([]);
  });

  test("--check changes nothing and exits 1 for a missing or stale pin", async () => {
    const p = project();
    const before = await remote(p, "lock", "--check");
    expect(before.code).toBe(1);
    expect(before.out).toContain("finance isn't pinned: run halo remote lock");
    expect(existsSync(join(p.dir, "halo.lock"))).toBe(false);

    expect((await remote(p, "lock")).code).toBe(0);
    const text = readFileSync(join(p.dir, "halo.lock"), "utf8");
    const ok = await remote(p, "lock", "--check");
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("finance is pinned and current");

    p.finance.live = [reconcile({ maxCost: 0.9 }), lookup(), entry("Ping", [])];
    const stale = await remote(p, "lock", "--check");
    expect(stale.code).toBe(1);
    expect(stale.out).toContain("the pin differs");
    expect(readFileSync(join(p.dir, "halo.lock"), "utf8")).toBe(text);
  });

  test("a missing token names the variable to set; the other remotes are still locked", async () => {
    const p = project();
    const r = await remote(p, "lock", "--env", "prod", "--only", "finance");
    expect(r.code).toBe(0);
    const bad = await cli(p, ["remote", "lock"], { FINANCE_PEER_TOKEN: "" });
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("finance needs a peer token: set FINANCE_PEER_TOKEN");
    expect(Object.keys(lockOf(p).remotes!)).toContain(p.legal.url);
    const wrong = await cli(p, ["remote", "lock"], { FINANCE_PEER_TOKEN: "not-the-token" });
    expect(wrong.code).toBe(1);
    expect(wrong.out).toContain("send a peer token");
    expect(wrong.out).toContain("(the token is FINANCE_PEER_TOKEN)");
    expect(wrong.out + wrong.err).not.toContain("not-the-token");
  });

  test("a logical name resolves in the --env it is given, and says what exists when it can't", async () => {
    const p = project();
    const none = await cli(p, ["remote", "lock", "--only", "finance"], { HALO_ENV: "" });
    expect(none.code).toBe(1);
    expect(none.out).toContain("finance has prod, staging; no environment is set: pass --env");
    const dev = await remote(p, "lock", "--env", "dev", "--only", "finance");
    expect(dev.out).toContain("dev isn't one of them");
    const unknown = await remote(p, "lock", "--only", "treasury");
    expect(unknown.code).toBe(2);
  });

  test("with nothing declared, there is nothing to pin", async () => {
    const p = project();
    writeFileSync(join(p.dir, "flows/close.halo"), `pipeline P(x: String) -> Result:\n  x\n`);
    const r = await remote(p, "lock");
    expect(r.code).toBe(0);
    expect(r.out).toContain("No Halo(...) tools found");
  });
});

describe("halo remote diff", () => {
  test("a current pin matches, and the exit code is 0 either way without --ci", async () => {
    const p = project();
    await remote(p, "lock");
    const same = await remote(p, "diff", "--ci");
    expect(same.code).toBe(0);
    expect(same.out).toContain("finance");
    expect(same.out).toContain("matches its pin");
    expect(same.out).toContain("manifest digest unchanged");
    // Legal pins only what its tool names, so its other pipeline isn't news.
    expect(same.out).toContain("pins only the pipelines its tools name");
  });

  test("classifies each change; --ci fails on breaking, widened, costlier, removed", async () => {
    const p = project();
    await remote(p, "lock");

    // Additive: a new optional parameter and a new pipeline.
    p.finance.live = [reconcile({}, [["month", "String"], ["strict", "Boolean?"], ["note", "String?"]]), lookup(), entry("Ping", []), entry("Fresh", [])];
    const additive = await remote(p, "diff", "--ci");
    expect(additive.code).toBe(0);
    expect(additive.out).toContain("ReconcileLedger: contract additive");
    expect(additive.out).toContain("Fresh: added (new pipeline)");
    expect(additive.out).toContain("refuses calls to a pipeline whose contract or effects changed until it is re-pinned");

    const cases: Array<[string, ManifestPipeline[], string]> = [
      ["breaking", [reconcile({}, [["month", "Number"], ["strict", "Boolean?"]]), lookup(), entry("Ping", [])], "ReconcileLedger: contract breaking"],
      ["widened", [reconcile({ effects: [{ target: "Ledger.post", effect: "external", approval: true }] }), lookup(), entry("Ping", [])], "ReconcileLedger: effects widened"],
      ["costlier", [reconcile({ maxCost: 1.2 }), lookup(), entry("Ping", [])], "ReconcileLedger: cost up ($0.40 → $1.20)"],
      ["unbounded", [reconcile({ maxCost: null }), lookup(), entry("Ping", [])], "cost up ($0.40 → unknown)"],
      ["removed", [lookup(), entry("Ping", [])], "ReconcileLedger: removed"],
    ];
    for (const [, live, line] of cases) {
      p.finance.live = live;
      const ci = await remote(p, "diff", "--ci");
      expect(ci.code).toBe(1);
      expect(ci.out).toContain(line);
    }
    // Without --ci the same drift is a report, not a failure.
    expect((await remote(p, "diff")).code).toBe(0);

    // Narrowed and cheaper: a warning only.
    p.finance.live = [reconcile({ maxCost: 0.1, effects: [{ target: "Ledger.post", effect: "write", approval: true }] }), lookup(), entry("Ping", [])];
    const cheaper = await remote(p, "diff", "--ci");
    expect(cheaper.code).toBe(0);
    expect(cheaper.out).toContain("cost down ($0.40 → $0.10)");
  });

  test("a deprecated pipeline is reported, and past its sunset --ci fails", async () => {
    const p = project();
    await remote(p, "lock");
    p.finance.live = [reconcile(), lookup({ deprecated: { since: "2026-06-01", sunset: "2099-01-01", use: "LookupV2" } }), entry("Ping", [])];
    const soon = await remote(p, "diff", "--ci");
    expect(soon.code).toBe(0);
    expect(soon.out).toContain("Lookup: deprecated since 2026-06-01, sunset 2099-01-01, use LookupV2");
    p.finance.live = [reconcile(), lookup({ deprecated: { sunset: "2020-01-01" } }), entry("Ping", [])];
    const past = await remote(p, "diff", "--ci");
    expect(past.code).toBe(1);
    expect(past.out).toContain("past its sunset");
  });

  test("--json is the same findings, for a script", async () => {
    const p = project();
    await remote(p, "lock");
    p.finance.live = [lookup(), entry("Ping", [])];
    const r = await remote(p, "diff", "--json", "--ci");
    expect(r.code).toBe(1);
    const doc = JSON.parse(r.out) as { ok: boolean; remotes: Array<{ remote: string; changes: Array<{ name: string; change: string; breaking: boolean }>; pinnedDigest: string; liveDigest: string }> };
    expect(doc.ok).toBe(false);
    const finance = doc.remotes.find((x) => x.remote === "finance")!;
    expect(finance.changes).toEqual([{ name: "ReconcileLedger", change: "removed", breaking: true }]);
    expect(finance.pinnedDigest).not.toBe(finance.liveDigest);
  });

  test("a remote that can't be asked is a failure, and says why", async () => {
    const p = project();
    await remote(p, "lock");
    const r = await cli(p, ["remote", "diff", "--only", "finance"], { FINANCE_PEER_TOKEN: "" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("finance needs a peer token: set FINANCE_PEER_TOKEN");
    expect((await remote(p, "diff", "--only", "nothing-pinned")).out).toContain("Nothing is pinned");
  });
});

describe("halo remote show", () => {
  test("prints a manifest: signatures, effects with approval, worst-case cost, pauses", async () => {
    const p = project();
    const r = await remote(p, "show", "finance");
    expect(r.code).toBe(0);
    expect(r.out).toContain("finance · prod · finance@corp.example");
    expect(r.out).toContain("ReconcileLedger(month: String, strict: Boolean?) -> Report");
    expect(r.out).toContain("Reconcile the ledger for a month");
    expect(r.out).toContain("effects: write (asks a person) · worst case $0.40 · can pause for a person");
    expect(r.out).toContain("Ledger.post: write (asks a person first)");
    expect(r.out).toContain("Lookup(id: String)");
    expect(r.out).not.toContain(FINANCE_TOKEN);
  });

  test("by address, with the token from a variable; --json is the manifest", async () => {
    const p = project();
    const noToken = await remote(p, "show", p.finance.url);
    expect(noToken.code).toBe(1);
    expect(noToken.out + noToken.err).toContain("needs a peer token");
    const r = await remote(p, "show", p.finance.url, "--token-env", "FINANCE_PEER_TOKEN", "--json");
    expect(r.code).toBe(0);
    expect((JSON.parse(r.out) as { instance: { name: string }; pipelines: unknown[] }).instance.name).toBe("finance");
    expect(((JSON.parse(r.out) as { pipelines: unknown[] }).pipelines).length).toBe(3);
  });
});

describe("the catalog", () => {
  const catalog = (finance: string) => ({
    catalog: 1,
    instances: [
      { name: "finance", owner: "finance-platform@corp.example", tier: "critical", description: "Ledgers and payments", environments: { prod: finance, staging: "https://finance.staging.example" } },
      { name: "hr", owner: "people-eng@corp.example", tier: "standard", environments: { prod: "https://hr.halo.corp.example" } },
    ],
  });
  const withCatalog = (over: Record<string, unknown> = {}) => {
    const p = project();
    writeFileSync(join(p.dir, "catalog.json"), JSON.stringify({ ...catalog(p.finance.url), ...over }));
    return p;
  };

  test("list shows owners, tiers and addresses, and with --env what a configured token may call", async () => {
    const p = withCatalog();
    const plain = await remote(p, "list", "--catalog", "catalog.json");
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("finance · finance-platform@corp.example · critical");
    expect(plain.out).toContain("Ledgers and payments");
    expect(plain.out).toContain(`prod     ${p.finance.url}`);
    expect(plain.out).toContain("staging  https://finance.staging.example");
    expect(plain.out).toContain("hr · people-eng@corp.example · standard");
    expect(p.finance.seen).toEqual([]);

    const env = await remote(p, "list", "--catalog", "catalog.json", "--env", "prod");
    expect(env.out).toContain("ReconcileLedger(month: String, strict: Boolean?) -> Report");
    expect(env.out).toContain("write (asks a person) · worst case $0.40 · can pause");
    // hr has no remotes entry, so its pipelines aren't asked for.
    expect(env.out).toContain("hr · people-eng");

    const json = JSON.parse((await remote(p, "list", "--catalog", "catalog.json", "--env", "prod", "--json")).out) as { instances: Array<{ name: string; pipelines?: Array<{ name: string }> }> };
    expect(json.instances.map((i) => i.name)).toEqual(["finance", "hr"]);
    expect(json.instances[0]!.pipelines!.map((x) => x.name)).toEqual(["Lookup", "Ping", "ReconcileLedger"]);
    expect(json.instances[1]!.pipelines).toBeUndefined();
  });

  test("halo.json's catalog is the default, and it can be an https address", async () => {
    const p = withCatalog();
    const h = JSON.parse(readFileSync(join(p.dir, "halo.json"), "utf8"));
    writeFileSync(join(p.dir, "halo.json"), JSON.stringify({ ...h, catalog: "catalog.json" }));
    expect((await remote(p, "list")).out).toContain("hr · people-eng@corp.example");
    const served = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(JSON.stringify(catalog(p.finance.url))) });
    stoppers.push(() => served.stop(true));
    expect((await remote(p, "list", "--catalog", `http://127.0.0.1:${served.port}/catalog.json`)).out).toContain("finance · finance-platform");
    const bounce = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 302, headers: { Location: "http://elsewhere.example/c.json" } }) });
    stoppers.push(() => bounce.stop(true));
    const redirected = await remote(p, "list", "--catalog", `http://127.0.0.1:${bounce.port}/catalog.json`);
    expect(redirected.code).toBe(1);
    expect(redirected.err).toContain("answered a redirect");
  });

  test("add writes the remotes entry for every environment, keeps the rest of halo.json, and says what to do next", async () => {
    const p = withCatalog();
    const r = await remote(p, "add", "hr", "--catalog", "catalog.json");
    expect(r.code).toBe(0);
    const config = JSON.parse(readFileSync(join(p.dir, "halo.json"), "utf8"));
    expect(config.environment).toBe("Env.HALO_ENV");
    expect(config.remotes.hr).toEqual({ prod: { url: "https://hr.halo.corp.example", token: "Env.HR_PEER_TOKEN" } });
    expect(config.remotes.finance.prod.url).toBe(p.finance.url);
    expect(r.out).toContain(`tool Hr : Halo(remote: "hr")`);
    expect(r.out).toContain("HR_PEER_TOKEN");
    expect(r.out).toContain("people-eng@corp.example");
    expect(r.out).toContain("halo remote lock");
  });

  test("add follows the catalog's addresses but keeps a token already chosen", async () => {
    const p = withCatalog();
    const h = JSON.parse(readFileSync(join(p.dir, "halo.json"), "utf8"));
    h.remotes.finance.prod.token = "Env.MY_FINANCE_TOKEN";
    h.remotes.finance.prod.url = "https://old.finance.example";
    writeFileSync(join(p.dir, "halo.json"), JSON.stringify(h));
    expect((await remote(p, "add", "finance", "--catalog", "catalog.json")).code).toBe(0);
    const { remotes } = JSON.parse(readFileSync(join(p.dir, "halo.json"), "utf8"));
    expect(remotes.finance.prod).toEqual({ url: p.finance.url, token: "Env.MY_FINANCE_TOKEN" });
    expect(remotes.finance.staging).toEqual({ url: "https://finance.staging.example", token: "Env.FINANCE_PEER_TOKEN" });
    const missing = await remote(p, "add", "treasury", "--catalog", "catalog.json");
    expect(missing.code).toBe(1);
    expect(missing.err).toContain(`no instance "treasury" (it has finance, hr)`);
  });

  test("a catalog that isn't right says which entry is wrong", async () => {
    const bad = async (doc: unknown, say: string) => {
      const p = project();
      writeFileSync(join(p.dir, "catalog.json"), typeof doc === "string" ? doc : JSON.stringify(doc));
      const r = await remote(p, "list", "--catalog", "catalog.json");
      expect(r.code).toBe(1);
      expect(r.err).toContain(say);
    };
    const inst = (over: Record<string, unknown>) => ({ catalog: 1, instances: [{ name: "finance", owner: "o@x", tier: "t", environments: { prod: "https://finance.example" }, ...over }] });
    await bad("not json", "catalog.json isn't JSON");
    await bad([], "a catalog is a JSON object");
    await bad({ instances: [] }, `"catalog" must be 1`);
    await bad({ catalog: 2, instances: [] }, `"catalog" must be 1`);
    await bad({ catalog: 1 }, `"instances" must be a list`);
    await bad(inst({ name: "bad name!" }), `instances[0] (bad name!): "name" must be a short name`);
    await bad(inst({ owner: undefined }), `"owner" must say who to ask`);
    await bad(inst({ tier: 3 }), `"tier" must be a word`);
    await bad(inst({ environments: {} }), `"environments" must map each environment`);
    await bad(inst({ environments: { prod: "http://finance.corp.example" } }), "environments.prod: http://finance.corp.example is plain http");
    await bad(inst({ environments: { prod: "ftp://finance.example" } }), "must start with https://");
    await bad({ catalog: 1, instances: [inst({}).instances[0], inst({}).instances[0]] }, `"finance" is listed twice`);
    const none = project();
    const missing = await remote(none, "list", "--catalog", "nope.json");
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("can't read the catalog file nope.json");
  });

  test("with no catalog configured, and for a wrong command line, the exit code is 2", async () => {
    const p = project();
    const none = await remote(p, "list");
    expect(none.code).toBe(2);
    expect(none.err).toContain(`set "catalog" in halo.json`);
    expect((await remote(p, "add")).code).toBe(2);
    expect((await remote(p, "show")).code).toBe(2);
    expect((await remote(p, "frobnicate")).code).toBe(2);
    expect((await remote(p)).code).toBe(2);
    expect((await remote(p, "lock", "--only")).code).toBe(2);
    expect((await remote(p, "--help")).out).toContain("halo remote lock");
  });
});

describe("the pins feed validate and plan", () => {
  test("an unpinned Halo tool is a warning that --strict turns into a failure; pinned, it is clean", async () => {
    const p = project();
    const warn = await cli(p, ["validate", "flows/close.halo"]);
    expect(warn.code).toBe(0);
    expect(warn.out).toContain("finance isn't pinned: run `halo remote lock`");
    expect((await cli(p, ["validate", "flows/close.halo", "--strict"])).code).toBe(1);
    await remote(p, "lock");
    const clean = await cli(p, ["validate", "flows/close.halo", "--strict"]);
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("0 warning(s)");
  });

  test("a remote name halo.json doesn't have, and a bad call against the pin, are errors", async () => {
    const p = project({ files: { "flows/bad.halo": `tool Hr : Halo(remote: "hr")\ntool Finance : Halo(remote: "finance")\n\npipeline Bad(month: String) -> Result:\n  month\n    |> Finance.Nope(month: month)\n    |> Finance.Lookup(wrong: 1)\n` } });
    await remote(p, "lock");
    const r = await cli(p, ["validate", "flows/bad.halo"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`remote "hr" isn't in halo.json remotes`);
    expect(r.out).toContain("Finance.Nope isn't a pipeline Finance can call");
    expect(r.out).toContain(`Finance.Lookup has no parameter "wrong"`);
  });

  test("halo plan reads the pins offline: the effect, the worst case, and a person on the other instance", async () => {
    const p = project();
    await remote(p, "lock");
    p.finance.seen.length = 0;
    const r = await cli(p, ["plan", "flows/close.halo"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Finance.ReconcileLedger: write");
    expect(r.out).toContain("needs approval (a person on the other instance)");
    expect(r.out).toContain("Legal.Lookup: read");
    expect(r.out).toMatch(/Worst-case model cost: \$0\.4000/);
    expect(p.finance.seen).toEqual([]);
  });
});
