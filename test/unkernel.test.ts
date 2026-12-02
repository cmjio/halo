/**
 * Remote("unkernel"): the in-process Linux sandbox. The SDK is played by a fake whose "guest" is a
 * folder on this machine (commands run there with the host's sh), so none of this needs the package.
 * The last test boots the real thing, and is skipped when the package or JSPI isn't there.
 */

import { test, expect, describe, beforeAll, afterAll, afterEach, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backendOf, chooseSandbox, closeRemoteSessions, endRemoteBranches, remote, seedRemoteSessions, snapshotRemoteSessions } from "../src/runtime/providers/remote";
import { guardedNetwork, snapshotDir, unkernelOptions, useUnkernelSdk, type UnkernelNetBackend, type UnkernelNetEvents, type UnkernelSdk, type UnkernelVm } from "../src/runtime/providers/unkernel";
import { sandboxProblem, withSandbox } from "../src/runtime/sandbox-agents";
import { plan } from "../src/plan";
import { LOCAL_PROVIDER_INFO } from "../src/runtime/providers/index";
import { parse } from "../src/parser/index";
import type { Agent, ToolDeclaration } from "../src/parser/types";
import type { ToolCall, ToolServices } from "../src/runtime/tools";

// Each test spawns real processes (sh, tar, find): leave room for a busy machine.
setDefaultTimeout(30_000);

let tmp: string;
let cache: string;
let work: string;
let n = 0;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "halo-unkernel-"));
  cache = join(tmp, "cache");
  work = join(tmp, "work");
  mkdirSync(work);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(async () => {
  await closeRemoteSessions();
  useUnkernelSdk(undefined);
});

// ── A fake SDK: the guest is a folder, commands run in it with the host's sh ──

interface FakeKernel extends UnkernelVm {
  home: string;
  stopped: boolean;
  net?: UnkernelNetBackend;
  restoredFrom?: unknown;
}

function fakeSdk(opts: { jspi?: boolean; dns?: Record<string, string[]> } = {}) {
  const kernels: FakeKernel[] = [];
  const downloaded: string[] = [];
  const connects: { host: string; port: number; writes: Uint8Array[] }[] = [];
  const inner: UnkernelNetBackend = {
    async lookup(name) {
      const ips = opts.dns?.[name];
      if (!ips) throw Object.assign(new Error("nx"), { code: "ENOTFOUND" });
      return ips;
    },
    connect(addr, ev) {
      const rec = { ...addr, writes: [] as Uint8Array[] };
      connects.push(rec);
      queueMicrotask(() => ev.onConnect());
      return { write: (d) => void rec.writes.push(d), end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 };
    },
  };

  const aborted = () => Object.assign(new Error("exec() was aborted; the program got SIGKILL"), { code: "ABORTED" });
  const sdk: UnkernelSdk = {
    async checkSupport() {
      return opts.jspi === false ? { ok: false, problems: ["WebAssembly.Suspending is missing"] } : { ok: true, problems: [] };
    },
    async fetchDistro(name) {
      downloaded.push(name);
      return `/fake/${name}.erofs`;
    },
    directBackend: () => inner,
    encodeSnapshot: (s) => new TextEncoder().encode(JSON.stringify(s)),
    decodeSnapshot: (b) => JSON.parse(new TextDecoder().decode(b)),
    async createKernel(o) {
      const snap = o.restore as { net: boolean; files: Record<string, string> } | undefined;
      if (snap && snap.net !== !!o.net) throw new Error("snapshot: the snapshot has a network device, which this machine is not given");
      const home = join(tmp, `vm${n++}`, "home");
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "README"), "the image's own README\n");
      for (const [path, b64] of Object.entries(snap?.files ?? {})) {
        mkdirSync(join(home, path, ".."), { recursive: true });
        writeFileSync(join(home, path), Buffer.from(b64, "base64"));
      }
      if (snap) rmSync(join(home, "README"), { force: true });
      let resolveExit!: () => void;
      const exited = new Promise<void>((r) => (resolveExit = r));
      const k: FakeKernel = {
        home,
        stopped: false,
        net: o.net as UnkernelNetBackend | undefined,
        restoredFrom: snap,
        exited,
        stop() {
          k.stopped = true;
          resolveExit();
        },
        async exec(file, args = [], eo = {}) {
          if (file === "poweroff") return (k.stop(), { stdout: "", stderr: "", exitCode: 0, signal: null });
          const p = Bun.spawn([file, ...args], { cwd: home, stdin: eo.input === undefined ? "ignore" : new Blob([eo.input as string | Uint8Array<ArrayBuffer>]), stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, HOME: home } });
          const onAbort = () => p.kill(9);
          eo.signal?.addEventListener("abort", onAbort, { once: true });
          const [out, err] = await Promise.all([new Response(p.stdout).bytes(), new Response(p.stderr).bytes(), p.exited]);
          eo.signal?.removeEventListener("abort", onAbort);
          if (eo.signal?.aborted) throw aborted();
          if (eo.maxBuffer !== undefined && out.length > eo.maxBuffer) throw Object.assign(new Error(`stdout went over maxBuffer (${eo.maxBuffer} bytes)`), { code: "ENOBUFS" });
          const text = eo.encoding !== "buffer";
          return { stdout: text ? new TextDecoder().decode(out) : out, stderr: text ? new TextDecoder().decode(err) : err, exitCode: p.signalCode ? null : p.exitCode, signal: p.signalCode ? 9 : null };
        },
        async spawn(file, args) {
          // A group of its own, as the guest gives each program, so `kill -- -pid` takes its children too.
          const p = Bun.spawn([file, ...args], { cwd: home, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, HOME: home }, detached: true } as Parameters<typeof Bun.spawn>[1]) as Bun.Subprocess<"pipe", "pipe", "pipe">;
          return {
            pid: p.pid,
            stdin: new WritableStream({ write: (c) => void p.stdin.write(c), close: () => void p.stdin.end() }),
            stdout: p.stdout as ReadableStream<Uint8Array>,
            stderr: p.stderr as ReadableStream<Uint8Array>,
            kill: () => void p.kill(9),
            close: async () => void p.kill(9),
            ended: p.exited.then(() => (p.signalCode ? { type: "signal" as const, signal: 9 } : { type: "exit" as const, code: p.exitCode ?? 0 })),
          };
        },
        async snapshot() {
          const files: Record<string, string> = {};
          const walk = (dir: string, prefix: string) => {
            for (const e of readdirSync(dir, { withFileTypes: true })) {
              if (e.isDirectory()) walk(join(dir, e.name), `${prefix}${e.name}/`);
              else files[`${prefix}${e.name}`] = readFileSync(join(dir, e.name)).toString("base64");
            }
          };
          walk(home, "");
          return { net: !!o.net, files };
        },
      };
      kernels.push(k);
      return k;
    },
  };
  return { sdk, kernels, downloaded, connects, inner };
}

