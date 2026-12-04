import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cardDigest, type A2aPins } from "../src/a2a/types";
import { installProject } from "../src/registry/install";
import { readA2aPins, readAnyLock, readLockV2, readRemotes, writeA2aPins, writeLockV2, writeRemotes } from "../src/registry/lockfile";
import type { LockfileV2 } from "../src/registry/contract";
import type { RemotePin } from "../src/remote/types";
import { fakeAgent, stopAgents, TOKEN, type FakeAgent } from "./a2a-fake-agent";

// Each test starts the real CLI a few times.
setDefaultTimeout(60_000);

const repo = resolve(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "halo-a2a-cli-"));
afterAll(() => {
  stopAgents();
  rmSync(tmp, { recursive: true, force: true });
});

// ── A project and the real CLI ──

let n = 0;
interface Project {
  dir: string;
  hr: FakeAgent;
  it: FakeAgent;
  env: Record<string, string>;
}

const SOURCE = `tool Benefits : A2A(url: Env.HR_URL, skill: "benefits-faq", effects: "read", maxCost: 0.25, apiKey: Env.HR_TOKEN, poll_ms: 5)
tool Leave : A2A(Env.HR_URL, effects: "read", maxCost: 0.1, apiKey: Env.HR_TOKEN, poll_ms: 5)
tool Tickets : A2A(url: Env.IT_URL, effects: "write", maxCost: 1, poll_ms: 5)

pipeline Ask(question: String) -> Result:
  question |> Benefits.ask() as answer
`;

function project(files: Record<string, string> = {}): Project {
  const dir = join(tmp, `p${++n}`);
  mkdirSync(join(dir, "flows"), { recursive: true });
  const hr = fakeAgent();
  const it = fakeAgent({ token: "", card: { name: "IT Helpdesk", version: "0.4.0", securitySchemes: undefined, skills: [{ id: "reset-password", name: "Reset password", description: "Resets it.", tags: ["it"] }] } });
  writeFileSync(join(dir, "flows/ask.halo"), SOURCE);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return { dir, hr, it, env: { HR_URL: hr.url, HR_TOKEN: TOKEN, IT_URL: it.url } };
}

