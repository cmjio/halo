/**
 * Scopes (`within`): limits a pipeline puts on one call at run time, which can only narrow what
 * the code allows (proposals/halo-scopes.md). Docker is played by a shell script, as in
 * test/sandboxes.test.ts, so this runs anywhere.
 */

import { test, expect, describe, beforeAll, afterAll, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../src/parser/index";
import { validate } from "../src/parser/validate";
import { HaloRuntime, useTool, verifyTrace, type MockRequest, type RuntimeConfig, type RuntimeEvent } from "../src/runtime/runtime";
import { closeRemoteSessions } from "../src/runtime/providers/remote";
import { exceeds, narrowSandbox, sandboxView, scopeFromPolicy, scopeFromValue } from "../src/runtime/scopes";
import { hostWithin } from "../src/runtime/sandbox-agents";
import { credentialFile, inFiles } from "../src/parser/builtins";
import { plan, formatPlan } from "../src/plan";
import { BUILTIN_PROVIDER_INFO } from "../src/runtime/provider-info";
import { LOCAL_PROVIDER_INFO } from "../src/runtime/providers/index";
import { loadProject, MIGRATIONS } from "../src/migrate/index";

let tmp: string;
let docker: string;
const quiet = { log() {}, warn() {} };
const KEY = "sk_test_51abcDEF";

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "halo-scopes-"));
  docker = join(tmp, "docker");
  writeFileSync(
    docker,
    `#!/bin/sh
D="${tmp}"
echo "$*" >> "$D/log"
cmd=$1; shift
case "$cmd" in
  version) echo 28.0.0 ;;
  info) if [ -e "$D/vm" ]; then echo '{"runc":{},"runsc":{}}'; else echo '{"runc":{}}'; fi ;;
  network) [ "$1" = inspect ] && exit 1; exit 0 ;;
  logs) echo '{"ready":true}' ;;
  run)
    image=""; prev=""
    for a; do [ "$a" = "sleep" ] && image=$prev; prev=$a; done
    id=0$(od -An -N16 -tx1 /dev/urandom | tr -d ' \\n')
    mkdir -p "$D/c/$id"
    case "$image" in halo-sandbox:*) cp -R "$D/s/$(echo "$image" | tr ':/' '__')/." "$D/c/$id/" ;; esac
    echo "$id" ;;
  commit)
    for a; do :; done; ref=$a
    for b; do case "$b" in 0*) id=$b ;; esac; done
    mkdir -p "$D/s/$(echo "$ref" | tr ':/' '__')" && cp -R "$D/c/$id/." "$D/s/$(echo "$ref" | tr ':/' '__')/" ;;
  rmi) for ref; do rm -rf "$D/s/$(echo "$ref" | tr ':/' '__')"; done ;;
  exec)
    while :; do case "$1" in --interactive) shift ;; --env) shift 2 ;; *) break ;; esac; done
    id=$1; shift
    [ -d "$D/c/$id" ] || { echo "Error response from daemon: No such container: $id" >&2; exit 1; }
    cd "$D/c/$id" && exec "$@" ;;
  inspect) for id; do :; done; [ -d "$D/c/$id" ] && echo true || exit 1 ;;
  rm) for id; do :; done; rm -rf "$D/c/$id" ;;
esac
`,
  );
  chmodSync(docker, 0o755);
  // A project for from: to copy in.
  for (const [path, text] of Object.entries({ "repo/src/billing/pay.ts": "pay\n", "repo/src/auth/login.ts": "login\n", "repo/README.md": "readme\n" })) {
    mkdirSync(join(tmp, path, ".."), { recursive: true });
    writeFileSync(join(tmp, path), text);
  }
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(async () => {
  await closeRemoteSessions();
  rmSync(join(tmp, "log"), { force: true });
  rmSync(join(tmp, "vm"), { force: true });
});

const log = () => (existsSync(join(tmp, "log")) ? readFileSync(join(tmp, "log"), "utf8").trim().split("\n") : []);
const containers = () => log().filter((l) => l.startsWith("run ") && l.includes(" sleep "));

function runtime(src: string, config: RuntimeConfig = {}) {
  const ast = parse(src.replaceAll("$DOCKER", docker).replaceAll("$ROOT", tmp));
  expect(ast.errors).toEqual([]);
  return new HaloRuntime({ env: { STRIPE_TEST_KEY: KEY, OPENAI_API_KEY: "k" }, logger: quiet, checkpointDir: join(tmp, "cp"), ...config }).load(ast);
}

/** A mock model that plays a script: each step returns the next item (a value, or useTool(...) calls). */
function script(...steps: unknown[]) {
  const seen: MockRequest[] = [];
  const mock = (req: MockRequest) => {
    seen.push(structuredClone({ ...req, messages: req.messages }));
    return steps[Math.min((req.step ?? 1) - 1, steps.length - 1)];
  };
  return { mock, seen };
}

const BOX = `tool Box : Remote("docker", docker: "$DOCKER", root: "$ROOT", from: "repo", hosts: ["registry.npmjs.org", "*.stripe.com"], secrets: ["STRIPE_TEST_KEY"])`;