function makeCall(method: string, named: Record<string, unknown> = {}, decl: Record<string | number, unknown> = {}, runId = "u1", branch?: string): ToolCall {
  return { tool: { name: "Lab", provider: "Remote", args: [], namedArgs: {}, argList: [] }, method, positional: [], named, config: (k) => decl[k], viaAgent: false, signal: new AbortController().signal, runId, branch };
}
const services = (env: Record<string, string> = {}) => ({ fetch: () => Promise.reject(new Error("no network")), env: { XDG_CACHE_HOME: cache, ...env } }) as unknown as ToolServices;
const call = (method: string, named: Record<string, unknown>, decl: Record<string | number, unknown>, runId = "u1", branch?: string) => remote(makeCall(method, named, decl, runId, branch), services()) as Promise<any>;
const UK = { 0: "unkernel" };

/** A TLS ClientHello with (or without) a server name. */
function clientHello(name: string | null): Uint8Array {
  const enc = new TextEncoder();
  const ext = (() => {
    if (name === null) return new Uint8Array(0);
    const nb = enc.encode(name);
    const body = [0, nb.length + 3, 0, (nb.length >> 8) & 255, nb.length & 255, ...nb];
    return Uint8Array.from([0, 0, 0, body.length, ...body]);
  })();
  const body = Uint8Array.from([3, 3, ...new Uint8Array(32), 0, 0, 2, 0, 0x2f, 1, 0, (ext.length >> 8) & 255, ext.length & 255, ...ext]);
  const hs = Uint8Array.from([1, 0, (body.length >> 8) & 255, body.length & 255, ...body]);
  return Uint8Array.from([0x16, 3, 1, (hs.length >> 8) & 255, hs.length & 255, ...hs]);
}