async function cli(p: Project, args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", join(repo, "index.ts"), ...args], {
    cwd: p.dir,
    env: { ...Bun.env, NO_COLOR: "1", HALO_REGISTRY: "", HALO_TOKEN: "", HALO_HOME: join(tmp, "home"), ...p.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

const a2a = (p: Project, ...args: string[]) => cli(p, ["a2a", ...args]);
const lockOf = (p: Project) => JSON.parse(readFileSync(join(p.dir, "halo.lock"), "utf8")) as { lockfileVersion: number; packages: Record<string, unknown>; remotes?: Record<string, RemotePin>; a2a?: A2aPins };
const key = (agent: FakeAgent) => agent.url.toLowerCase();

const PACKAGE = { version: "1.0.0", source: "registry:default#kit@1.0.0", sha256: "abc", dependencies: {}, permissions: { network: [], env: [], spawn: [], code: false, hosted: [] }, direct: true };
const OTHER_REMOTE: RemotePin = { url: "https://other.example", instance: "other", digest: "sha256:o", pipelines: {}, lockedAt: "2026-01-01T00:00:00Z" };
const OTHER_AGENT = { url: "https://other-agent.example", interfaceUrl: "https://other-agent.example/a2a", name: "Other", digest: "sha256:x", skills: [], protocolVersion: "1.0", lockedAt: "2026-01-01T00:00:00Z" };

describe("halo a2a lock", () => {
  test("pins each agent's card once, however many tools declare it, and prints what it found", async () => {
    const p = project();
    const r = await a2a(p, "lock");
    expect(r.code).toBe(0);
    const lock = lockOf(p);
    expect(Object.keys(lock.a2a!).sort()).toEqual([key(p.hr), key(p.it)].sort());

    expect(lock.a2a![key(p.hr)]).toMatchObject({
      url: p.hr.url,
      interfaceUrl: `${p.hr.url}/a2a`,
      name: "HR Benefits Agent",
      version: "1.2.0",
      digest: await cardDigest(p.hr.card),
      skills: [{ id: "benefits-faq", name: "Benefits FAQ" }, { id: "leave-balance", name: "Leave balance" }],
      protocolVersion: "1.0",
      schemes: ["bearer"],
      capabilities: { streaming: false, pushNotifications: false },
    });
    expect(new Date(lock.a2a![key(p.hr)]!.lockedAt).getTime()).toBeGreaterThan(0);
    expect(lock.a2a![key(p.it)]).toMatchObject({ name: "IT Helpdesk", version: "0.4.0", skills: [{ id: "reset-password", name: "Reset password" }], schemes: [] });
    expect(p.hr.cardRequests()).toHaveLength(1);

    expect(r.out).toContain(`✓ HR Benefits Agent v1.2.0 at ${p.hr.url} (A2A 1.0): 2 skills pinned`);
    expect(r.out).toContain("    benefits-faq  Benefits FAQ");
    expect(r.out).toContain(`✓ IT Helpdesk v0.4.0 at ${p.it.url} (A2A 1.0): 1 skill pinned`);
    // The token is sent to the declared agent, and printed nowhere.
    expect(r.out + r.err).not.toContain(TOKEN);
    expect(p.hr.cardRequests()[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(p.it.cardRequests()[0]!.headers.has("authorization")).toBe(false);
  });

  test("keeps the packages, the pins of Halo remotes and the pins of agents it doesn't lock now", async () => {
    const p = project();
    writeFileSync(join(p.dir, "halo.lock"), JSON.stringify({ lockfileVersion: 2, packages: { "@acme/kit": PACKAGE }, remotes: { other: OTHER_REMOTE }, a2a: { "https://other-agent.example": OTHER_AGENT, [key(p.hr)]: { ...OTHER_AGENT, name: "stale" } } }));
    const r = await a2a(p, "lock", "--only", p.hr.url);
    expect(r.code).toBe(0);
    const lock = lockOf(p);
    expect(lock.packages).toEqual({ "@acme/kit": PACKAGE });
    expect(lock.remotes).toEqual({ other: OTHER_REMOTE });
    expect(lock.a2a!["https://other-agent.example"]).toEqual(OTHER_AGENT);
    expect(lock.a2a![key(p.hr)]!.name).toBe("HR Benefits Agent");
    expect(lock.a2a![key(p.it)]).toBeUndefined();
    expect(p.it.seen).toEqual([]);
  });

  test("--check changes nothing and exits 1 for a missing or stale pin", async () => {
    const p = project();
    const before = await a2a(p, "lock", "--check");
    expect(before.code).toBe(1);
    expect(before.out).toContain(`${p.hr.url} isn't pinned: run halo a2a lock`);
    expect(existsSync(join(p.dir, "halo.lock"))).toBe(false);

    expect((await a2a(p, "lock")).code).toBe(0);
    const text = readFileSync(join(p.dir, "halo.lock"), "utf8");
    const ok = await a2a(p, "lock", "--check");
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`✓ ${p.hr.url} is pinned and current`);

    p.hr.card.skills = [...p.hr.card.skills, { id: "payroll", name: "Payroll", description: "d", tags: [] }];
    const stale = await a2a(p, "lock", "--check");
    expect(stale.code).toBe(1);
    expect(stale.out).toContain("the pin differs from HR Benefits Agent as it is now: run halo a2a diff, then halo a2a lock");
    expect(readFileSync(join(p.dir, "halo.lock"), "utf8")).toBe(text);
  });

  test("a missing token names the variable to set; the other agents are still locked", async () => {
    const p = project();
    const r = await cli(p, ["a2a", "lock"], { HR_TOKEN: "" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("needs a token: set HR_TOKEN");
    expect(Object.keys(lockOf(p).a2a!)).toEqual([key(p.it)]);
  });

  test("an agent that speaks only 0.3, or can't be reached, is a failure that says so; a declared skill the card lacks is a note", async () => {
    const old = project();
    old.hr.card.supportedInterfaces = [{ url: `${old.hr.url}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "0.3" }];
    const r = await a2a(old, "lock");
    expect(r.code).toBe(1);
    expect(r.out).toContain("speaks A2A 0.3 (JSONRPC); Halo speaks 1.0 over JSON-RPC");
    expect(Object.keys(lockOf(old).a2a!)).toEqual([key(old.it)]);

    const down = project();
    const gone = await cli(down, ["a2a", "lock"], { IT_URL: "http://127.0.0.1:1" });
    expect(gone.code).toBe(1);
    expect(gone.out).toContain("can't reach http://127.0.0.1:1");

    const skill = project({ "flows/skill.halo": `tool Payroll : A2A(url: Env.HR_URL, skill: "payroll", effects: "read", maxCost: 1)` });
    const noted = await a2a(skill, "lock", "--only", skill.hr.url);
    expect(noted.code).toBe(0);
    expect(noted.out).toContain("tool Payroll: skill: payroll isn't one of HR Benefits Agent's skills (benefits-faq, leave-balance)");
  });

  test("tools with pin: false aren't pinned, and a project without A2A tools has nothing to do", async () => {
    const p = project({ "flows/ask.halo": `tool Quiet : A2A(url: Env.HR_URL, effects: "read", maxCost: 1, pin: false)\n` });
    const r = await a2a(p, "lock");
    expect(r.code).toBe(0);
    expect(r.out).toContain("No A2A(...) tools found");
    expect(existsSync(join(p.dir, "halo.lock"))).toBe(false);
    expect(p.hr.seen).toEqual([]);
  });

  test("files and folders given are the only ones looked at", async () => {
    const p = project({ "other/more.halo": `tool More : A2A(url: Env.IT_URL, effects: "read", maxCost: 1)` });
    const r = await a2a(p, "lock", "other");
    expect(r.code).toBe(0);
    expect(Object.keys(lockOf(p).a2a!)).toEqual([key(p.it)]);
    expect(p.hr.seen).toEqual([]);
  });
});

describe("halo a2a show", () => {
  test("prints the card: interfaces Halo can speak, capabilities, security and skills", async () => {
    const p = project();
    p.hr.card.supportedInterfaces = [
      { url: `${p.hr.url}/grpc`, protocolBinding: "GRPC", protocolVersion: "1.0" },
      { url: `${p.hr.url}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url: `${p.hr.url}/old`, protocolBinding: "JSONRPC", protocolVersion: "0.3" },
    ];
    p.hr.card.capabilities = { streaming: true, extendedAgentCard: true };
    const r = await a2a(p, "show", p.hr.url);
    expect(r.code).toBe(0);
    expect(r.out).toContain("HR Benefits Agent v1.2.0 · Example HR");
    expect(r.out).toContain("Answers questions about benefits and leave.");
    expect(r.out).toMatch(/GRPC 1\.0 {2}\S+\/grpc {2}Halo speaks JSON-RPC only/);
    expect(r.out).toMatch(/JSONRPC 1\.0 {2}\S+\/a2a {2}Halo speaks this/);
    expect(r.out).toMatch(/JSONRPC 0\.3 {2}\S+\/old {2}Halo speaks 1\.x, not 0\.3/);
    expect(r.out).toContain("streaming: true (Halo polls instead), push notifications: false, extended card: true");
    expect(r.out).toContain("bearer: Bearer token");
    expect(r.out).toContain("Halo sends apiKey: as a Bearer token");
    expect(r.out).toContain("benefits-faq  Benefits FAQ");
    expect(r.out).toContain("Skills (2)");
    expect(r.out).not.toContain(TOKEN);
  });

  test("--json prints the card and the interface Halo would use; --token-env reads the token from that variable", async () => {
    const p = project();
    const r = await a2a(p, "show", p.hr.url, "--json", "--token-env", "HR_TOKEN");
    const json = JSON.parse(r.out);
    expect(json.card.name).toBe("HR Benefits Agent");
    expect(json.halo.interface).toEqual({ url: `${p.hr.url}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" });
    expect(p.hr.cardRequests()[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    const unset = await a2a(p, "show", p.hr.url, "--token-env", "NOPE_TOKEN");
    expect(unset.code).toBe(1);
    expect(unset.err).toContain("needs a token: set NOPE_TOKEN");
  });

  test("an agent Halo can't speak to is shown, and says why", async () => {
    const p = project();
    p.hr.card.supportedInterfaces = [{ url: `${p.hr.url}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "0.3" }];
    const r = await a2a(p, "show", p.hr.url);
    expect(r.code).toBe(0);
    expect(r.out).toContain("speaks A2A 0.3 (JSONRPC); Halo speaks 1.0 over JSON-RPC");
    expect(r.out).toContain("JSONRPC 0.3");
    const json = JSON.parse((await a2a(p, "show", p.hr.url, "--json")).out);
    expect(json.halo.interface).toBeNull();
    expect(json.halo.problem).toContain("speaks A2A 0.3");
  });

  test("a card that isn't there is a failure, and a bad command line is exit 2", async () => {
    const p = project();
    const missing = await a2a(p, "show", `${p.hr.url}/nowhere`);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("has no agent card");
    expect((await a2a(p, "show")).code).toBe(2);
    expect((await a2a(p, "show", "hr-agent")).code).toBe(2);
  });
});

describe("halo a2a diff", () => {
  test("a card that still matches its pin is fine", async () => {
    const p = project();
    await a2a(p, "lock");
    const r = await a2a(p, "diff");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`✓ HR Benefits Agent at ${p.hr.url} matches its pin`);
    expect(r.out).toContain(`✓ IT Helpdesk at ${p.it.url} matches its pin`);
  });

  test("an added skill or a changed capability is reported and doesn't fail --ci; a removed skill does", async () => {
    const p = project();
    await a2a(p, "lock");
    p.hr.card.skills = [...p.hr.card.skills, { id: "payroll", name: "Payroll", description: "d", tags: [] }];
    p.hr.card.capabilities = { streaming: true };
    const soft = await a2a(p, "diff", "--ci");
    expect(soft.code).toBe(0);
    expect(soft.out).toContain("skill payroll added");
    expect(soft.out).toContain("streaming false -> true");
    // Nothing a call rests on changed (where the agent is, and how it authenticates): calls still go through.
    expect(soft.out).toContain("Calls still go through");
    expect(soft.out).not.toContain("Calls are refused");

    p.hr.card.skills = p.hr.card.skills.filter((s) => s.id !== "leave-balance");
    const plain = await a2a(p, "diff");
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("skill leave-balance removed");
    const ci = await a2a(p, "diff", "--ci");
    expect(ci.code).toBe(1);
    expect(ci.out).toContain("✗ HR Benefits Agent");
  });

  test("a moved interface, a new version, and a changed security scheme fail --ci", async () => {
    const changes: Array<[string, (p: Project) => void, string]> = [
      ["the interface address", (p) => void (p.hr.card.supportedInterfaces = [{ ...p.hr.card.supportedInterfaces[0]!, url: `${p.hr.url}/v2` }]), "interface address"],
      ["the interface version", (p) => void (p.hr.card.supportedInterfaces = [{ ...p.hr.card.supportedInterfaces[0]!, protocolVersion: "1.1" }]), "interface version 1.0 -> 1.1"],
      ["a security scheme added", (p) => void (p.hr.card.securitySchemes = { ...p.hr.card.securitySchemes, oauth: { oauth2SecurityScheme: { flows: {} } } }), "security scheme oauth added"],
      ["a security scheme removed", (p) => void (p.hr.card.securitySchemes = {}), "security scheme bearer removed"],
      ["a scheme's own settings", (p) => void (p.hr.card.securitySchemes = { bearer: { httpAuthSecurityScheme: { scheme: "Basic" } } }), "security schemes' settings changed"],
    ];
    for (const [what, change, text] of changes) {
      const p = project();
      await a2a(p, "lock");
      change(p);
      const ci = await a2a(p, "diff", "--ci");
      expect([what, ci.code]).toEqual([what, 1]);
      expect(ci.out).toContain(text);
      expect((await a2a(p, "diff")).code).toBe(0);
    }
  });

  test("a card that no longer speaks 1.x is a breaking change", async () => {
    const p = project();
    await a2a(p, "lock");
    p.hr.card.supportedInterfaces = [{ url: `${p.hr.url}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "0.3" }];
    const r = await a2a(p, "diff", "--ci");
    expect(r.code).toBe(1);
    expect(r.out).toContain("no JSON-RPC interface that speaks 1.x any more");
  });

  test("--json lists what changed, and --only looks at one agent", async () => {
    const p = project();
    await a2a(p, "lock");
    p.hr.card.skills = p.hr.card.skills.slice(1);
    const r = await a2a(p, "diff", "--json", "--ci", "--only", p.hr.url);
    expect(r.code).toBe(1);
    const json = JSON.parse(r.out);
    expect(json.ok).toBe(false);
    expect(json.agents).toHaveLength(1);
    expect(json.agents[0]).toMatchObject({ agent: key(p.hr), name: "HR Benefits Agent", changes: [{ kind: "skill", text: "skill benefits-faq removed", breaking: true }] });
    // A removed skill is breaking, but the digest (interfaces and security) is unchanged, so calls aren't refused.
    expect(json.agents[0].pinnedDigest).toBe(json.agents[0].liveDigest);
    expect(p.it.seen.filter((s) => s.path.endsWith("agent-card.json"))).toHaveLength(1);
  });

  test("an agent that can't be reached is a failure without --ci, and nothing pinned says to lock", async () => {
    const p = project();
    expect((await a2a(p, "diff")).out).toContain("Nothing is pinned: run halo a2a lock first.");
    await a2a(p, "lock");
    p.it.stop();
    const down = await a2a(p, "diff");
    expect(down.code).toBe(1);
    expect(down.out).toContain(`can't reach ${p.it.url}`);
    expect(down.out).toContain("✓ HR Benefits Agent");
  });
});

describe("usage", () => {
  test("a wrong command line is exit 2; --help lists the commands", async () => {
    const p = project();
    expect((await a2a(p)).code).toBe(2);
    expect((await a2a(p, "frobnicate")).code).toBe(2);
    expect((await a2a(p, "lock", "--only")).code).toBe(2);
    const unknown = await a2a(p, "lock", "--only", "https://nobody.example");
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("no A2A(...) tool declares it");
    expect((await a2a(p, "lock", "nowhere.halo")).code).toBe(2);
    const help = await a2a(p, "--help");
    expect(help.code).toBe(0);
    for (const line of ["halo a2a show <url>", "halo a2a lock [files|dirs]", "halo a2a diff [files|dirs]"]) expect(help.out).toContain(line);
    expect((await cli(p, ["--help"])).out).toContain("halo a2a lock");
  });
});

describe("the pins feed validate, plan and run", () => {
  test("an unpinned A2A tool is a warning that --strict turns into a failure; pinned, it is clean", async () => {
    const p = project();
    writeFileSync(join(p.dir, "flows/ask.halo"), SOURCE.replace("url: Env.HR_URL", `url: "${p.hr.url}"`).replace("(Env.HR_URL,", `("${p.hr.url}",`).replace("url: Env.IT_URL", `url: "${p.it.url}"`));
    const warn = await cli(p, ["validate", "flows/ask.halo"]);
    expect(warn.code).toBe(0);
    expect(warn.out).toContain(`${key(p.hr)} isn't pinned: run \`halo a2a lock\``);
    expect((await cli(p, ["validate", "flows/ask.halo", "--strict"])).code).toBe(1);
    expect((await a2a(p, "lock")).code).toBe(0);
    const clean = await cli(p, ["validate", "flows/ask.halo", "--strict"]);
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("0 warning(s)");
  });

  test("halo plan shows the declared effect, that the agent may ask for input, and the declared cost", async () => {
    const p = project();
    const r = await cli(p, ["plan", "flows/ask.halo"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Benefits.ask: read");
    expect(r.out).toContain("needs approval (the remote agent may ask for input)");
    expect(r.out).toContain("≤ $0.2500");
    expect(r.out).toContain("Worst-case model cost: $0.2500");
    // Nothing was asked of the network.
    expect(p.hr.seen).toEqual([]);
  });

  test("halo run calls the pinned agent; a card that changed since is refused with what to run", async () => {
    const p = project();
    const unpinned = await cli(p, ["run", "flows/ask.halo", "--arg", "question=How many days?"]);
    expect(unpinned.code).toBe(1);
    expect(unpinned.err).toContain("isn't pinned: run `halo a2a lock`");
    expect(p.hr.rpcs()).toEqual([]);

    expect((await a2a(p, "lock")).code).toBe(0);
    const ran = await cli(p, ["run", "flows/ask.halo", "--arg", "question=How many days?", "--json"]);
    expect(ran.code).toBe(0);
    expect(JSON.parse(ran.out).output).toBe("echo: How many days?");
    expect(p.hr.rpcs("SendMessage")[0]!.params.message.metadata).toEqual({ skill: "benefits-faq" });

    // A skill the tool names going away is said plainly, by name.
    const skills = p.hr.card.skills;
    p.hr.card.skills = skills.slice(1);
    const gone = await cli(p, ["run", "flows/ask.halo", "--arg", "question=again"]);
    expect(gone.code).toBe(1);
    expect(gone.err).toContain('has no skill "benefits-faq"');
    p.hr.card.skills = skills;

    // Where the agent is reached changed since the token was approved for it: refused before anything is sent.
    p.hr.card.supportedInterfaces = [{ ...p.hr.card.supportedInterfaces[0]!, url: `${p.hr.url}/v2` }];
    const drifted = await cli(p, ["run", "flows/ask.halo", "--arg", "question=again"]);
    expect(drifted.code).toBe(1);
    expect(drifted.err).toContain("agent card has changed since it was pinned");
    expect(drifted.err).toContain("halo a2a diff");
    expect(p.hr.rpcs("SendMessage")).toHaveLength(1);
  });
});

describe("halo.lock keeps the A2A pins like it keeps the rest", () => {
  const lock = (): LockfileV2 => ({ lockfileVersion: 2, packages: { "@acme/kit": PACKAGE as never }, remotes: { other: OTHER_REMOTE }, a2a: { "https://other-agent.example": OTHER_AGENT } });
  const fresh = () => {
    const dir = join(tmp, `lock${++n}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  /** A small local package, ./kit, that a halo.json can depend on with file:./kit. */
  const kit = (root: string) => {
    mkdirSync(join(root, "kit"), { recursive: true });
    writeFileSync(join(root, "kit/halo.json"), JSON.stringify({ name: "@t/kit", version: "1.0.0", description: "A kit", exports: ["a.halo"] }));
    writeFileSync(join(root, "kit/a.halo"), `pipeline A(x: String) -> Result:\n  x |> System.Print("hi")\n`);
    writeFileSync(join(root, "kit/README.md"), "# kit\n");
  };

  test("every writer keeps packages, remotes and a2a", () => {
    const root = fresh();
    writeLockV2(root, lock());
    expect(readLockV2(root)).toEqual(lock());
    expect(Object.keys(JSON.parse(readFileSync(join(root, "halo.lock"), "utf8")))).toEqual(["lockfileVersion", "packages", "remotes", "a2a"]);

    writeRemotes(root, { other: { ...OTHER_REMOTE, instance: "changed" } });
    expect(readA2aPins(root)).toEqual({ "https://other-agent.example": OTHER_AGENT });
    expect(readLockV2(root).packages).toEqual({ "@acme/kit": PACKAGE });

    writeA2aPins(root, { "https://z.example": { ...OTHER_AGENT, name: "Z" }, "https://a.example": { ...OTHER_AGENT, name: "A" } });
    expect(Object.keys(readA2aPins(root))).toEqual(["https://a.example", "https://z.example"]);
    expect(readRemotes(root).other!.instance).toBe("changed");
    expect(readLockV2(root).packages).toEqual({ "@acme/kit": PACKAGE });
  });

  test("an empty a2a section isn't written, and a lock that isn't an object there reads as having none", () => {
    const root = fresh();
    writeLockV2(root, { lockfileVersion: 2, packages: {}, a2a: {} });
    expect(readFileSync(join(root, "halo.lock"), "utf8")).not.toContain("a2a");
    writeFileSync(join(root, "halo.lock"), JSON.stringify({ lockfileVersion: 2, packages: {}, a2a: ["not", "pins"] }));
    expect(readA2aPins(root)).toEqual({});
    // A missing lock, or a v1 one, has none either.
    expect(readA2aPins(fresh())).toEqual({});
    const v1 = fresh();
    writeFileSync(join(v1, "halo.lock"), JSON.stringify({ tools: {} }));
    expect(readA2aPins(v1)).toEqual({});
    expect(readAnyLock(v1).version).toBe(1);
  });

  test("installing packages (what halo add and halo install do) keeps the pins", async () => {
    const root = fresh();
    kit(root);
    writeFileSync(join(root, "halo.json"), JSON.stringify({ dependencies: { "@t/kit": "file:./kit" } }));
    writeLockV2(root, { lockfileVersion: 2, packages: {}, remotes: { other: OTHER_REMOTE }, a2a: { "https://other-agent.example": OTHER_AGENT } });
    await installProject({ root });
    const after = readLockV2(root);
    expect(Object.keys(after.packages)).toEqual(["@t/kit"]);
    expect(after.remotes).toEqual({ other: OTHER_REMOTE });
    expect(after.a2a).toEqual({ "https://other-agent.example": OTHER_AGENT });

    // Removing the dependency removes the package, not the pins.
    writeFileSync(join(root, "halo.json"), JSON.stringify({ dependencies: {} }));
    await installProject({ root });
    expect(readLockV2(root).packages).toEqual({});
    expect(readA2aPins(root)).toEqual({ "https://other-agent.example": OTHER_AGENT });
  });

  test("the CLI's own installs keep them too", async () => {
    const p = project();
    kit(p.dir);
    writeFileSync(join(p.dir, "halo.json"), JSON.stringify({ dependencies: { "@t/kit": "file:./kit" } }));
    expect((await a2a(p, "lock")).code).toBe(0);
    const before = lockOf(p).a2a;
    const install = await cli(p, ["install"]);
    expect(install.code).toBe(0);
    expect(Object.keys(lockOf(p).packages)).toEqual(["@t/kit"]);
    expect(lockOf(p).a2a).toEqual(before);
    expect((await a2a(p, "lock", "--check")).code).toBe(0);
  });
});
