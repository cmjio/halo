/**
 * SSH controls: which commands `run` may send (AllowCommands, DenyCommands, commands:, denyCommands:),
 * what each call leaves in the trace, a connection shared by a run (reuse: true), and the checks
 * on the arguments Halo gives ssh. Offline: ssh is a stand-in script that records its arguments,
 * runs the command with sh, and makes a real Unix socket where a shared connection would be.
 */
import { test, expect, describe, beforeAll, afterAll, beforeEach } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../src/parser/index";
import { validate } from "../src/parser/validate";
import { plan } from "../src/plan";
import { HaloRuntime, MemoryRunStore, useTool, verifyTrace, type MockRequest, type RuntimeEvent } from "../src/runtime/runtime";
import { LOCAL_PROVIDER_INFO } from "../src/runtime/providers/index";
import { assertPinned, closeRemoteSessions, controlSocketLive, remote, sshArgs, SSH_PINNED, suspendRemoteSessions } from "../src/runtime/providers/remote";
import { checkCommand, CommandRefusal, parseCommand, parsePattern, matchPattern, patternProblem, patternWarning, quoteArgv, quotesTheSameEverywhere, CommandPatternError } from "../src/runtime/command-rules";
import type { RemoteAudit, ToolCall, ToolServices } from "../src/runtime/tools";