describe("Remote(\"unkernel\"): declaring it", () => {
  test("it is a backend of its own, not an SSH host", () => {
    expect(backendOf("unkernel")).toBe("unkernel");
    expect(backendOf("UnKernel")).toBe("unkernel");
    expect(backendOf("unkernel.example.com")).toBe("ssh");
  });

  test("options are checked, and the ones it can't honour fail instead of being ignored", () => {
    const opts = (decl: Record<string, unknown>, hosts?: string[]) => unkernelOptions(makeCall("info", {}, { 0: "unkernel", ...decl }), hosts);
    expect(opts({})).toMatchObject({ distro: "alpine", memoryMiB: 512, network: false, startMs: 120_000 });
    expect(opts({ memory: "1g", distro: "debian" })).toMatchObject({ distro: "debian", memoryMiB: 1024 });
    expect(opts({ memory: "256m" }).memoryMiB).toBe(256);
    expect(opts({ network: true }).network).toBe(true);
    expect(opts({}, ["pypi.org"])).toMatchObject({ network: true, hosts: ["pypi.org"] });
    expect(() => opts({ image: "node:22" })).toThrow(/image: is for Docker/);
    expect(() => opts({ isolation: "vm" })).toThrow(/hypervisor/);
    expect(() => opts({ distro: "arch" })).toThrow(/"alpine" or "debian"/);
    expect(() => opts({ memory: "lots" })).toThrow(/should look like/);
    expect(() => opts({ memory: "8g" })).toThrow(/64m to 2g/);
    expect(() => opts({ network: "none" })).toThrow(/true or false/);
    expect(() => opts({ network: false }, ["pypi.org"])).toThrow(/use one or the other/);
    for (const bad of [() => opts({ image: "x" }), () => opts({ distro: "x" })]) expect(bad).toThrow(expect.objectContaining({ code: "TOOL_CONFIG" }));
  });

  test("secrets: fails closed (a snapshot holds the guest's memory), and hosts: is accepted", async () => {
    const f = fakeSdk();
    useUnkernelSdk(f.sdk);
    await expect(call("info", {}, { ...UK, secrets: ["TOKEN"] }, "s1")).rejects.toThrow(/secrets: is enforced by Docker sandboxes; an unkernel sandbox's snapshots hold all of its memory/);
    expect(f.kernels.length).toBe(0);
    expect(((await call("info", {}, { ...UK, hosts: ["pypi.org"] }, "s2")) as any).backend).toBe("unkernel");
    await expect(call("info", {}, { 0: "e2b", hosts: ["pypi.org"] }, "s3")).rejects.toThrow(/enforced by Docker and unkernel sandboxes/);
    await expect(call("info", {}, { ...UK, hosts: ["-x"] }, "s4")).rejects.toMatchObject({ code: "TOOL_CONFIG" });
    expect(f.kernels.length).toBe(1);
  });

  test("sandbox agents: sandbox: \"unkernel\" is a service, hosts are enforced, secrets are not", () => {
    const agent = (sandbox: string): Agent => ({ name: "A", modelId: "m", params: { sandbox } }) as unknown as Agent;
    const tools = new Map<string, ToolDeclaration>();
    expect(sandboxProblem(agent("unkernel"), tools)).toBeUndefined();
    const { tool } = withSandbox(agent("unkernel"), tools);
    expect(tool).toMatchObject({ name: "ASandbox", provider: "Remote", argList: [{ value: { kind: "string", value: "unkernel" } }] });
    const policies = (rule: string, ...args: string[]) => new Map([["P", { name: "P", rules: [{ name: rule, args }] }]]) as any;
    const required = { ...agent("unkernel"), requires: ["P"] } as Agent;
    expect(sandboxProblem(required, tools, policies("AllowHosts", "pypi.org"))).toBeUndefined();
    expect(sandboxProblem(required, tools, policies("AllowSecrets", "KEY"))).toMatch(/AllowSecrets is enforced by Docker sandboxes/);
  });

  test("halo plan says what it is", () => {
    const src = `tool Lab : Remote("unkernel")\npipeline P() -> Result:\n  "x" |> Lab.info()\n`;
    const p = plan(parse(src), "P", { providerInfo: (name) => LOCAL_PROVIDER_INFO[name] });
    expect(p.steps.flatMap((s) => s.notes).join("\n")).toContain("Remote: an unkernel sandbox (Linux in WebAssembly, inside Halo's process), made for the run and deleted after");
  });
});

describe("Remote(\"unkernel\"): loading the SDK", () => {
  test("without the package it says how to install it, and why not to expect it", async () => {
    useUnkernelSdk("missing");
    const e = await call("info", {}, UK, "m1").catch((x) => x);
    expect(e.code).toBe("TOOL_CONFIG");
    expect(e.message).toContain('bun add unkernel');
    expect(e.message).toContain("GPL-2.0");
  });

  test("without JSPI it fails before booting anything", async () => {
    const f = fakeSdk({ jspi: false });
    useUnkernelSdk(f.sdk);
    const e = await call("info", {}, UK, "m2").catch((x) => x);
    expect(e.code).toBe("TOOL_CONFIG");
    expect(e.message).toMatch(/needs WebAssembly JSPI.*WebAssembly\.Suspending is missing/);
    expect(f.kernels.length).toBe(0);
    expect(f.downloaded).toEqual([]);
  });
});

describe("Remote(\"unkernel\"): commands and files", () => {
  test("run, read, write, list and info", async () => {
    const f = fakeSdk();
    useUnkernelSdk(f.sdk);
    const info = await call("info", {}, UK, "c1");
    expect(info).toMatchObject({ backend: "unkernel", id: expect.stringMatching(/^uk-/) });
    expect(f.downloaded).toEqual(["alpine"]);
    // The image's own README in the home folder isn't the project's: it is gone.
    expect((await call("list", {}, UK, "c1")).entries).toEqual([]);

    const r = await call("run", { command: "echo out; echo err >&2; exit 3" }, UK, "c1");
    expect(r).toMatchObject({ stdout: "out", stderr: "err", exitCode: 3, timedOut: false });
    const nowhere = await call("run", { command: "pwd", cwd: "sub" }, UK, "c1"); // no such folder, said by the shell
    expect(nowhere.exitCode).toBeGreaterThan(0);
    expect(nowhere.stderr).toContain("sub");
    await call("write", { path: "sub/dir/a.txt", content: "héllo" }, UK, "c1");
    expect(await call("read", { path: "sub/dir/a.txt" }, UK, "c1")).toMatchObject({ content: "héllo", bytes: 6, encoding: "utf8" });
    expect((await call("run", { command: 'echo "$FOO"; pwd', env: { FOO: "a b" }, cwd: "sub/dir" }, UK, "c1")).stdout).toMatch(/^a b\n.*\/sub\/dir$/);
    expect(await call("list", { path: "sub" }, UK, "c1")).toEqual({ path: "sub", entries: [{ name: "dir", type: "dir" }] });
    expect((await call("run", { command: 'echo \'{"ok": true}\'' }, UK, "c1")).json).toEqual({ ok: true });
    await expect(call("read", { path: "missing.txt" }, UK, "c1")).rejects.toThrow(/missing\.txt/);
    expect(f.kernels.length).toBe(1);
  });

  test("a timeout stops the command and its children, and still reports what it printed", async () => {
    const f = fakeSdk();
    useUnkernelSdk(f.sdk);
    const began = Date.now();
    const r = await call("run", { command: "echo before; sleep 30 & sleep 30", timeout_ms: 1000 }, UK, "t1");
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(r).toMatchObject({ stdout: "before", timedOut: true });
    expect(r.exitCode).toBeGreaterThanOrEqual(128);
    // The sandbox is still usable.
    expect((await call("run", { command: "echo alive" }, UK, "t1")).stdout).toBe("alive");
  });

  test("a command's output is capped, and the command stopped", async () => {
    const f = fakeSdk();
    useUnkernelSdk(f.sdk);
    const r = await call("run", { command: "head -c 9500000 /dev/zero | tr '\\0' x", timeout_ms: 60_000 }, UK, "t2");
    expect(r.stderr).toContain("so the command was stopped");
    expect(r.exitCode).toBeGreaterThanOrEqual(128);
  }, 60_000);

  test("the sandbox is shut down when the run ends, and runs don't share one", async () => {
    const f = fakeSdk();
    useUnkernelSdk(f.sdk);
    await call("write", { path: "a", content: "1" }, UK, "e1");
    await call("write", { path: "b", content: "2" }, UK, "e2");
    expect(f.kernels.length).toBe(2);
    expect((await call("list", {}, UK, "e2")).entries).toEqual([{ name: "b", type: "file" }]);
    await closeRemoteSessions("e1");
    expect(f.kernels.map((k) => k.stopped)).toEqual([true, false]);
    await closeRemoteSessions();
    expect(f.kernels.every((k) => k.stopped)).toBe(true);
  });

  test("a failed boot says why and leaves nothing running", async () => {
    const f = fakeSdk();
    f.sdk.createKernel = async () => {
      throw new Error("out of memory");
    };
    useUnkernelSdk(f.sdk);
    await expect(call("info", {}, UK, "b1")).rejects.toThrow(/Lab: couldn't start an unkernel sandbox: out of memory/);
  });
});

describe("Remote(\"unkernel\"): a project in, its changes out", () => {
  test("from: copies a folder in; diff shows what changed; apply writes it back", async () => {
    const f = fakeSdk();
    useUnkernelSdk(f.sdk);
    const root = join(work, "proj1");
    mkdirSync(join(root, "proj/src"), { recursive: true });
    writeFileSync(join(root, "proj/src/calc.py"), "def add(a, b):\n    return a - b\n");
    writeFileSync(join(root, "proj/README.md"), "# demo\n");
    writeFileSync(join(root, "proj/.env"), "SECRET=1\n");
    const decl = { ...UK, from: "proj", root };
    expect((await call("run", { command: "cat src/calc.py; ls -A" }, decl, "p1")).stdout).toBe("def add(a, b):\n    return a - b\nREADME.md\nsrc");
    await call("run", { command: "sed 's/a - b/a + b/' src/calc.py > t && mv t src/calc.py && echo ok > NOTES.txt && rm README.md" }, decl, "p1");
    const d = await call("diff", {}, decl, "p1");
    expect(d.files).toEqual([
      { path: "NOTES.txt", status: "added" },
      { path: "README.md", status: "deleted" },
      { path: "src/calc.py", status: "modified" },
    ]);
    expect(d.patch).toContain("-    return a - b\n+    return a + b");
    const a = await call("apply", { to: "out" }, decl, "p1");
    expect(a).toEqual({ to: "out", written: ["out/NOTES.txt", "out/src/calc.py"], deleted: ["out/README.md"] });
    expect(readFileSync(join(root, "out/src/calc.py"), "utf8")).toContain("a + b");
    expect(readFileSync(join(root, "proj/src/calc.py"), "utf8")).toContain("a - b"); // untouched until applied
    // A credential file stays behind, so the guest never had it.
    expect(f.kernels[0]!.home).toBeTruthy();
    expect(existsSync(join(f.kernels[0]!.home, ".env"))).toBe(false);
  });

  test("files: narrows what goes in and what comes back", async () => {
    useUnkernelSdk(fakeSdk().sdk);
    const root = join(work, "proj2");
    mkdirSync(join(root, "src/billing"), { recursive: true });
    mkdirSync(join(root, "src/other"), { recursive: true });
    writeFileSync(join(root, "src/billing/a.py"), "1\n");
    writeFileSync(join(root, "src/other/b.py"), "2\n");
    const decl = { ...UK, from: ".", files: ["src/billing"], root };
    expect((await call("run", { command: "find . -type f | sort" }, decl, "p2")).stdout).toBe("./src/billing/a.py");
    await call("run", { command: "echo 3 >> src/billing/a.py; mkdir -p build && echo x > build/out" }, decl, "p2");
    const d = await call("diff", {}, decl, "p2");
    expect(d.files).toEqual([{ path: "src/billing/a.py", status: "modified" }]);
    expect(d.outside).toEqual(["build/out"]);
  });
});

describe("Remote(\"unkernel\"): the network", () => {
  const dns = { "pypi.org": ["151.101.0.223"], "files.pythonhosted.org": ["151.101.1.63"], "evil.example": ["10.0.0.5"], "other.example": ["104.16.0.1"] };

  test("without network: or hosts: the guest gets no network device at all", async () => {
    const f = fakeSdk({ dns });
    useUnkernelSdk(f.sdk);
    await call("info", {}, UK, "n1");
    expect(f.kernels[0]!.net).toBeUndefined();
  });

  test("hosts: lets names through only if allowed, and only to the addresses they resolve to", async () => {
    const f = fakeSdk({ dns });
    useUnkernelSdk(f.sdk);
    await call("info", {}, { ...UK, hosts: ["pypi.org", "*.pythonhosted.org"] }, "n2");
    const net = f.kernels[0]!.net!;
    expect(await net.lookup("pypi.org")).toEqual(["151.101.0.223"]);
    expect(await net.lookup("Files.PythonHosted.org.")).toEqual(["151.101.1.63"]);
    await expect(net.lookup("other.example")).rejects.toMatchObject({ code: "ENOTFOUND" });
    expect(f.connects).toEqual([]);

    // Connections: only to an address an allowed name resolved to, on 443, with that name in the handshake.
    const ev: UnkernelNetEvents = { onConnect() {}, onData() {}, onEnd() {}, onDrain() {}, onClose() {} };
    const closed: (Error | null)[] = [];
    const watch = { ...ev, onClose: (e: Error | null) => void closed.push(e) };
    net.connect({ host: "104.16.0.1", port: 443 }, watch); // never resolved: a raw address
    net.connect({ host: "151.101.0.223", port: 80 }, watch); // wrong port
    await Bun.sleep(1);
    expect(closed.map((e) => (e as any)?.code)).toEqual(["ECONNREFUSED", "ECONNREFUSED"]);
    expect(f.connects).toEqual([]);

    const ok = net.connect({ host: "151.101.0.223", port: 443 }, watch);
    ok.write(clientHello("pypi.org").subarray(0, 20)); // not enough to tell yet: held back
    expect(f.connects[0]!.writes).toEqual([]);
    ok.write(clientHello("pypi.org").subarray(20));
    expect(Buffer.concat(f.connects[0]!.writes).equals(Buffer.from(clientHello("pypi.org")))).toBe(true);
    ok.write(new Uint8Array([1, 2, 3])); // after that, it flows
    expect(f.connects[0]!.writes.length).toBe(2);

    // The handshake for another site on the same address is cut, and so is one with no name.
    const swapped = net.connect({ host: "151.101.0.223", port: 443 }, watch);
    swapped.write(clientHello("other.example"));
    const bare = net.connect({ host: "151.101.1.63", port: 443 }, watch);
    await net.lookup("files.pythonhosted.org");
    bare.write(clientHello(null));
    expect(closed.slice(2).map((e) => (e as any)?.code)).toEqual(["ECONNRESET", "ECONNRESET"]);
    expect(f.connects.slice(1).every((c) => c.writes.length === 0)).toBe(true); // neither handshake was passed on
  });

  test("network: true reaches the public internet, but never a private, loopback or metadata address", async () => {
    const f = fakeSdk({ dns });
    useUnkernelSdk(f.sdk);
    await call("info", {}, { ...UK, network: true }, "n3");
    const net = f.kernels[0]!.net!;
    expect(await net.lookup("other.example")).toEqual(["104.16.0.1"]);
    await expect(net.lookup("evil.example")).rejects.toMatchObject({ code: "ENOTFOUND" }); // resolves to 10.0.0.5
    for (const host of ["10.0.0.5", "127.0.0.1", "169.254.169.254", "192.168.1.1", "172.16.0.1", "100.64.0.1"]) {
      const closed: unknown[] = [];
      net.connect({ host, port: 80 }, { onConnect() {}, onData() {}, onEnd() {}, onDrain() {}, onClose: (e) => void closed.push(e) });
      await Bun.sleep(1);
      expect(closed.length, host).toBe(1);
    }
    expect(f.connects).toEqual([]);
    net.connect({ host: "104.16.0.1", port: 8080 }, { onConnect() {}, onData() {}, onEnd() {}, onDrain() {}, onClose() {} });
    expect(f.connects).toEqual([expect.objectContaining({ host: "104.16.0.1", port: 8080 })]);
  });

  test("refusals are reported to the command that caused them, once", () => {
    const f = fakeSdk({ dns });
    const g = guardedNetwork(f.inner, ["pypi.org"]);
    g.backend.lookup("evil.example").catch(() => {});
    g.backend.connect({ host: "8.8.8.8", port: 443 }, { onConnect() {}, onData() {}, onEnd() {}, onDrain() {}, onClose() {} });
    return Bun.sleep(1).then(() => {
      expect(g.blocked()).toEqual(["evil.example", "8.8.8.8 (an address, not an allowed host)"]);
      expect(g.blocked()).toEqual([]);
    });
  });

  test("what a command asked for and was refused comes back with its result", async () => {
    const f = fakeSdk({ dns });
    useUnkernelSdk(f.sdk);
    const decl = { ...UK, hosts: ["pypi.org"] };
    await call("info", {}, decl, "n4");
    const net = f.kernels[0]!.net!;
    // Stand in for the guest: a refused lookup lands between a command's start and end.
    const r = await call("run", { command: "sleep 0.3; echo done" }, decl, "n4").then(async (x) => x);
    expect(r.blocked).toBeUndefined();
    const pending = call("run", { command: "sleep 0.5; echo done" }, decl, "n4");
    await Bun.sleep(100);
    await net.lookup("other.example").catch(() => {});
    expect((await pending).blocked).toEqual(["other.example"]);
  });
});

describe("Remote(\"unkernel\"): forks, rewind and pauses", () => {
  const snapshotFiles = () => (existsSync(snapshotDir({ XDG_CACHE_HOME: cache })) ? readdirSync(snapshotDir({ XDG_CACHE_HOME: cache })) : []);

  test("each branch of a fan-out gets its own copy, and keep() carries one on", async () => {
    const f = fakeSdk();
    useUnkernelSdk(f.sdk);
    await call("write", { path: "base.txt", content: "parent" }, UK, "f1");
    for (const [branch, text] of [["1.0", "zero"], ["1.1", "one"], ["1.2", "two"]] as const) {
      await call("write", { path: "pick.txt", content: text }, UK, "f1", branch);
      expect((await call("run", { command: "cat base.txt pick.txt" }, UK, "f1", branch)).stdout).toBe(`parent${text}`);
    }
    expect(f.kernels.length).toBe(4);
    // The parent is untouched by its branches.
    expect((await call("list", {}, UK, "f1")).entries).toEqual([{ name: "base.txt", type: "file" }]);

    await endRemoteBranches("f1", ["1.0", "1.1", "1.2"]);
    expect(f.kernels.slice(1).every((k) => k.stopped)).toBe(true);
    expect(snapshotFiles().length).toBeGreaterThanOrEqual(4);

    const kept = await call("keep", { fork: 1 }, UK, "f1");
    expect(kept).toMatchObject({ fork: 1, snapshot: expect.stringMatching(/^unkernel:/) });
    expect((await call("run", { command: "cat base.txt pick.txt" }, UK, "f1")).stdout).toBe("parentone");
    await expect(call("keep", { fork: 7 }, UK, "f1")).rejects.toThrow(/fork: must be the index of a branch that used the sandbox/);

    await closeRemoteSessions("f1");
    expect(snapshotFiles()).toEqual([]); // forks are removed with the run
  });

  test("keep() with no fan-out says so instead of guessing", async () => {
    useUnkernelSdk(fakeSdk().sdk);
    await expect(call("keep", { fork: 0 }, UK, "f2")).rejects.toThrow(/has no forks to keep: a Docker or unkernel sandbox forks/);
  });

  test("a checkpoint's snapshot outlives the run, and a rewound run starts from it", async () => {
    const f = fakeSdk();
    useUnkernelSdk(f.sdk);
    await call("write", { path: "kept.txt", content: "v1" }, UK, "r1");
    const images = await snapshotRemoteSessions("r1");
    expect(images).toEqual({ Lab: expect.stringMatching(/^unkernel:/) });
    await call("write", { path: "later.txt", content: "v2" }, UK, "r1");
    await closeRemoteSessions("r1");
    expect(snapshotFiles().length).toBe(1);

    seedRemoteSessions("r2", images);
    expect((await call("list", {}, UK, "r2")).entries).toEqual([{ name: "kept.txt", type: "file" }]);
    expect(f.kernels.at(-1)!.restoredFrom).toBeTruthy();
    // Saved again only if it changed since.
    expect((await snapshotRemoteSessions("r2")).Lab).toBe(images.Lab!);
  });

  test("a snapshot that is gone, or isn't one, says so", async () => {
    useUnkernelSdk(fakeSdk().sdk);
    seedRemoteSessions("r3", { Lab: "unkernel:abcdefgh1234" });
    await expect(call("info", {}, UK, "r3")).rejects.toThrow(/snapshot unkernel:abcdefgh1234 is gone/);
    seedRemoteSessions("r4", { Lab: "unkernel:../../etc/passwd" });
    await expect(call("info", {}, UK, "r4")).rejects.toThrow(/is not an unkernel snapshot/);
  });

  test("a snapshot taken with a network starts again only with one", async () => {
    const f = fakeSdk({ dns: {} });
    useUnkernelSdk(f.sdk);
    await call("write", { path: "a", content: "1" }, { ...UK, network: true }, "r5");
    const images = await snapshotRemoteSessions("r5");
    await closeRemoteSessions("r5");
    seedRemoteSessions("r6", images);
    await expect(call("info", {}, UK, "r6")).rejects.toThrow(/couldn't start an unkernel sandbox: snapshot: the snapshot has a network device.*network setting it was saved with/);
  });
});

describe("Remote(\"auto\") and unkernel", () => {
  const down = "/nonexistent/halo-docker";

  test("it is the last resort: after Docker, E2B and Daytona, and only if a caller offers it", async () => {
    const yes = async () => true;
    expect(await chooseSandbox({ docker: down, env: {}, unkernel: yes })).toBe("unkernel");
    expect(await chooseSandbox({ docker: down, env: { E2B_API_KEY: "k" }, unkernel: yes })).toBe("e2b");
    expect(await chooseSandbox({ docker: down, env: { DAYTONA_API_KEY: "k" }, unkernel: yes })).toBe("daytona");
    expect(await chooseSandbox({ docker: down, env: {}, unkernel: async () => false })).toBeUndefined();
    expect(await chooseSandbox({ docker: down, env: {} })).toBeUndefined();
  });

  test("with nothing else, and the package usable, auto runs on unkernel", async () => {
    const f = fakeSdk();
    useUnkernelSdk(f.sdk);
    expect(await call("info", {}, { 0: "auto", docker: down }, "a1")).toMatchObject({ backend: "unkernel" });
  });

  test("without the package, or with a declaration it can't honour, auto still explains what's missing", async () => {
    useUnkernelSdk("missing");
    await expect(call("info", {}, { 0: "auto", docker: down }, "a2")).rejects.toThrow(/found no sandbox.*unkernel package isn't installed/);
    const f = fakeSdk();
    useUnkernelSdk(f.sdk);
    for (const [name, extra] of [["image", { image: "node:22" }], ["secrets", { secrets: ["K"] }], ["isolation", { isolation: "vm" }]] as const) {
      const e = await call("info", {}, { 0: "auto", docker: down, ...extra }, `a-${name}`).catch((x) => x);
      expect(e.message, name).toMatch(/found no sandbox/);
      expect(e.message, name).not.toMatch(/unkernel package/);
    }
    expect(f.kernels.length).toBe(0);
  });

  test("a run never switches backend halfway", async () => {
    const f = fakeSdk();
    useUnkernelSdk(f.sdk);
    await call("info", {}, { 0: "auto", docker: down }, "a3");
    useUnkernelSdk("missing");
    expect(await call("info", {}, { 0: "auto", docker: down }, "a3")).toMatchObject({ backend: "unkernel" });
  });
});

// ── The real thing ──

const hasPackage = (() => {
  try {
    Bun.resolveSync("unkernel", import.meta.dir);
    return true;
  } catch {
    return false;
  }
})();
const hasJspi = typeof (WebAssembly as unknown as { Suspending?: unknown }).Suspending === "function";

describe.skipIf(!hasPackage || !hasJspi)("the real unkernel (skipped without the package or JSPI)", () => {
  test("boots Alpine, runs commands, copies a project, keeps hosts: closed and forks", async () => {
    useUnkernelSdk(undefined);
    const root = join(work, "real");
    mkdirSync(join(root, "proj"), { recursive: true });
    writeFileSync(join(root, "proj/a.txt"), "one\n");
    const decl = { ...UK, from: "proj", root, memory: "256m" };
    const run = (command: string, runId = "real1", d: Record<string | number, unknown> = decl, branch?: string) => call("run", { command, timeout_ms: 60_000 }, d, runId, branch);

    expect((await run("uname -m")).stdout).toBe("aarch64");
    expect((await run("cat a.txt; ls -A")).stdout).toBe("one\na.txt");
    await call("write", { path: "b/c.txt", content: "two" }, decl, "real1");
    expect((await call("read", { path: "b/c.txt" }, decl, "real1")).content).toBe("two");
    const d = await call("diff", {}, decl, "real1");
    expect(d.files).toEqual([{ path: "b/c.txt", status: "added" }]);
    const timed = await call("run", { command: "echo before; while :; do :; done", timeout_ms: 2000 }, decl, "real1");
    expect(timed).toMatchObject({ stdout: "before", timedOut: true });
    expect((await run("echo still here")).stdout).toBe("still here");

    // hosts: nothing goes out for a name that isn't allowed, and the refusal is reported.
    const hosts = { ...UK, hosts: ["example.com"], memory: "256m" };
    const blocked = await run("wget -T 5 -qO- https://other.example.org 2>&1 | head -c 100", "real2", hosts);
    expect(blocked.stdout).toContain("bad address");
    expect(blocked.blocked).toEqual(["other.example.org"]);

    // A fork is a copy: changes in one branch don't reach the other.
    await run("echo base > base.txt", "real3", { ...UK, memory: "256m" });
    const plain = { ...UK, memory: "256m" };
    await run("echo zero > pick.txt", "real3", plain, "1.0");
    await run("echo one > pick.txt", "real3", plain, "1.1");
    expect((await run("cat base.txt pick.txt", "real3", plain, "1.0")).stdout).toBe("base\nzero");
    expect((await run("cat base.txt pick.txt", "real3", plain, "1.1")).stdout).toBe("base\none");
    expect((await run("ls", "real3", plain)).stdout).toBe("base.txt");
    await closeRemoteSessions("real3");
  }, 240_000);
});