describe("Reading a scope", () => {
  test("within takes a declared policy or a value from the run, after the call", () => {
    const ast = parse(`policy B : AllowFiles("src")
agent A [openai/gpt-4o]
pipeline P(x: String) -> Result:
  x |> A.go(within: x) within B as within
    |* each(t in context.data.plan) => P(x: t.task) within t.scope as r
    |> A.go() within context.data.s`);
    expect(ast.errors).toEqual([]);
    const stages = ast.pipelines[0]!.pipeline as any[];
    expect(stages[1].within).toEqual({ kind: "ref", path: ["B"] });
    expect(stages[1].bind).toBe("within"); // still a name where names go
    expect(stages[2].call.within).toEqual({ kind: "ref", path: ["t", "scope"] });
    expect(stages[3].within).toEqual({ kind: "context", path: ["data", "s"] });
  });

  test("a value from the run is checked like untrusted input", () => {
    const bad: Array<[unknown, RegExp]> = [
      ["billing", /a scope is a record/],
      [undefined, /not nothing/],
      [{ files: ["../etc"] }, /files entry "..\/etc" is not a path inside the project/],
      [{ files: ["/etc"] }, /not a path inside the project/],
      [{ files: "src" }, /files must be a list/],
      [{ hosts: ["*"] }, /is not a host/],
      [{ hosts: [null] }, /is not a host/],
      [{ secrets: ["PATH"] }, /is not an environment variable name/],
      [{ budget: -1 }, /budget must be a number of USD, 0 or more/],
      [{ budget: "1" }, /budget must be a number/],
      [{ isolation: "none" }, /isolation is "vm" or "container"/],
      [{ time: "20m" }, /time isn't supported in scopes yet/],
      [{ bogus: 1 }, /"bogus" is not a scope field/],
      [{ label: "x\ny" }, /label must be a short name/],
    ];
    for (const [value, error] of bad) expect(() => scopeFromValue(value, "t.scope")).toThrow(error);
    expect(scopeFromValue({ label: "billing", tools: ["Box.*"], files: ["src/billing/", "./src/billing"], hosts: ["API.stripe.com"], secrets: [], budget: 0.5, isolation: "vm" }, "t.scope")).toEqual({
      label: "billing",
      source: "t.scope",
      rules: [{ name: "AllowTools", args: ["Box.*"] }],
      files: ["src/billing"],
      hosts: ["api.stripe.com"],
      secrets: [],
      budget: 0.5,
      isolation: "vm",
    });
  });

  test("a policy named by within may only have rules a scope can carry", () => {
    const ast = parse(`policy Ok : AllowTools("Box.*") & AllowFiles("src", "src/billing") & AllowHosts("*.stripe.com") & AllowHosts("api.stripe.com") & MaxSpend(0.5)
policy Tone : Block(PII)`);
    // One rule's paths are a union ("src" covers "src/billing"); two rules' hosts intersect.
    expect(scopeFromPolicy(ast.policies[0]!)).toMatchObject({ label: "Ok", files: ["src"], hosts: ["api.stripe.com"], budget: 0.5, rules: [{ name: "AllowTools", args: ["Box.*"] }] });
    expect(() => scopeFromPolicy(ast.policies[1]!)).toThrow(/Block can't be part of a scope/);
  });

  test("halo validate checks within targets", () => {
    const src = `policy Ok : AllowFiles("src")
policy Tone : Block(PII)
agent A [openai/gpt-4o]
pipeline P(x: String, s: Object) -> Result:
  x |> A.go() within Ok
    |> A.go() within Tone
    |> A.go() within Nope
    |> A.go() within s
    |> A.go() within plan.scope
    |* each(t in context.data.list) => A.go() within t.scope`;
    const errors = validate(parse(src)).filter((d) => d.severity === "error").map((d) => d.message);
    expect(errors).toEqual([
      expect.stringContaining("within Tone: Block can't be part of a scope"),
      expect.stringContaining('within Nope: "Nope" is not a declared policy, a parameter, or a value the pipeline has made'),
      expect.stringContaining('within plan.scope: "plan" is not a declared policy'),
    ]);
  });
});

describe("A scope can only narrow", () => {
  const TOOLS = `policy Careful : DenyTools("Math.stats")
policy OnlyMath : AllowTools("Math.*")
tool Math : Calc()
tool Time : Clock()
agent A [openai/gpt-4o, tools: auto] equips Math, Time
  requires Careful`;

  test("an agent is offered only what its policies and the scope both allow, and a call outside is refused", async () => {
    const { mock, seen } = script([useTool("Time.now")], [useTool("Math.stats", { values: [1, 2] })], [useTool("Math.eval", { expression: "1+2" })], "done");
    const rt = runtime(`${TOOLS}\npipeline P(x: String) -> Result:\n  x |> A.go() within OnlyMath`).mockAll({ "A.go": mock });
    const r = await rt.run("P", { x: "go" });
    expect(r.output).toBe("done");
    // Time is outside the scope; Math.stats is denied by the agent's own policy, which the scope can't undo.
    expect(seen[0]!.tools!.sort()).toEqual(["Math.change", "Math.eval", "Math.percent"]);
    const results = seen.at(-1)!.messages!.filter((m) => m.role === "tool").map((m) => m.content);
    expect(results[0]).toContain('Refused by policy "within OnlyMath"');
    expect(results[1]).toContain('Refused by policy "Careful"');
    expect(results[2]).toContain('"result":3');
  });

  test("a scope naming a tool the agent's policy denies doesn't give it back", async () => {
    const { mock, seen } = script("ok");
    const rt = runtime(`${TOOLS}\npipeline P(x: String, s: Object) -> Result:\n  x |> A.go() within s`).mockAll({ "A.go": mock });
    await rt.run("P", { x: "go", s: { tools: ["Math.stats", "Math.eval"] } });
    expect(seen[0]!.tools).toEqual(["Math.eval"]);
  });

  test("the pipeline's own tool calls are held to the scope, and a refusal is a violation", async () => {
    const rt = runtime(`${TOOLS}\npipeline P(x: String) -> Result:\n  x |> Time.now() within OnlyMath`);
    const events: RuntimeEvent[] = [];
    (rt as any).config.onEvent = (e: RuntimeEvent) => events.push(e);
    await expect(rt.run("P", { x: "go" })).rejects.toThrow(/OnlyMath: Time.now was refused: Time.now is not in the tools the scope allows \(Math\.\*\)/);
    expect(events.find((e) => e.type === "violation")).toMatchObject({ policy: "within OnlyMath", rule: "AllowTools", phase: "tool" });
  });

  test("a sandbox can't be given hosts, files or secrets its declaration doesn't allow; nothing runs", async () => {
    const asks: Array<[object, RegExp]> = [
      [{ hosts: ["evil.example"] }, /hosts asks for evil.example, which the code doesn't allow \(Box allows: registry.npmjs.org, \*\.stripe\.com\)/],
      [{ hosts: ["*.com"] }, /hosts asks for \*\.com/],
      [{ secrets: ["AWS_SECRET_ACCESS_KEY"] }, /secrets asks for AWS_SECRET_ACCESS_KEY, which the code doesn't give Box \(it allows STRIPE_TEST_KEY\)/],
    ];
    const rt = runtime(`${BOX}\npipeline P(s: Object) -> Result:\n  "x" |> Box.run(command: "echo hi") within s`);
    for (const [s, error] of asks) await expect(rt.run("P", { s })).rejects.toThrow(error);
    expect(containers()).toEqual([]);

    const narrow = runtime(`tool Box : Remote("docker", docker: "$DOCKER", root: "$ROOT", from: "repo", files: ["src/billing"])\npipeline P(s: Object) -> Result:\n  "x" |> Box.run(command: "ls") within s`);
    await expect(narrow.run("P", { s: { files: ["src"] } })).rejects.toThrow(/files asks for src, which the code doesn't allow \(Box allows: src\/billing\)/);
    const offline = runtime(`tool Box : Remote("docker", docker: "$DOCKER", network: false)\npipeline P(s: Object) -> Result:\n  "x" |> Box.run(command: "ls") within s`);
    await expect(offline.run("P", { s: { hosts: ["pypi.org"] } })).rejects.toThrow(/Box has no network/);
    expect(containers()).toEqual([]);
  });

  test("a scope inside another can't ask for more than it", async () => {
    const outer = scopeFromValue({ label: "tenant", files: ["src"], hosts: ["*.stripe.com"], secrets: ["A"], budget: 1 }, "run");
    const inner = (v: object) => exceeds(scopeFromValue(v, "t.scope"), outer)?.message;
    expect(inner({ files: ["src/billing"], hosts: ["api.stripe.com"], secrets: ["A"], budget: 1 })).toBeUndefined();
    expect(inner({ files: ["docs"] })).toContain("files asks for docs");
    expect(inner({ hosts: ["pypi.org"] })).toContain("hosts asks for pypi.org");
    expect(inner({ secrets: ["B"] })).toContain("secrets asks for B");
    expect(inner({ budget: 2 })).toContain("budget asks for $2.00");

    // And in a run: the run's scope (a tenant's) is the outer layer.
    const rt = runtime(`${BOX}\npipeline P(s: Object) -> Result:\n  "x" |> Box.run(command: "ls") within s`);
    await expect(rt.run("P", { s: { hosts: ["registry.npmjs.org"] } }, { scope: { label: "acme", hosts: ["*.stripe.com"], secrets: ["STRIPE_TEST_KEY"] } })).rejects.toThrow(/hosts asks for registry.npmjs.org, which is more than the scope it is inside \(acme\) allows: \*\.stripe\.com/);
    await expect(rt.run("P", { s: { secrets: ["STRIPE_TEST_KEY"] } }, { scope: { label: "acme" } })).rejects.toThrow(/secrets asks for STRIPE_TEST_KEY/);
    expect(containers()).toEqual([]);
  });

  test("randomized: narrowing never widens a sandbox, it narrows or refuses", () => {
    const hostPool = ["registry.npmjs.org", "*.stripe.com", "api.stripe.com", "pypi.org", "*.com", "evil.example", "stripe.com"];
    const filePool = [".", "src", "src/billing", "src/auth", "docs", "src/billing/pay.ts", ".env", "src/.npmrc"];
    const secretPool = ["A", "B", "C"];
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pick = (pool: string[]) => pool.filter(() => rand() < 0.35);
    const maybe = <T>(v: T) => (rand() < 0.5 ? v : undefined);
    let narrowed = 0;
    for (let i = 0; i < 2000; i++) {
      const decl: Record<string | number, unknown> = { 0: "docker", from: ".", ...(rand() < 0.7 ? { hosts: pick(hostPool) } : {}), ...(rand() < 0.5 ? { files: pick(filePool) } : {}), secrets: pick(secretPool) };
      const base = sandboxView((k) => decl[k]);
      const chain = Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, j) => scopeFromValue(Object.fromEntries(Object.entries({ hosts: maybe(pick(hostPool)), files: maybe(pick(filePool)), secrets: maybe(pick(secretPool)) }).filter(([, v]) => v !== undefined)), `s${j}`));
      let v;
      try {
        v = narrowSandbox("Box", base, chain);
      } catch (e) {
        expect((e as Error).name).toBe("ScopeError");
        continue;
      }
      narrowed++;
      // Hosts: inside the declaration's (when it has a list) and inside every scope's that names some.
      for (const h of v.hosts ?? []) {
        if (base.hosts) expect(base.hosts.some((o) => hostWithin(h, o))).toBe(true);
        for (const sc of chain) if (sc.hosts) expect(sc.hosts.some((o) => hostWithin(h, o))).toBe(true);
      }
      if (base.hosts) expect(v.hosts).toBeDefined();
      // Files: inside the declaration's and every scope's.
      for (const f of v.files ?? []) {
        if (base.files) expect(inFiles(f, base.files)).toBe(true);
        for (const sc of chain) if (sc.files) expect(inFiles(f, sc.files)).toBe(true);
      }
      if (base.files) expect(v.files).toBeDefined();
      // A credential file only if the declaration names it exactly.
      for (const f of v.files ?? []) if (credentialFile(f)) expect(base.files?.includes(f)).toBe(true);
      // Secrets: only ones the declaration takes, and the innermost scope names.
      for (const n of v.secrets) expect(base.secrets.includes(n) && (chain.at(-1)!.secrets ?? []).includes(n)).toBe(true);
    }
    expect(narrowed).toBeGreaterThan(100);
  });

  test("narrowSandbox is pure intersection", () => {
    const decl: Record<string | number, unknown> = { 0: "docker", from: ".", hosts: ["registry.npmjs.org", "*.stripe.com"], secrets: ["A", "B"] };
    const base = sandboxView((k) => decl[k]);
    const v = narrowSandbox("Box", base, [scopeFromValue({ files: ["src"], hosts: ["*.stripe.com"], secrets: ["A"] }, "a"), scopeFromValue({ files: ["src/billing"], hosts: ["api.stripe.com"] }, "b")]);
    expect(v).toMatchObject({ files: ["src/billing"], hosts: ["api.stripe.com"], secrets: [] });
    // Left out, secrets are none; hosts: [] is no network.
    expect(narrowSandbox("Box", base, [scopeFromValue({ hosts: [] }, "c")])).toMatchObject({ hosts: [], secrets: [] });
  });
});

describe("Failing closed", () => {
  test("files on a sandbox that copies no project in is refused", async () => {
    const rt = runtime(`tool Box : Remote("docker", docker: "$DOCKER")\npipeline P(s: Object) -> Result:\n  "x" |> Box.run(command: "ls") within s`);
    await expect(rt.run("P", { s: { files: ["src"] } })).rejects.toThrow(/files can't choose what Box starts with: it copies no project in/);
  });

  test("a tool that can't be held to files, hosts or isolation is refused when the stage can reach it", async () => {
    const src = `tool Files : Workspace("$ROOT")
tool Math : Calc()
agent A [openai/gpt-4o, tools: auto] equips Files, Math
pipeline P(s: Object) -> Result:
  "x" |> A.go() within s`;
    const rt = runtime(src).mockAll({ "A.go": "ok" });
    await expect(rt.run("P", { s: { files: ["src"] } })).rejects.toThrow(/Files \(Workspace\) can be reached, and a scope with files, hosts or isolation keeps the work in sandboxes/);
    await expect(rt.run("P", { s: { hosts: [] } })).rejects.toThrow(/Files \(Workspace\)/);
    // Left out of the scope's tools, it can't be reached, so the stage runs.
    expect((await rt.run("P", { s: { files: ["src"], tools: ["Math.*"] } })).output).toBe("ok");
    // A scope with only tools or a budget doesn't confine the work.
    expect((await rt.run("P", { s: { budget: 1 } })).output).toBe("ok");
  });

  test("a machine over SSH, or hosts on a cloud sandbox, can't be scoped", async () => {
    const ssh = runtime(`tool Host : Remote("deploy@build.example.com")\npipeline P(s: Object) -> Result:\n  "x" |> Host.run(command: "ls") within s`);
    await expect(ssh.run("P", { s: { hosts: ["pypi.org"] } })).rejects.toThrow(/Host is a machine over SSH, which a scope can't hold/);
    const e2b = runtime(`tool Lab : Remote("e2b")\npipeline P(s: Object) -> Result:\n  "x" |> Lab.run(command: "ls") within s`);
    await expect(e2b.run("P", { s: { hosts: [] } })).rejects.toThrow(/Lab is a e2b sandbox, which can't enforce hosts/);
  });

  test('isolation: "vm" runs every sandbox with its own kernel, or doesn\'t start it', async () => {
    const src = `tool Box : Remote("docker", docker: "$DOCKER")\npipeline P(s: Object) -> Result:\n  "x" |> Box.run(command: "echo hi") within s`;
    await expect(runtime(src).run("P", { s: { isolation: "vm" } })).rejects.toThrow(/isolation: "vm" needs a runtime registered with Docker/);
    expect(containers()).toEqual([]);
    writeFileSync(join(tmp, "vm"), "");
    const r = await runtime(src).run("P", { s: { isolation: "vm" } });
    expect((r.output as any).stdout).toBe("hi");
    expect(containers()).toEqual([expect.stringContaining("--runtime runsc")]);
    // A declared runtime that isn't a VM one doesn't count.
    const runc = runtime(`tool Box : Remote("docker", docker: "$DOCKER", runtime: "runc")\npipeline P(s: Object) -> Result:\n  "x" |> Box.run(command: "echo hi") within s`);
    await expect(runc.run("P", { s: { isolation: "vm" } })).rejects.toThrow(/its runtime: "runc" isn't one Halo knows does/);
  });

  test("a run's scope (a tenant's) can require a VM, and a scope inside can't turn it off", async () => {
    const src = `tool Box : Remote("docker", docker: "$DOCKER")
pipeline P(s: Object) -> Result:
  "x" |> Box.run(command: "echo out") as before
    |> Box.run(command: "echo in") within s`;
    // Checked before anything runs: Docker has no VM runtime.
    await expect(runtime(src).run("P", { s: {} }, { scope: { label: "acme", isolation: "vm" } })).rejects.toThrow(/isolation: "vm" needs a runtime registered with Docker/);
    expect(containers()).toEqual([]);
    writeFileSync(join(tmp, "vm"), "");
    const r = await runtime(src).run("P", { s: { isolation: "container" } }, { scope: { label: "acme", isolation: "vm" } });
    expect(r.status).toBe("completed");
    expect(containers().length).toBe(2);
    expect(containers().every((l) => l.includes("--runtime runsc"))).toBe(true);
    expect(r.context.meta.scope).toMatchObject({ label: "acme", isolation: "vm" });
    expect(r.context.meta.scopes![0]).toMatchObject({ isolation: "vm", within: ["acme (the run's scope)"] });
  });

  test("a run's scope rejects a pipeline that can reach a tool it can't hold, before anything runs", async () => {
    const rt = runtime(`tool Files : Workspace("$ROOT")\npipeline P() -> Result:\n  "x" |> Files.list()`);
    await expect(rt.run("P", {}, { scope: { label: "acme", files: ["src"] } })).rejects.toThrow(/acme: Files \(Workspace\) can be reached/);
    await expect(rt.run("P", {}, { scope: { bogus: true } })).rejects.toThrow(/"bogus" is not a scope field/);
  });

  test("a typo isn't a scope", async () => {
    const rt = runtime(`tool Math : Calc()\npipeline P() -> Result:\n  "x" |> Math.eval(expression: "1") within Nope`);
    await expect(rt.run("P")).rejects.toThrow(/within Nope: a scope is a record/);
  });
});

describe("Credential files", () => {
  const project = () => {
    const files = { "creds/src/app.ts": "app\n", "creds/.yarnrc.yml": "npmAuthToken: canary-yarn\n", "creds/.npmrc": "//r/:_authToken=canary-npm\n", "creds/config/.npmrc": "//r/:_authToken=canary-cfg\n", "creds/config/app.toml": "x = 1\n" };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(tmp, path, ".."), { recursive: true });
      writeFileSync(join(tmp, path), text);
    }
  };
  const LS = `"x" |> Box.run(command: "find . -type f -not -path './.halo*' | LC_ALL=C sort; cat .yarnrc.yml .npmrc config/.npmrc 2>/dev/null; true")`;

  test("a scope can't copy in a credential file the declaration leaves behind; it is refused, naming the file", async () => {
    project();
    const events: RuntimeEvent[] = [];
    const bare = runtime(`tool Box : Remote("docker", docker: "$DOCKER", root: "$ROOT", from: "creds")
policy Yarn : AllowFiles(".yarnrc.yml")
pipeline P(s: Object) -> Result:
  ${LS} within s
pipeline Q() -> Result:
  ${LS} within Yarn`, { onEvent: (e) => events.push(e) });
    await expect(bare.run("P", { s: { files: [".yarnrc.yml"] } })).rejects.toThrow(/files asks for \.yarnrc\.yml, a credential file, which Box's declaration doesn't copy in/);
    await expect(bare.run("Q")).rejects.toThrow(/Yarn: files asks for \.yarnrc\.yml, a credential file/);
    expect(events.filter((e) => e.type === "violation").map((e: any) => [e.policy, e.rule])).toEqual([["within scope", "AllowFiles"], ["within Yarn", "AllowFiles"]]);
    // A folder the declaration allows doesn't let a scope pick out the credential file in it.
    const folder = runtime(`tool Box : Remote("docker", docker: "$DOCKER", root: "$ROOT", from: "creds", files: ["config", "src"])\npipeline P(s: Object) -> Result:\n  ${LS} within s`);
    await expect(folder.run("P", { s: { files: ["config/.npmrc"] } })).rejects.toThrow(/files asks for config\/\.npmrc, a credential file/);
    expect(containers()).toEqual([]);
    // A folder in the scope still leaves credential files behind.
    const r = await folder.run("P", { s: { files: ["config"] } });
    expect((r.output as any).stdout).toBe("./config/app.toml");
  });

  test("a scope may keep a credential file the declaration names exactly in files:", async () => {
    project();
    const rt = runtime(`tool Box : Remote("docker", docker: "$DOCKER", root: "$ROOT", from: "creds", files: [".npmrc", "src"])\npipeline P(s: Object) -> Result:\n  ${LS} within s`);
    const r = await rt.run("P", { s: { files: [".npmrc"] } });
    expect((r.output as any).stdout).toBe("./.npmrc\n//r/:_authToken=canary-npm");
  });
});

describe("Silos", () => {
  test("a scoped stage gets a fresh sandbox with only its files, hosts and secrets, deleted when it ends", async () => {
    const rt = runtime(`${BOX}
policy Billing : AllowFiles("src/billing") & AllowHosts("api.stripe.com") & AllowSecrets("STRIPE_TEST_KEY")
pipeline Job() -> Result:
  "x"
    |> Box.run(command: "echo run > from-the-run.txt; find . -type f -not -path './.*' | LC_ALL=C sort") as before
    |> Box.run(command: "find . -type f -not -path './.*' | LC_ALL=C sort; echo key=$STRIPE_TEST_KEY") within Billing as inside
    |> Box.run(command: "find . -type f -not -path './.*' | LC_ALL=C sort") as after
`);
    const r = await rt.run("Job");
    const out = (k: string) => (r.context.data[k] as any).stdout;
    expect(out("before")).toBe("./README.md\n./from-the-run.txt\n./src/auth/login.ts\n./src/billing/pay.ts");
    // Not a fork of the run's sandbox: none of its files, and only the scope's from the project.
    expect(out("inside")).toBe(`./src/billing/pay.ts\nkey=[secret STRIPE_TEST_KEY]`);
    expect(out("after")).toBe(out("before"));
    const proxies = log().filter((l) => l.includes(" bun -e "));
    expect(proxies[0]).toContain('HALO_HOSTS=["registry.npmjs.org","*.stripe.com"]');
    expect(proxies[1]).toContain('HALO_HOSTS=["api.stripe.com"]');
    // The scoped container was removed when its stage ended, before the next stage ran.
    const lines = log();
    const idIn = (l: string) => l.split(" ").find((w) => /^0[0-9a-f]{32}$/.test(w));
    const scopedId = idIn(lines.find((l) => l.startsWith("exec ") && l.includes("echo key="))!);
    const runId = idIn(lines.find((l) => l.startsWith("exec ") && l.includes("from-the-run.txt"))!);
    expect(scopedId).not.toBe(runId);
    const removed = lines.indexOf(`rm --force ${scopedId}`);
    const lastStage = lines.findLastIndex((l) => l.startsWith("exec ") && l.includes(` ${runId} `));
    expect(removed).toBeGreaterThan(-1);
    expect(removed).toBeLessThan(lastStage);
  });

  test("a scope that leaves secrets out gives none", async () => {
    const rt = runtime(`${BOX}\npipeline P(s: Object) -> Result:\n  "x" |> Box.run(command: "echo key=$STRIPE_TEST_KEY") within s`);
    const r = await rt.run("P", { s: { files: ["src/billing"] } });
    expect((r.output as any).stdout).toBe("key=");
    expect(log().some((l) => l.includes("--env STRIPE_TEST_KEY"))).toBe(false);
  });

  test("each item gets its own silo; a fan-out inside forks the scoped sandbox, not the run's", async () => {
    const rt = runtime(`${BOX}
pipeline Task(area: String) -> Result:
  area
    |> Box.run(command: "echo {{area}} > mine.txt; find . -type f -not -path './.*' | LC_ALL=C sort")
    |* each(n in [1, 2]) => Box.run(command: "cat mine.txt; ls from-the-run.txt 2>&1 | head -c 0") as forks
    |> System.Value(context.data.forks)

pipeline Job(plan: Array) -> Result:
  "x"
    |> Box.run(command: "echo run > from-the-run.txt")
    |* each(t in plan) => Task(area: t.area) within t.scope as results
`);
    const plan = [
      { area: "billing", scope: { label: "billing", files: ["src/billing"] } },
      { area: "auth", scope: { label: "auth", files: ["src/auth"], hosts: [] } },
    ];
    const r = await rt.run("Job", { plan });
    expect((r.output as any[]).map((forks) => forks.map((f: any) => f.stdout))).toEqual([
      ["billing", "billing"],
      ["auth", "auth"],
    ]);
    // One trace entry for the each, with each item's scope, in item order.
    const entry = r.context.trace.at(-1)!;
    expect(entry.scopes!.map((s) => [s.label, s.files, s.sandboxes!.Box!.hosts])).toEqual([
      ["billing", ["src/billing"], ["registry.npmjs.org", "*.stripe.com"]],
      ["auth", ["src/auth"], []],
    ]);
    // hosts: [] really is no network: that silo's proxy lets nothing through.
    expect(log().filter((l) => l.includes(" bun -e ")).some((l) => l.includes("HALO_HOSTS=[]"))).toBe(true);
  });
});

describe("Budget", () => {
  // $0.05 per output token and nothing for input, and the fake bills exactly the max_tokens asked
  // for, so a call costs what Halo reserves for it: 10 tokens is $0.50.
  let calls = 0;
  const priced = (async (_u: string, init: RequestInit) => {
    calls++;
    const body = JSON.parse(String(init.body)) as { max_tokens?: number; max_completion_tokens?: number };
    const n = body.max_completion_tokens ?? body.max_tokens ?? 0;
    return Response.json({ choices: [{ message: { content: `ok ${n}` } }], usage: { prompt_tokens: 50, completion_tokens: n } });
  }) as unknown as typeof fetch;
  const config: RuntimeConfig = { fetch: priced, prices: { "openai/gpt-4o": { input: 0, output: 50_000 } } };
  const SRC = `agent M [openai/gpt-4o, max_tokens: 10]
pipeline Work(x: String) -> Result:
  x |> M.a() |> M.b() |> M.c()
pipeline Fan(x: String) -> Result:
  x |* each(i in [1, 2, 3], concurrency: 3) => M.a()
pipeline Job(x: String, s: Object) -> Result:
  x |> Work(x: x) within s
pipeline Wide(x: String, s: Object) -> Result:
  x |> Fan(x: x) within s
pipeline Each(x: String, list: Array) -> Result:
  x |* each(t in list) => M.a() within t`;

  test("a scope's budget holds across everything the stage runs, and stops it", async () => {
    calls = 0;
    const rt = runtime(SRC, config);
    // $1.20: two calls fit, and the third is cut to what's left ($0.20: 3 or 4 tokens, as floats round).
    const r = await rt.run("Job", { x: "go", s: { label: "task", budget: 1.2 } });
    expect(r.output).toMatch(/^ok [34]$/);
    expect(r.context.meta.cost).toBeLessThanOrEqual(1.2 + 1e-9);
    // $1.00: the third call has no room left, and is refused before it's sent.
    calls = 0;
    const events: RuntimeEvent[] = [];
    const strict = runtime(SRC, { ...config, onEvent: (e) => events.push(e) });
    await expect(strict.run("Job", { x: "go", s: { label: "task", budget: 1 } })).rejects.toThrow(/task: budget exceeded: spent \$1\.0000 of the scope's \$1\.00/);
    expect(calls).toBe(2);
    expect(events.find((e) => e.type === "violation")).toMatchObject({ policy: "within task", rule: "MaxSpend", phase: "budget" });
  });

  test("calls in flight in a fan-out inside the stage count against it", async () => {
    calls = 0;
    const r = await runtime(SRC, config).run("Wide", { x: "go", s: { budget: 1.2 } });
    expect(r.context.meta.cost).toBeLessThanOrEqual(1.2 + 1e-9);
    expect((r.output as string[]).sort()).toEqual(["ok 10", "ok 10", expect.stringMatching(/^ok [34]$/)]);
  });

  test("each item's scope has a budget of its own", async () => {
    const r = await runtime(SRC, config).run("Each", { x: "go", list: [{ budget: 0.6 }, { budget: 0.6 }, { budget: 0.6 }] });
    expect(r.output).toEqual(["ok 10", "ok 10", "ok 10"]);
    expect(r.context.meta.cost).toBeCloseTo(1.5);
  });

  test("a scope's budget doesn't lift an agent's MaxSpend, and a person extending the run's budget doesn't lift the scope's", async () => {
    const capped = runtime(`policy Cap : MaxSpend(0.6)\n${SRC.replace("agent M [openai/gpt-4o, max_tokens: 10]", "agent M [openai/gpt-4o, max_tokens: 10]\n  requires Cap")}`, config);
    await expect(capped.run("Job", { x: "go", s: { budget: 100 } })).rejects.toThrow(/Budget exceeded/);
    const runId = crypto.randomUUID();
    let rt: HaloRuntime;
    rt = runtime(SRC, { ...config, onEvent: (e) => e.type === "llm" && rt.extendBudget(runId, 100) });
    await expect(rt.run("Job", { x: "go", s: { label: "task", budget: 1 } }, { runId })).rejects.toThrow(/task: budget exceeded/);
  });

  test("the run's scope budget counts the whole run", async () => {
    await expect(runtime(SRC, config).run("Work", { x: "go" }, { scope: { label: "acme", budget: 1 } })).rejects.toThrow(/acme: budget exceeded/);
  });

  test("a model with no price can't run under a scope's budget", async () => {
    const rt = runtime(SRC.replaceAll("openai/gpt-4o", "openai/gpt-unknown-9"), { ...config, prices: {} });
    await expect(rt.run("Job", { x: "go", s: { label: "task", budget: 5 } })).rejects.toThrow(/task: .*price/i);
  });
});

describe("Trace and audit", () => {
  test("the effective scope is in the trace, its hash is in the chain, and meta.scopes lists nested ones", async () => {
    const rt = runtime(`${BOX}
policy Billing : AllowFiles("src/billing") & AllowHosts("api.stripe.com") & MaxSpend(0.5)
pipeline Inner(x: String) -> Result:
  x |> Box.run(command: "ls") within Billing
pipeline Job(x: String, s: Object) -> Result:
  x |> Inner(x: x) within s
`);
    const events: RuntimeEvent[] = [];
    (rt as any).config.onEvent = (e: RuntimeEvent) => events.push(e);
    const r = await rt.run("Job", { x: "go", s: { label: "tenant-task", files: ["src"], hosts: ["*.stripe.com"], secrets: [] } }, { scope: { label: "acme", secrets: ["STRIPE_TEST_KEY"] } });
    const entry = r.context.trace.at(-1)!;
    expect(entry.scopes).toEqual([
      {
        label: "tenant-task",
        source: "s",
        within: ["acme (the run's scope)"],
        files: ["src"],
        hosts: ["*.stripe.com"],
        secrets: [],
        isolation: "container",
        sandboxes: { Box: { hosts: ["*.stripe.com"], files: ["src"], secrets: [], isolation: "container" } },
      },
    ]);
    expect(verifyTrace(r.context.trace)).toBe(true);
    // Changing the recorded limits breaks the chain.
    const forged = structuredClone(r.context.trace);
    forged.at(-1)!.scopes![0]!.hosts = ["*"];
    expect(verifyTrace(forged)).toBe(false);
    forged.at(-1)!.scopeHash = undefined;
    expect(verifyTrace(forged)).toBe(false);
    // Every scope entered, nested ones too, and a scope event for each.
    expect(r.context.meta.scopes!.map((s) => [s.label, s.pipeline, s.branch, s.files, s.budget])).toEqual([
      ["tenant-task", "Job", "@1", ["src"], undefined],
      ["Billing", "Inner", "@1/@Inner:1", ["src/billing"], 0.5],
    ]);
    expect(events.filter((e) => e.type === "scope").map((e) => (e as any).scope.label)).toEqual(["tenant-task", "Billing"]);
  });

  test("a trace without scopes verifies as before", async () => {
    const r = await runtime(`tool Math : Calc()\npipeline P() -> Result:\n  "x" |> Math.eval(expression: "1+1")`).run("P");
    expect(r.context.trace.every((t) => t.scopes === undefined && t.scopeHash === undefined)).toBe(true);
    expect(verifyTrace(r.context.trace)).toBe(true);
  });
});

describe("Pausing inside a scope", () => {
  test("an approval inside a scoped stage pauses the run, and its spend before the pause still counts", async () => {
    let calls = 0;
    const priced = (async (_u: string, init: RequestInit) => {
      calls++;
      const body = JSON.parse(String(init.body)) as { max_tokens?: number; messages: Array<{ role: string }> };
      // First turn: ask for the tool; after it ran: answer.
      const answered = body.messages.some((m) => m.role === "tool");
      const message = answered ? { content: "done" } : { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "Math__eval", arguments: '{"expression":"1+1"}' } }] };
      return Response.json({ choices: [{ message }], usage: { prompt_tokens: 0, completion_tokens: body.max_tokens ?? 0 } });
    }) as unknown as typeof fetch;
    const rt = runtime(
      `policy Ask : ApproveTools("Math.eval")
tool Math : Calc()
agent A [openai/gpt-4o, max_tokens: 10, tools: auto] equips Math
  requires Ask
pipeline P(s: Object) -> Result:
  "x" |> A.go() within s`,
      { fetch: priced, prices: { "openai/gpt-4o": { input: 0, output: 50_000 } } },
    );
    const first = await rt.run("P", { s: { label: "task", budget: 0.9 } });
    expect(first.status).toBe("paused");
    expect(first.context.meta.scopeSpend).toEqual({ "@1": 0.5 });
    // $0.50 spent before the pause; the answer after it gets only the $0.40 left (8 tokens).
    const done = await rt.signal(first.runId, "approval", true);
    expect(done.status).toBe("completed");
    expect(calls).toBe(2);
    expect(done.context.meta.cost).toBeCloseTo(0.9);
    expect(done.context.meta.scopeSpend).toEqual({});
  });
});

describe("halo plan", () => {
  const info = (p: string) => (BUILTIN_PROVIDER_INFO as any)[p] ?? (LOCAL_PROVIDER_INFO as any)[p];
  const SRC = `${BOX.replace("$DOCKER", "docker").replace("$ROOT", ".")}
tool Files : Workspace(".")
policy Billing : AllowFiles("src/billing") & AllowHosts("api.stripe.com") & AllowSecrets("STRIPE_TEST_KEY") & MaxSpend(0.5)
agent Dev [openai/gpt-4o, tools: auto] equips Box
agent Planner [openai/gpt-4o]
pipeline Task(task: String) -> Result:
  task |> Dev.work() |> Box.diff()
pipeline Job(job: String) -> Result:
  job
    |> Dev.work() within Billing
    |> Planner.split() as plan
    |* each(t in context.data.plan) => Task(task: t.task) within t.scope as results
    |> Files.list() within Billing`;

  test("shows a fixed scope with what each sandbox is narrowed to, and a dynamic one with its ceiling", () => {
    const p = plan(parse(SRC), "Job", { providerInfo: info });
    const dev = p.steps.find((s) => s.at === "1")!;
    expect(dev.scope).toEqual([
      "within Billing: files src/billing; hosts api.stripe.com; secrets STRIPE_TEST_KEY; budget $0.50 for the stage",
      "  Box: hosts api.stripe.com; files src/billing; secrets STRIPE_TEST_KEY",
    ]);
    const each = p.steps.find((s) => s.at === "3")!;
    expect(each.scope).toEqual([
      "within t.scope: set at run time, and can only narrow this ceiling (more is refused):",
      "  Box: hosts registry.npmjs.org, *.stripe.com; files all of repo; secrets STRIPE_TEST_KEY",
      "  budget: counted for the stage alone, on top of each agent's MaxSpend; secrets: none unless the scope names them",
    ]);
    expect(p.steps.find((s) => s.at === "4")!.scope).toEqual([
      "within Billing: files src/billing; hosts api.stripe.com; secrets STRIPE_TEST_KEY; budget $0.50 for the stage",
      "  Files (Workspace): refused: a scope with files, hosts or isolation keeps the work in sandboxes",
    ]);
    const text = formatPlan(p);
    expect(text).toContain("within t.scope: set at run time");
    expect(text).toContain("  Box: hosts api.stripe.com; files src/billing; secrets STRIPE_TEST_KEY");
  });
});

describe("Migration", () => {
  test("lists where within names something, in files that no longer parse", () => {
    const dir = mkdtempSync(join(tmp, "mig-"));
    writeFileSync(
      join(dir, "old.halo"),
      `// within a budget
agent within [openai/gpt-4o]
pipeline P(within: String) -> Result:
  within |> A.go(within: "x", note: "within") as y`,
    );
    writeFileSync(join(dir, "new.halo"), `policy B : MaxSpend(1)\nagent A [openai/gpt-4o]\npipeline P(x: String) -> Result:\n  x |> A.go(within: x) within B as within`);
    const m = MIGRATIONS.find((x) => x.id === "within-reserved")!;
    expect(m.find(loadProject(dir))).toEqual([
      { file: "old.halo", line: 2, message: expect.stringContaining("now a keyword") },
      { file: "old.halo", line: 3, message: expect.stringContaining("now a keyword") },
      { file: "old.halo", line: 4, message: expect.stringContaining("now a keyword") },
    ]);
  });
});

describe("The example", () => {
  const file = join(import.meta.dir, "../examples/engineering/scoped-tasks.halo");
  const load = async () => new HaloRuntime({ env: {}, logger: quiet, checkpointDir: join(tmp, "cp") }).load(parse(await Bun.file(file).text()));
  const plan = (billing: object) => ({
    tasks: [
      { task: "Charge VAT on EU invoices.", scope: { label: "billing", files: ["src/billing"], hosts: ["registry.npmjs.org", "api.stripe.com"], secrets: ["STRIPE_TEST_KEY"], budget: 0.5, ...billing } },
      { task: "Show VAT on the receipt email.", scope: { label: "notifications", files: ["src/notifications"], hosts: ["registry.npmjs.org"], budget: 0.5 } },
    ],
  });

  test("each task runs in its own scope, recorded in the trace", async () => {
    const rt = (await load()).mockAll({ "Planner.split": plan({}), yield: true, "Worker.work": "done", "Reviewer.review": { ok: true }, Box: { ok: true } });
    const r = await rt.run("Job", { job: "Charge VAT" });
    expect(r.status).toBe("completed");
    const scopes = r.context.trace.find((t) => t.stage === "each")!.scopes!;
    expect(scopes.map((s) => [s.label, s.files, s.sandboxes!.Box!.secrets, s.budget])).toEqual([
      ["billing", ["src/billing"], ["STRIPE_TEST_KEY"], 0.5],
      ["notifications", ["src/notifications"], [], 0.5],
    ]);
    expect(verifyTrace(r.context.trace)).toBe(true);
  });

  test("a plan that asks for more than Box allows stops before any task runs", async () => {
    let worked = 0;
    const rt = (await load()).mockAll({ "Planner.split": plan({ hosts: ["*.com"] }), yield: true, "Worker.work": () => (worked++, "done"), Box: { ok: true } });
    await expect(rt.run("Job", { job: "Charge VAT" })).rejects.toThrow(/billing: hosts asks for \*\.com, which the code doesn't allow/);
    expect(worked).toBe(0);
  });
});