let tmp: string;
let home: string;
let fakeSsh: string;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "halo-ssh-hardening-"));
  home = join(tmp, "home");
  mkdirSync(home);
  // A stand-in for ssh. It logs its arguments (one JSON line per call); `-O exit` removes the socket
  // (and says so); where ControlMaster=auto points at a socket that isn't there it makes one, as the
  // master would; then it runs the command in `home` with sh, as sshd would. Host "down" can't connect.
  fakeSsh = join(tmp, "fake-ssh.ts");
  writeFileSync(
    fakeSsh,
    `#!${process.execPath}
import { appendFileSync, existsSync, rmSync } from "node:fs";
import net from "node:net";
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(tmp, "ssh-log"))}, JSON.stringify(argv) + "\\n");
const opts = new Map();
for (let i = 0; i < argv.length; i++) if (argv[i] === "-o") { const [k, ...v] = argv[i + 1].split("="); if (!opts.has(k.toLowerCase())) opts.set(k.toLowerCase(), v.join("=")); }
const path = opts.get("controlpath");
const op = argv.includes("-O") ? argv[argv.indexOf("-O") + 1] : undefined;
if (op) { if (op === "exit" && path) rmSync(path, { force: true }); process.exit(0); }
if (argv.includes("down")) { console.error("ssh: connect to host down port 22: Connection refused"); process.exit(255); }
if (opts.get("controlmaster") === "auto" && path && path !== "none" && !existsSync(path)) await new Promise((r) => net.createServer().listen(path, r));
const last = argv[argv.length - 1];
const r = Bun.spawnSync(["sh", "-c", last], { cwd: ${JSON.stringify(home)}, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(r.exitCode ?? 1);
`,
  );
  chmodSync(fakeSsh, 0o755);
});
afterAll(async () => {
  await closeRemoteSessions();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => writeFileSync(join(tmp, "ssh-log"), ""));

/** Every ssh call so far: its arguments. */
const sshLog = (): string[][] =>
  readFileSync(join(tmp, "ssh-log"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
/** The remote command of each call that ran one (not `-O exit`). */
const sent = () => sshLog().filter((a) => !a.includes("-O")).map((a) => a.at(-1)!);

function makeCall(method: string, named: Record<string, unknown>, decl: Record<string | number, unknown>, runId?: string): ToolCall {
  return {
    tool: { name: "Box", provider: "Remote", args: [], namedArgs: {}, argList: [] },
    method,
    positional: [],
    named,
    config: (n) => decl[n],
    viaAgent: false,
    signal: new AbortController().signal,
    runId,
  };
}

/** Services that keep what the provider reports. */
function services(events: RemoteAudit[] = []): ToolServices {
  return { fetch: () => Promise.reject(new Error("no network")), env: {}, vectors: () => undefined, sql: () => undefined, remoteEvent: (e: RemoteAudit) => void events.push(e) } as unknown as ToolServices;
}

const ssh = (method: string, named: Record<string, unknown> = {}, decl: Record<string, unknown> = {}, runId?: string, events?: RemoteAudit[]) =>
  remote(makeCall(method, named, { 0: "deploy@build.example.com:2222", ssh: fakeSsh, root: tmp, ...decl }, runId), services(events)) as Promise<any>;

describe("command rules: reading a command", () => {
  test("one simple command, as words", () => {
    expect(parseCommand("systemctl status nginx")).toEqual({ ok: true, words: ["systemctl", "status", "nginx"] });
    expect(parseCommand("  ls   -l\t/var/log  ")).toEqual({ ok: true, words: ["ls", "-l", "/var/log"] });
    expect(parseCommand(`grep -F 'two words' "and more" a\\ b ''`)).toEqual({ ok: true, words: ["grep", "-F", "two words", "and more", "a b", ""] });
    expect(parseCommand(`echo 'a;b' "c|d" 'x$y' "e>f"`)).toEqual({ ok: true, words: ["echo", "a;b", "c|d", "x$y", "e>f"] });
    expect(parseCommand("echo a#b")).toEqual({ ok: true, words: ["echo", "a#b"] });
  });

  test("anything that is more than a word is refused, never guessed at", () => {
    const refused = [
      "ls; rm -rf /",
      "ls && id",
      "ls || id",
      "ls | sh",
      "ls &",
      "ls > /etc/passwd",
      "cat < /etc/shadow",
      "ls $(id)",
      "ls `id`",
      "ls $HOME",
      "ls ${HOME}",
      "ls *",
      "ls ?",
      "ls [a]",
      "ls {a,b}",
      "ls ~",
      "ls # comment",
      "ls\nid",
      "ls\rid",
      "ls (x)",
      "FOO=bar ls",
      "ls 'unterminated",
      'ls "unterminated',
      'ls "$HOME"',
      'ls "`id`"',
      'ls "a\\b"',
      "ls \\",
      "",
      "   ",
      "ls \u0000",
      "ls \u0007",
    ];
    for (const c of refused) expect(parseCommand(c).ok, JSON.stringify(c)).toBe(false);
  });

  test("quoting the words and reading them back gives the same words, for anything that can be sent", () => {
    // A small deterministic generator of awkward words.
    const alphabet = ["a", "b", " ", "\t", "'", '"', "\\", "$", "`", ";", "|", "&", "*", "?", "(", ")", "<", ">", "~", "#", "{", "}", "[", "]", "!", "=", "-", "/", "é", "日"];
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let n = 0; n < 500; n++) {
      const words = ["prog", ...Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => Array.from({ length: Math.floor(rnd() * 6) }, () => alphabet[Math.floor(rnd() * alphabet.length)]!).join(""))];
      const sendable = words.every(quotesTheSameEverywhere);
      const text = quoteArgv(words);
      // Single-quoted words are never read as more than one: nothing inside them is special to the parser except '.
      if (sendable) expect(parseCommand(text), JSON.stringify(words)).toEqual({ ok: true, words });
    }
  });

  test("words that fish and csh would read differently inside quotes can't be sent", () => {
    for (const w of ["it's", "a\\b", "hi!", "\\"]) expect(quotesTheSameEverywhere(w), w).toBe(false);
    for (const w of ["plain", "a b", "$HOME", "`id`", "a;b", "日本", "*"]) expect(quotesTheSameEverywhere(w), w).toBe(true);
    expect(() => checkCommand(`grep "it's"`, [{ by: "P", allow: ["grep *"] }])).toThrow(/fish, csh/);
    expect(() => checkCommand("grep a!", [{ by: "P", allow: ["grep *"] }])).toThrow(/fish, csh/);
  });
});

describe("command rules: patterns", () => {
  const words = (c: string) => (parseCommand(c) as { words: string[] }).words;
  const m = (pattern: string, command: string, prefix = false) => matchPattern(words(command), parsePattern(pattern), prefix);

  test("words match exactly; a trailing * takes any further words; ? takes exactly one", () => {
    expect(m("df -h", "df -h")).toBe(true);
    expect(m("df -h", "df -h /")).toBe(false);
    expect(m("df -h", "df")).toBe(false);
    expect(m("systemctl status *", "systemctl status")).toBe(true);
    expect(m("systemctl status *", "systemctl status nginx --no-pager")).toBe(true);
    expect(m("systemctl status *", "systemctl restart nginx")).toBe(false);
    expect(m("ls ?", "ls /tmp")).toBe(true);
    expect(m("ls ?", "ls")).toBe(false);
    expect(m("ls ?", "ls /tmp /etc")).toBe(false);
    expect(m("ls ? ?", "ls -l /tmp")).toBe(true);
    // The program must match whole: a longer name or a path isn't it.
    expect(m("ls *", "lsof -i")).toBe(false);
    expect(m("ls *", "/bin/ls")).toBe(false);
  });

  test("a quoted * or ? is the character, and a pattern is read as words", () => {
    expect(m("echo '*'", "echo '*'")).toBe(true);
    expect(m("echo '*'", "echo a")).toBe(false);
    expect(m("grep -F 'two words' *", "grep -F 'two words' file")).toBe(true);
  });

  test("a regular expression word matches one whole word, on the safe engine", () => {
    expect(m("head -n 're:\\d+' ?", "head -n 20 file")).toBe(true);
    expect(m("head -n 're:\\d+' ?", "head -n 20x file")).toBe(false);
    expect(m("head -n 're:\\d+' ?", "head -n -1 file")).toBe(false);
    // A pattern that can't be decided in time isn't a match, and a deny rule refuses on it.
    const slow = "ls 're:(a|a?)+\\1'";
    expect(patternProblem(slow)).toBeUndefined();
    expect(() => checkCommand("ls " + "a".repeat(5000) + "b", [{ by: "P", deny: [slow] }])).toThrow(CommandRefusal);
  });

  test("DenyCommands patterns match as a prefix", () => {
    expect(m("rm", "rm -rf /", true)).toBe(true);
    expect(m("systemctl restart", "systemctl restart nginx", true)).toBe(true);
    expect(m("systemctl restart", "systemctl status nginx", true)).toBe(false);
  });

  test("bad patterns are named", () => {
    for (const bad of ["", "*", "? x", "ls * more", "ls a*b", "ls $x", "ls; id", "ls 're:('", "'re:x' a", "ls 'open"]) expect(patternProblem(bad), JSON.stringify(bad)).toBeString();
    expect(() => parsePattern("*")).toThrow(CommandPatternError);
  });

  test("allow rules narrow together, deny wins, and the result is the checked words, quoted", () => {
    const allow = { by: "Tool", allow: ["echo *", "ls ?"] };
    const policy = { by: "Policy", allow: ["echo hello", "ls /tmp"] };
    expect(checkCommand("echo hello", [allow, policy])).toEqual({ argv: ["echo", "hello"], command: "'echo' 'hello'" });
    expect(checkCommand("  ls   /tmp ", [allow, policy]).command).toBe("'ls' '/tmp'");
    expect(() => checkCommand("echo other", [allow, policy])).toThrow(/Policy doesn't allow/);
    expect(() => checkCommand("echo hello", [allow, { by: "D", deny: ["echo"] }])).toThrow(/D denies/);
    expect(() => checkCommand("echo hello; id", [allow])).toThrow(/one simple command/);
    // An allow list with no patterns allows nothing.
    expect(() => checkCommand("echo hi", [{ by: "None", allow: [] }])).toThrow(/allows: no commands/);
    // An unreadable pattern at run time fails closed too.
    expect(() => checkCommand("echo hi", [{ by: "Bad", allow: ["echo $x"] }])).toThrow(/can't be read/);
    expect(() => checkCommand("echo hi", [{ by: "Bad", deny: ["echo $x"] }])).toThrow(/can't be read/);
  });

  test("programs that run other programs are warned about when an allow pattern leaves them open", () => {
    for (const p of ["find *", "sudo *", "env *", "git *", "xargs ?", "bash *", "sudo env *", "awk *"]) expect(patternWarning(p), p).toBeString();
    for (const p of ["systemctl status *", "ls *", "df -h", "find / -name core", "sudo systemctl status *", "cat ?"]) expect(patternWarning(p), p).toBeUndefined();
  });
});

describe("commands: and denyCommands: on a declaration", () => {
  test("run sends the checked words, and refuses anything else before ssh starts", async () => {
    const r = await ssh("run", { command: "  echo   hello   world " }, { commands: ["echo *", "uptime"] });
    expect(r).toMatchObject({ stdout: "hello world", exitCode: 0, command: "'echo' 'hello' 'world'" });
    expect(sent().at(-1)).toContain("'echo' 'hello' 'world'");
    const before = sshLog().length;
    for (const command of ["echo hi; touch pwned", "echo $(touch pwned)", "echo `touch pwned`", "echo hi > pwned", "echo hi | tee pwned", "rm -rf x", "echo hi\ntouch pwned", "uptime -p", "FOO=1 echo hi"]) {
      await expect(ssh("run", { command }, { commands: ["echo *", "uptime"] }), command).rejects.toMatchObject({ code: "TOOL_ARGUMENT" });
    }
    expect(sshLog().length).toBe(before);
    expect(existsSync(join(home, "pwned"))).toBe(false);
  });

  test("denyCommands: refuses a prefix, and with no commands: still insists on one simple command", async () => {
    expect(await ssh("run", { command: "echo ok" }, { denyCommands: ["rm"] })).toMatchObject({ stdout: "ok" });
    await expect(ssh("run", { command: "rm -rf /tmp/x" }, { denyCommands: ["rm"] })).rejects.toThrow(/denies `rm`/);
    await expect(ssh("run", { command: "echo ok; rm -rf x" }, { denyCommands: ["rm"] })).rejects.toThrow(/one simple command/);
    await expect(ssh("run", { command: "echo ok" }, { commands: ["echo *"], denyCommands: ["echo secret"] })).resolves.toMatchObject({ stdout: "ok" });
    await expect(ssh("run", { command: "echo secret" }, { commands: ["echo *"], denyCommands: ["echo secret"] })).rejects.toThrow(/denies/);
  });

  test("commands: [] allows nothing", async () => {
    await expect(ssh("run", { command: "echo hi" }, { commands: [] })).rejects.toThrow(/allows: no commands/);
  });

  test("env: and an odd cwd: are refused when a rule is in force: they would change what an allowed command runs", async () => {
    await expect(ssh("run", { command: "echo hi", env: { PATH: "/tmp/evil" } }, { commands: ["echo *"] })).rejects.toThrow(/env: can't be set/);
    await expect(ssh("run", { command: "echo hi", cwd: "it's" }, { commands: ["echo *"] })).rejects.toThrow(/cwd:/);
    expect(await ssh("run", { command: "echo hi", env: {} }, { commands: ["echo *"] })).toMatchObject({ stdout: "hi" });
    // Without a rule, as before.
    expect(await ssh("run", { command: 'echo "$A"', env: { A: "x" } })).toMatchObject({ stdout: "x" });
  });

  test("a pattern ssh can't be given is a configuration error", async () => {
    await expect(ssh("run", { command: "echo hi" }, { commands: ["echo $x"] })).rejects.toMatchObject({ code: "TOOL_CONFIG" });
    await expect(ssh("run", { command: "echo hi" }, { commands: [3] })).rejects.toMatchObject({ code: "TOOL_CONFIG" });
  });

  test("the rules cover every backend's run, not only SSH", async () => {
    // A rule on a sandbox is enforced the same way, and before the sandbox is started: the docker
    // here doesn't exist, so a command that got as far as starting one would fail differently.
    const call = makeCall("run", { command: "echo hi; id" }, { 0: "docker", docker: join(tmp, "no-such-docker"), commands: ["echo *"] }, "rx");
    await expect(remote(call, services())).rejects.toThrow(/one simple command/);
    await expect(remote(makeCall("run", { command: "echo hi", env: { A: "b" } }, { 0: "docker", docker: join(tmp, "no-such-docker"), denyCommands: ["rm"] }, "rx"), services())).rejects.toThrow(/env: can't be set/);
  });
});

/** A mock model that plays a script of tool calls, then answers. */
function script(...steps: unknown[]) {
  const seen: MockRequest[] = [];
  const mock = (req: MockRequest) => {
    seen.push(structuredClone({ ...req, messages: req.messages }));
    return steps[Math.min((req.step ?? 1) - 1, steps.length - 1)];
  };
  return { mock, seen };
}

function runtime(src: string, mocks: Record<string, unknown> = {}, events: RuntimeEvent[] = []) {
  const ast = parse(src);
  expect(ast.errors).toEqual([]);
  return new HaloRuntime({ env: {}, vectorPath: ":memory:", runStore: new MemoryRunStore(), logger: { log() {}, warn() {} }, onEvent: (e: RuntimeEvent) => void events.push(e) }).load(ast).mockAll(mocks);
}

const policySource = (rules: string, tool = `Remote("me@box", ssh: "${fakeSsh}")`) => `
policy LookAround : ${rules}
tool Box : ${tool}
agent Oncall [openai/gpt-4o, tools: auto]
  equips Box
  requires LookAround
pipeline Look(x: String) -> Result:
  x |> Oncall.go()
`;

describe("AllowCommands and DenyCommands: what an agent may run", () => {
  const ask = async (rules: string, command: string, extra: Record<string, unknown> = {}) => {
    const { mock, seen } = script([useTool("Box.run", { command, ...extra })], "done");
    const events: RuntimeEvent[] = [];
    const result = await runtime(policySource(rules), { "Oncall.go": mock }, events).run("Look", { x: "go" });
    return { result, answer: seen[1]!.messages!.at(-1)!.content as string, violations: result.context.meta.violations };
  };

  test("an allowed command runs as the checked words, however the model wrote it", async () => {
    const { answer, violations } = await ask(`AllowCommands(Box, "echo *", "uptime")`, "  echo   hello  ");
    expect(answer).toContain('"stdout":"hello"');
    expect(violations).toEqual([]);
    expect(sent().at(-1)).toContain("'echo' 'hello'");
  });

  test("a command that isn't allowed, or isn't one simple command, is refused, recorded, and never sent", async () => {
    for (const command of ["echo hi; touch pwned", "echo $(touch pwned)", "touch pwned", "echo hi && touch pwned", "echo hi\ntouch pwned"]) {
      const { answer, violations } = await ask(`AllowCommands(Box, "echo *")`, command);
      expect(answer, command).toMatch(/^Refused by policy "LookAround"/);
      expect(violations[0], command).toMatchObject({ policy: "LookAround", rule: "AllowCommands", phase: "tool" });
    }
    expect(sshLog()).toEqual([]);
    expect(existsSync(join(home, "pwned"))).toBe(false);
  });

  test("DenyCommands refuses a prefix; the rest of what runs is untouched", async () => {
    expect((await ask(`DenyCommands(Box, "rm", "echo secret")`, "echo fine")).answer).toContain('"stdout":"fine"');
    const refused = await ask(`DenyCommands(Box, "rm", "echo secret")`, "echo secret now");
    expect(refused.answer).toMatch(/^Refused by policy "LookAround"/);
    expect(refused.violations[0]).toMatchObject({ rule: "DenyCommands" });
  });

  test("env: is refused too, and so is any call when the rule allows no command", async () => {
    const env = await ask(`AllowCommands(Box, "echo *")`, "echo hi", { env: { LD_PRELOAD: "/tmp/x.so" } });
    expect(env.answer).toMatch(/^Refused.*env: can't be set/);
    const none = await ask(`AllowCommands(Box, "nothing")`, "echo hi");
    expect(none.answer).toMatch(/^Refused/);
  });

  test("policies and the tool's own commands: both have to allow", async () => {
    const source = `
policy Narrow : AllowCommands(Box, "echo one")
tool Box : Remote("me@box", ssh: "${fakeSsh}", commands: ["echo *"])
agent Oncall [openai/gpt-4o, tools: auto]
  equips Box
  requires Narrow
pipeline Look(x: String) -> Result:
  x |> Oncall.go()
pipeline Direct(x: String) -> Result:
  x |> Box.run(command: "echo two")
pipeline Forbidden(x: String) -> Result:
  x |> Box.run(command: "uname; id")
`;
    const { mock, seen } = script([useTool("Box.run", { command: "echo two" })], "done");
    const rt = runtime(source, { "Oncall.go": mock });
    await rt.run("Look", { x: "go" });
    expect(seen[1]!.messages!.at(-1)!.content).toMatch(/^Refused by policy "Narrow"/);
    // The pipeline's own call isn't an agent's, so Narrow doesn't apply; the tool's commands: does.
    expect(((await rt.run("Direct", { x: "go" })).output as any).stdout).toBe("two");
    await expect(rt.run("Forbidden", { x: "go" })).rejects.toThrow(/one simple command/);
  });

  test("validate and plan say what the rules are", () => {
    const src = policySource(`AllowCommands(Box, "systemctl status *", "df -h") & DenyCommands(Box, "rm")`, `Remote("ops@host", reuse: true, commands: ["uptime"], denyCommands: ["ls /etc/shadow"])`);
    const ast = parse(src);
    expect(validate(ast).filter((d) => d.severity === "error")).toEqual([]);
    const p = plan(ast, "Look", { providerInfo: (n) => LOCAL_PROVIDER_INFO[n] });
    const notes = p.steps.flatMap((s) => s.notes).join("\n");
    expect(notes).toContain('Box: Remote over SSH to host, user ops');
    expect(notes).toContain("one connection shared by the run");
    expect(notes).toContain('run sends only "uptime"');
    expect(notes).toContain('run refuses "ls /etc/shadow"');
    expect(notes).toContain('Box.run, by policy LookAround: only "systemctl status *", "df -h"');
    expect(notes).toContain('Box.run, by policy LookAround: refuses "rm"');
    expect(notes).toContain("each call is recorded in the run's trace");
  });

  test("validate catches rules that can't work", () => {
    const errors = (src: string) => validate(parse(src)).filter((d) => d.severity === "error").map((d) => d.message);
    const warns = (src: string) => validate(parse(src)).filter((d) => d.severity === "warning").map((d) => d.message);
    const base = (rules: string, decl = `Remote("h")`) => `policy P : ${rules}\ntool Box : ${decl}\ntool Sh : Bash()\nagent A [openai/gpt-4o] equips Box requires P\npipeline X(x: String) -> Result:\n  x |> A.go()`;
    expect(errors(base(`AllowCommands(Box)`)).join("\n")).toContain("needs at least one command pattern");
    expect(errors(base(`AllowCommands(Box, "ls $HOME")`)).join("\n")).toContain("$");
    expect(errors(base(`AllowCommands(Box, "* ls")`)).join("\n")).toContain("first word");
    expect(errors(base(`AllowCommands(Sh, "ls *")`)).join("\n")).toContain("command rules are for Remote tools");
    expect(errors(base(`DenyCommands(Boxx, "rm")`)).join("\n")).toContain("did you mean Box");
    expect(errors(base(`AllowCommands(Box, "ls *")`, `Remote("h", commands: ["ls $x"])`)).join("\n")).toContain("commands:");
    expect(errors(base(`AllowCommands(Box, "ls *")`, `Remote("h", commands: [1])`)).join("\n")).toContain("lists patterns in quotes");
    expect(errors(base(`AllowCommands(Box, "ls *")`, `Remote("docker", reuse: true)`)).join("\n")).toContain("reuse:");
    expect(errors(base(`AllowCommands(Box, "ls *")`, `Remote("h", reuse: "yes")`)).join("\n")).toContain("reuse: is true or false");
    expect(warns(base(`AllowCommands(Box, "find *")`)).join("\n")).toContain("runs other programs");
    expect(warns(base(`AllowCommands(Box, "ls *")`, `Remote("h", commands: ["env *"])`)).join("\n")).toContain("runs other programs");
    // Fine ones.
    expect(errors(base(`AllowCommands(Box, "systemctl status *", "df -h") & DenyCommands(Box, "rm")`))).toEqual([]);
  });
});

describe("the trace says what ran where, as whom", () => {
  test("each call to a machine is in meta.remote, in the events, and in the chain", async () => {
    mkdirSync(join(home, "notes"), { recursive: true });
    const src = `
tool Box : Remote("deploy@build.example.com:2222", ssh: "${fakeSsh}", hostKey: "SHA256:rqHBoqTqavuOg1MchxTFBTtPkCiMS3pyWA4UzaE4tn8", commands: ["echo *", "uptime"])
agent Oncall [openai/gpt-4o, tools: auto]
  equips Box
pipeline Look(x: String) -> Result:
  x |> Box.run(command: "echo from pipeline")
    |> Oncall.go()
`;
    const { mock } = script([useTool("Box.run", { command: "echo from agent" })], [useTool("Box.run", { command: "echo a; id" })], "done");
    const events: RuntimeEvent[] = [];
    const rt = runtime(src, { "Oncall.go": mock }, events);
    const result = await rt.run("Look", { x: "go" });
    const remote = result.context.meta.remote!;
    expect(remote.map((r) => [r.method, r.outcome, r.command, r.agent])).toEqual([
      ["run", "ok", "'echo' 'from' 'pipeline'", undefined],
      ["run", "ok", "'echo' 'from' 'agent'", "Oncall"],
      ["run", "refused", "echo a; id", "Oncall"],
    ]);
    expect(remote[0]).toMatchObject({
      kind: "remote",
      tool: "Box",
      host: "build.example.com",
      user: "deploy",
      port: 2222,
      hostKeyCheck: "pinned",
      hostKeys: ["SHA256:rqHBoqTqavuOg1MchxTFBTtPkCiMS3pyWA4UzaE4tn8"],
      argv: ["echo", "from", "pipeline"],
      exitCode: 0,
      stdoutBytes: 14,
      stderrBytes: 0,
    });
    // Output is kept by hash: the hash of what the command printed, not the text.
    expect(remote[0]!.stdoutSha256).toBe(new Bun.CryptoHasher("sha256").update("from pipeline\n").digest("hex"));
    expect(JSON.stringify(remote)).not.toContain("from pipeline\\n");
    expect(remote[2]).toMatchObject({ error: expect.stringContaining("one simple command") });
    expect(remote.every((r) => typeof r.startedAt === "string" && r.ms >= 0)).toBe(true);
    // Reported as events, too.
    expect(events.filter((e) => e.type === "remote").length).toBe(3);
    // And in the chain: the stage's effects include them, so a trace that was edited no longer verifies.
    expect(verifyTrace(result.context.trace)).toBe(true);
    const withEffects = result.context.trace.filter((t) => t.effectsHash);
    expect(withEffects.length).toBeGreaterThan(0);
    const edited = structuredClone(result.context.trace);
    edited[withEffects[0]!.index]!.effectsHash = "0".repeat(64);
    expect(verifyTrace(edited)).toBe(false);
  });

  test("a different command is a different effect in the chain", async () => {
    const src = (cmd: string) => `
tool Box : Remote("me@box", ssh: "${fakeSsh}")
pipeline Look(x: String) -> Result:
  x |> Box.run(command: "${cmd}")
`;
    const a = await runtime(src("echo one")).run("Look", { x: "go" });
    const b = await runtime(src("echo two")).run("Look", { x: "go" });
    const again = await runtime(src("echo one")).run("Look", { x: "go" });
    const eff = (r: typeof a) => r.context.trace.map((t) => t.effectsHash);
    expect(eff(a)).not.toEqual(eff(b));
    // The same call gives the same hash: when it started and how long it took aren't in it.
    expect(eff(a)).toEqual(eff(again));
  });

  test("every method leaves a record: transfers by path, size and sha256; failures by their error", async () => {
    const events: RemoteAudit[] = [];
    writeFileSync(join(tmp, "up.txt"), "payload");
    await ssh("write", { path: "t/w.txt", content: "abc" }, {}, undefined, events);
    await ssh("read", { path: "t/w.txt" }, {}, undefined, events);
    await ssh("list", { path: "t" }, {}, undefined, events);
    await ssh("upload", { from: "up.txt", to: "t/up.txt" }, {}, undefined, events);
    await ssh("download", { from: "t/up.txt", to: "dl/up.txt" }, {}, undefined, events);
    await ssh("read", { path: "missing.txt" }, {}, undefined, events).catch(() => {});
    await ssh("run", { command: "exit 3" }, {}, undefined, events);
    const abc = new Bun.CryptoHasher("sha256").update("abc").digest("hex");
    expect(events.map((e) => [e.method, e.outcome, e.path, e.bytes, e.sha256 && e.sha256.slice(0, 8)])).toEqual([
      ["write", "ok", "t/w.txt", 3, abc.slice(0, 8)],
      ["read", "ok", "t/w.txt", 3, abc.slice(0, 8)],
      ["list", "ok", "t", undefined, undefined],
      ["upload", "ok", "t/up.txt", 7, new Bun.CryptoHasher("sha256").update("payload").digest("hex").slice(0, 8)],
      ["download", "ok", "t/up.txt", 7, new Bun.CryptoHasher("sha256").update("payload").digest("hex").slice(0, 8)],
      ["read", "error", "missing.txt", undefined, undefined],
      ["run", "ok", undefined, undefined, undefined],
    ]);
    expect(events[4]).toMatchObject({ local: "dl/up.txt" });
    expect(events[5]!.error).toBeString();
    expect(events[6]).toMatchObject({ exitCode: 3, command: "exit 3" });
    // No user in the declaration, no user in the record: ssh's config decides, and Halo doesn't read it.
    const noUser: RemoteAudit[] = [];
    await remote(makeCall("run", { command: "true" }, { 0: "alias-host", ssh: fakeSsh }), services(noUser));
    expect(noUser[0]).toMatchObject({ host: "alias-host", hostKeyCheck: "known_hosts" });
    expect(noUser[0]!.user).toBeUndefined();
  });

  test("env values never go in the record, only their names", async () => {
    const events: RemoteAudit[] = [];
    await ssh("run", { command: 'echo "$TOKEN" >/dev/null', env: { TOKEN: "hunter2hunter2" }, cwd: "." }, {}, undefined, events);
    expect(events[0]).toMatchObject({ env: ["TOKEN"], cwd: "." });
    expect(JSON.stringify(events)).not.toContain("hunter2");
  });
});

describe("assertPinned: Halo checks the arguments it gives ssh", () => {
  const target = { user: "u", host: "h", port: 22 };
  const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBk1FqzfEaSaOw2sMCLMRc3M6tAORun7UnfSdL3H8rya";

  test("what sshArgs builds passes, with and without pins and a shared connection", () => {
    for (const opts of [{}, { strict: false }, { knownHosts: "/k/known" }, { hostKeys: [key] }, { hostKeys: ["SHA256:rqHBoqTqavuOg1MchxTFBTtPkCiMS3pyWA4UzaE4tn8"] }, { control: { path: "/tmp/halo-ssh-x/c" } }, { hostKeys: [key], control: { path: "/tmp/halo-ssh-x/c" }, controlOp: "exit" as const }]) {
      expect(() => assertPinned(sshArgs(target, opts), opts), JSON.stringify(opts)).not.toThrow();
    }
  });

  test("a missing, weakened or overridden option throws, so ssh isn't started", () => {
    const base = sshArgs(target, { hostKeys: [key] });
    const without = (opt: string) => base.filter((a, i) => !(a === opt || base[i - 1] === "-o" && a === opt));
    // Each pinned option, taken out.
    for (const o of SSH_PINNED) expect(() => assertPinned(without(o), { hostKeys: [key] }), o).toThrow(/don't match/);
    // Put in front of the pinned ones, a value ssh would keep (it keeps the first).
    expect(() => assertPinned(["-o", "ForwardAgent=yes", ...base], { hostKeys: [key] })).toThrow(/ForwardAgent/);
    expect(() => assertPinned(["-o", "StrictHostKeyChecking=no", ...base], { hostKeys: [key] })).toThrow(/StrictHostKeyChecking/);
    expect(() => assertPinned(["-o", "ControlPath=/tmp/other", ...base], { hostKeys: [key] })).toThrow(/ControlPath/);
    // A pin with no KnownHostsCommand to enforce it.
    expect(() => assertPinned(base.filter((a) => !a.startsWith("KnownHostsCommand=")), { hostKeys: [key] })).toThrow(/KnownHostsCommand|-o/);
    expect(() => assertPinned(sshArgs(target, {}), { hostKeys: [key] })).toThrow(/KnownHostsCommand/);
    // Declared strict, built lax.
    expect(() => assertPinned(sshArgs(target, { strict: false }), {})).toThrow(/StrictHostKeyChecking/);
    expect(() => assertPinned(sshArgs(target, {}), { knownHosts: "/k/known" })).toThrow(/UserKnownHostsFile/);
  });

  test("forwarding flags, a second host and a host that isn't last throw", () => {
    const base = sshArgs(target, {});
    for (const flag of ["-A", "-X", "-L", "-R", "-D", "-J", "-F", "-S", "-M", "-W", "-w"]) expect(() => assertPinned([flag, ...base], {}), flag).toThrow(new RegExp(`${flag}`));
    expect(() => assertPinned([...base, "other"], {})).toThrow(/after --/);
    expect(() => assertPinned(base.filter((a) => a !== "--"), {})).toThrow(/after --/);
  });

  test("a socket path ssh would read specially is refused", () => {
    expect(() => sshArgs(target, { control: { path: "/tmp/a b/c" } })).toThrow(/socket path/);
    expect(() => sshArgs(target, { control: { path: "/tmp/%h/c" } })).toThrow(/socket path/);
  });

  const hasSsh = Bun.which("ssh") !== null;
  // ssh -G prints the options ssh would use, without connecting.
  const sshG = (args: string[]) => {
    const file = join(tmp, "ssh_config_empty");
    writeFileSync(file, "Host *\n  ForwardAgent yes\n  ControlMaster yes\n  ControlPath /tmp/not-ours\n  ControlPersist yes\n  StrictHostKeyChecking no\n");
    const r = Bun.spawnSync(["ssh", "-F", file, "-G", ...args], { stdout: "pipe", stderr: "pipe" });
    const out: Record<string, string> = {};
    for (const line of new TextDecoder().decode(r.stdout).split("\n")) {
      const i = line.indexOf(" ");
      if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
    }
    return out;
  };

  test.skipIf(!hasSsh)("ssh reads a shared connection's options as intended, and a Host * block still can't undo the pinned ones", () => {
    const control = { path: "/tmp/halo-ssh-test/c" };
    const g = sshG(sshArgs(target, { control }));
    expect(g).toMatchObject({ controlmaster: "auto", controlpath: control.path, controlpersist: "60", forwardagent: "no", stricthostkeychecking: "true", clearallforwardings: "yes", batchmode: "yes" });
    // Without reuse: no sharing, whatever the config says.
    expect(sshG(sshArgs(target, {}))).toMatchObject({ controlmaster: "false", controlpersist: "no", forwardagent: "no" });
  });
});

describe("reuse: true shares one connection for a run, through a private socket", () => {
  const controlPath = (args: string[]) => {
    const o = args.findIndex((a) => a.startsWith("ControlPath="));
    return o < 0 ? undefined : args[o]!.slice("ControlPath=".length);
  };
  const decl = { reuse: true };

  test("calls in a run share a socket in a folder only this user can open; the run's end closes it", async () => {
    const events: RemoteAudit[] = [];
    await ssh("run", { command: "echo one" }, decl, "run-a", events);
    await ssh("run", { command: "echo two" }, decl, "run-a", events);
    await ssh("read", { path: "nothing-here" }, decl, "run-a", events).catch(() => {});
    const calls = sshLog();
    const paths = new Set(calls.map(controlPath));
    expect(paths.size).toBe(1);
    const path = [...paths][0]!;
    expect(path).toMatch(/\/halo-ssh-[0-9a-f]{16}\/c$/);
    // The socket's folder: ours, 0700.
    const dir = path.slice(0, -2);
    const st = lstatSync(dir);
    expect(st.isDirectory() && st.uid === process.getuid!() && (st.mode & 0o777) === 0o700).toBe(true);
    expect(controlSocketLive(path)).toBe(true);
    // The pinned "no sharing" options are replaced, not overridden after (ssh keeps the first value).
    for (const a of calls) {
      expect(a).toContain("ControlMaster=auto");
      expect(a).not.toContain("ControlMaster=no");
      expect(a).not.toContain("ControlPath=none");
      expect(a).toContain("ControlPersist=60");
      expect(a).toContain("ForwardAgent=no");
    }
    // The trace says which calls joined a connection that was already open.
    expect(events.map((e) => e.reused)).toEqual([false, true, true]);
    await closeRemoteSessions("run-a");
    const exits = sshLog().filter((a) => a.includes("-O"));
    expect(exits.length).toBe(1);
    expect(exits[0]).toEqual(expect.arrayContaining(["-O", "exit", `ControlPath=${path}`]));
    expect(existsSync(dir)).toBe(false);
  });

  test("two runs never share a socket, even to the same host, and one ending leaves the other's alone", async () => {
    await ssh("run", { command: "true" }, decl, "run-b");
    await ssh("run", { command: "true" }, decl, "run-c");
    const [b, c] = sshLog().map(controlPath);
    expect(b).not.toBe(c);
    await closeRemoteSessions("run-b");
    expect(existsSync(b!)).toBe(false);
    expect(controlSocketLive(c!)).toBe(true);
    await ssh("run", { command: "true" }, decl, "run-c");
    expect(sshLog().filter((a) => !a.includes("-O")).map(controlPath).at(-1)).toBe(c);
    await closeRemoteSessions("run-c");
    expect(existsSync(c!)).toBe(false);
  });

  test("two tools in one run don't share either", async () => {
    await ssh("run", { command: "true" }, decl, "run-d");
    const other = makeCall("run", { command: "true" }, { 0: "deploy@build.example.com:2222", ssh: fakeSsh, reuse: true }, "run-d");
    other.tool = { ...other.tool, name: "Other" };
    await remote(other, services());
    const [one, two] = sshLog().map(controlPath);
    expect(one).not.toBe(two);
    await closeRemoteSessions("run-d");
    expect(existsSync(one!)).toBe(false);
    expect(existsSync(two!)).toBe(false);
  });

  test("without reuse:, or without a run, every call is its own connection, as before", async () => {
    await ssh("run", { command: "true" }, {}, "run-e");
    await ssh("run", { command: "true" }, decl, undefined);
    for (const a of sshLog()) {
      expect(a).toContain("ControlMaster=no");
      expect(a).toContain("ControlPath=none");
    }
    expect(sshLog().filter((a) => a.includes("-O")).length).toBe(0);
  });

  test("a socket folder that was opened up, or a socket that isn't ours, is refused", async () => {
    await ssh("run", { command: "true" }, decl, "run-f");
    const path = controlPath(sshLog()[0]!)!;
    const dir = path.slice(0, -2);
    chmodSync(dir, 0o755);
    await expect(ssh("run", { command: "echo no" }, decl, "run-f")).rejects.toThrow(/won't use a shared connection.*open to other users/);
    chmodSync(dir, 0o700);
    // Something that isn't a socket where the socket should be.
    rmSync(path);
    writeFileSync(path, "not a socket");
    await expect(ssh("run", { command: "echo no" }, decl, "run-f")).rejects.toThrow(/isn't a socket/);
    // The refusal came before ssh was started: no command was sent.
    expect(sent().filter((c) => c.includes("echo no"))).toEqual([]);
    await closeRemoteSessions("run-f");
    expect(existsSync(dir)).toBe(false);
  });

  test("a pause closes the run's shared connection; the next call makes a new one", async () => {
    await ssh("run", { command: "true" }, decl, "run-g");
    const first = controlPath(sshLog()[0]!)!;
    await suspendRemoteSessions("run-g");
    expect(existsSync(first)).toBe(false);
    expect(sshLog().filter((a) => a.includes("-O")).length).toBe(1);
    await ssh("run", { command: "true" }, decl, "run-g");
    const second = sshLog().filter((a) => !a.includes("-O")).map(controlPath).at(-1)!;
    expect(second).not.toBe(first);
    await closeRemoteSessions("run-g");
  });

  test("a run that ends in the runtime closes its connection, and a failed call leaves no socket behind", async () => {
    const src = `
tool Box : Remote("me@box", ssh: "${fakeSsh}", reuse: true)
pipeline Look(x: String) -> Result:
  x |> Box.run(command: "echo one") |> Box.run(command: "echo two")
`;
    const result = await runtime(src).run("Look", { x: "go" });
    expect(result.status).toBe("completed");
    const calls = sshLog();
    expect(calls.filter((a) => !a.includes("-O")).length).toBe(2);
    const path = controlPath(calls[0]!)!;
    expect(calls.at(-1)).toEqual(expect.arrayContaining(["-O", "exit"]));
    expect(existsSync(path.slice(0, -2))).toBe(false);
    expect(result.context.meta.remote!.map((r) => r.reused)).toEqual([false, true]);
    const failing = `
tool Box : Remote("me@box", ssh: "${fakeSsh}", reuse: true)
pipeline Look(x: String) -> Result:
  x |> Box.run(command: "echo one") |> System.Fail("stop")
`;
    writeFileSync(join(tmp, "ssh-log"), "");
    await expect(runtime(failing).run("Look", { x: "go" })).rejects.toThrow(/stop/);
    expect(existsSync(controlPath(sshLog()[0]!)!.slice(0, -2))).toBe(false);
  });

  test("reuse: needs a machine over SSH, and a true or false", async () => {
    await expect(remote(makeCall("run", { command: "true" }, { 0: "docker", reuse: true }, "run-h"), services())).rejects.toMatchObject({ code: "TOOL_CONFIG" });
    await expect(ssh("run", { command: "true" }, { reuse: "yes" }, "run-h")).rejects.toMatchObject({ code: "TOOL_CONFIG" });
    expect(sshLog()).toEqual([]);
  });
});
