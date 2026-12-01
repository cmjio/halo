/**
 * Remote("unkernel"): a Linux sandbox that runs inside Halo's own process.
 *
 * unkernel (https://github.com/pithings/unkernel) is a real Linux kernel compiled to WebAssembly, with
 * an aarch64 Alpine or Debian on top. It needs no Docker, account or root, and boots in about half a
 * second. The guest runs on this process's thread, as wasm: nothing of this machine's kernel is
 * shared with it, and what it can do is what the host gives it (files: none; network: only what this
 * file lets through).
 *
 *   - The SDK is an optional peer dependency, loaded with import() when a sandbox starts (its Linux
 *     kernel is GPL-2.0, so Halo never ships or requires it).
 *   - A command runs as `sh -c` on pipes. stdout and stderr are read as they come, so a command that
 *     times out still reports what it printed. The guest is a single CPU, JIT-assisted
 *     emulation: it is far slower than native for CPU-bound work.
 *   - network: false (the default) gives the guest no network device at all. network: true reaches the
 *     public internet through this machine's sockets, never a private, loopback or link-local address.
 *     hosts: reaches only those names, on port 443, and only with a TLS server name that matches.
 *   - A snapshot is the guest's memory, saved to a file; any number of sandboxes can start from it.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HaloError, TimeoutError } from "../errors.js";
import { shellQuote as q } from "../shell.js";
import { hostAllowed, prelude, privateAddress, tlsServerName } from "./sandbox-kit.js";
import type { ToolCall } from "../tools.js";
import type { ExecOptions, ExecResult, Machine } from "./remote.js";

// ── The SDK, as far as Halo uses it ──
// Declared here rather than imported, so Halo type-checks and runs without the package.

export interface UnkernelNetConnection {
  write(data: Uint8Array): void;
  end(): void;
  destroy(): void;
  pause(): void;
  resume(): void;
  readonly buffered: number;
}

export interface UnkernelNetEvents {
  onConnect(): void;
  onData(data: Uint8Array): void;
  onEnd(): void;
  onDrain(): void;
  onClose(error: Error | null): void;
}

export interface UnkernelNetBackend {
  connect(addr: { host: string; port: number }, ev: UnkernelNetEvents): UnkernelNetConnection;
  lookup(name: string): Promise<string[]>;
  close?(): void;
}

export interface UnkernelProcess {
  readonly pid: number;
  readonly stdin: WritableStream<Uint8Array | string>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  kill(signal?: string): void;
  close(): Promise<void>;
  readonly ended: Promise<{ type: "exit"; code: number } | { type: "signal"; signal: number; coreDumped?: boolean }>;
}

export interface UnkernelVm {
  exec(file: string, args?: string[], opts?: { input?: Uint8Array | string; encoding?: "utf8" | "buffer"; maxBuffer?: number; signal?: AbortSignal; user?: string | number; cwd?: string; env?: Record<string, string> }): Promise<{ stdout: string | Uint8Array; stderr: string | Uint8Array; exitCode: number | null; signal: number | null }>;
  spawn(file: string, args: string[], opts: { pty: false; cwd?: string; env?: Record<string, string> }): Promise<UnkernelProcess>;
  snapshot(): Promise<unknown>;
  stop(): void;
  readonly exited: Promise<unknown>;
}

export interface UnkernelSdk {
  createKernel(opts: Record<string, unknown>): Promise<UnkernelVm>;
  fetchDistro(name: string): Promise<string>;
  checkSupport(): Promise<{ ok: boolean; problems: string[] }>;
  directBackend(): UnkernelNetBackend;
  encodeSnapshot(snapshot: unknown): Uint8Array;
  decodeSnapshot(bytes: Uint8Array): unknown;
}

const PACKAGE = "unkernel";

/** How to get the SDK, said wherever it is missing. */
export const INSTALL_HINT = `install it next to Halo with "bun add unkernel" (or "bun add -g unkernel" for a global Halo). It is an optional package that Halo never installs for you: its Linux kernel is GPL-2.0`;

let injected: UnkernelSdk | "missing" | undefined;
let loaded: Promise<UnkernelSdk> | undefined;
let supported: Promise<{ ok: boolean; problems: string[] }> | undefined;

/** For tests: use this SDK (or, with "missing", behave as if the package isn't installed) instead of importing it. */
export function useUnkernelSdk(sdk: UnkernelSdk | "missing" | undefined): void {
  injected = sdk;
  loaded = undefined;
  supported = undefined;
}

const notFound = (e: unknown) => /Cannot find (module|package)|ERR_MODULE_NOT_FOUND|Cannot resolve|not found/i.test(`${(e as { code?: string })?.code ?? ""} ${(e as Error)?.message ?? e}`);

async function importSdk(): Promise<UnkernelSdk> {
  // A variable, so neither the type checker nor a bundler goes looking for a package that is optional.
  const name = PACKAGE;
  let mod: unknown;
  try {
    mod = await import(name);
  } catch (first) {
    if (!notFound(first)) throw first;
    // Halo installed globally, unkernel in the project: look there too.
    try {
      mod = await import(Bun.resolveSync(name, process.cwd()));
    } catch {
      throw first;
    }
  }
  const sdk = mod as Partial<UnkernelSdk>;
  for (const fn of ["createKernel", "fetchDistro", "checkSupport", "directBackend", "encodeSnapshot", "decodeSnapshot"] as const) {
    if (typeof sdk[fn] !== "function") throw new Error(`the installed unkernel package has no ${fn}(); it is not a version Halo works with (^0.3)`);
  }
  return sdk as UnkernelSdk;
}

/** The unkernel package, or an error that says how to install it. */
export function loadUnkernel(): Promise<UnkernelSdk> {
  if (injected === "missing") return Promise.reject(new HaloError(`Remote("unkernel") needs the unkernel package: ${INSTALL_HINT}`, { code: "TOOL_CONFIG" }));
  if (injected) return Promise.resolve(injected);
  loaded ??= importSdk().catch((e) => {
    loaded = undefined;
    throw new HaloError(notFound(e) ? `Remote("unkernel") needs the unkernel package: ${INSTALL_HINT}` : `Remote("unkernel"): couldn't load the unkernel package: ${(e as Error).message ?? e}`, { code: "TOOL_CONFIG" });
  });
  return loaded;
}

/** Whether the package is installed and this runtime can run it (JSPI), checked once per process. For `Remote("auto")`. */
export async function unkernelUsable(): Promise<boolean> {
  try {
    const sdk = await loadUnkernel();
    supported ??= sdk.checkSupport();
    return (await supported).ok;
  } catch {
    return false;
  }
}

async function requireSupport(sdk: UnkernelSdk, tool: string): Promise<void> {
  supported ??= sdk.checkSupport();
  const r = await supported;
  if (!r.ok) {
    throw new HaloError(
      `Tool "${tool}": Remote("unkernel") needs WebAssembly JSPI (JavaScript Promise Integration), and this runtime doesn't have a working one: ${r.problems.join("; ") || "unsupported"}. Use a current Bun (1.4 or newer), or Remote("docker") instead`,
      { code: "TOOL_CONFIG" },
    );
  }
}

// ── Declaration options ──

export type UnkernelDistro = "alpine" | "debian";

export interface UnkernelOptions {
  distro: UnkernelDistro;
  memoryMiB: number;
  /** Whether the guest gets a network at all. */
  network: boolean;
  /** With a network: the only names it may reach (undefined: any public address). */
  hosts?: string[];
  startMs: number;
}

const configError = (call: ToolCall, message: string) => new HaloError(`Tool "${call.tool.name}": ${message}`, { code: "TOOL_CONFIG" });

/** Read and check a `Remote("unkernel", ...)` declaration. `hosts` is already checked by the caller. */
export function unkernelOptions(call: ToolCall, hosts: string[] | undefined): UnkernelOptions {
  if (call.config("image") !== undefined) throw configError(call, `image: is for Docker. unkernel boots Alpine or Debian (distro:), not a container image; use Remote("docker", image: ...) for one`);
  if (call.config("isolation") === "vm") throw configError(call, `isolation: "vm" asks for a hypervisor, and unkernel is a WebAssembly sandbox inside Halo's process; use Remote("e2b"), Remote("daytona") or Docker with gVisor or Kata`);
  const distro = call.config("distro") ?? "alpine";
  if (distro !== "alpine" && distro !== "debian") throw configError(call, `distro: is "alpine" or "debian", not ${JSON.stringify(distro)}`);

  const raw = call.config("memory");
  let memoryMiB = 512;
  if (raw !== undefined && raw !== null) {
    const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i.exec(String(raw).trim());
    if (!m) throw configError(call, `memory: "${raw}" should look like "512m" or "1g"`);
    const unit = m[2]!.toLowerCase();
    memoryMiB = Math.round(Number(m[1]) * (unit === "g" ? 1024 : unit === "k" ? 1 / 1024 : 1));
    if (memoryMiB < 64 || memoryMiB > 2048) throw configError(call, `memory: ${raw} is outside what an unkernel sandbox takes (64m to 2g)`);
  }

  const net = call.config("network");
  if (net !== undefined && net !== true && net !== false) throw configError(call, `network: is true or false, not ${JSON.stringify(net)}`);
  if (hosts && net === false) throw configError(call, `hosts: lets the sandbox reach those hosts, and network: false cuts it off from all of them; use one or the other`);

  const start = Number(call.config("start_timeout_ms") ?? 120_000);
  if (!Number.isFinite(start) || start < 1_000 || start > 1_800_000) throw configError(call, `start_timeout_ms: should be between 1000 and 1800000`);
  return { distro, memoryMiB, network: hosts ? true : net === true, hosts, startMs: Math.trunc(start) };
}

// ── The network ──

const refusal = (code: string, message: string) => Object.assign(new Error(message), { code });

/**
 * A network for the guest that goes only where it may. Built on the SDK's own backend (the host's
 * sockets), but every name and every connection is checked first:
 *
 *   - a name resolves only if `hosts` allows it (when there are hosts), and only to public addresses;
 *   - a connection goes only to a public address, and with `hosts`, only to an address one of the
 *     allowed names resolved to, on port 443, whose TLS server name is a name that resolved to it.
 *
 * So raw addresses, other ports, and a TLS handshake for another site are refused, and the refusals
 * are listed by blocked() so a command's result can say so. The guest has no UDP (the SDK gives it
 * none beyond DHCP and DNS, which stay inside the stack) and no way to name a resolver of its own.
 */
export function guardedNetwork(inner: UnkernelNetBackend, hosts?: string[]): { backend: UnkernelNetBackend; blocked(): string[] } {
  const resolved = new Map<string, Set<string>>();
  let refused = new Set<string>();
  const refuse = (what: string) => {
    if (refused.size < 50) refused.add(what);
  };

  const backend: UnkernelNetBackend = {
    async lookup(name) {
      const n = name.toLowerCase().replace(/\.$/, "");
      if (hosts && !hostAllowed(n, hosts)) {
        refuse(n);
        throw refusal("ENOTFOUND", `${n} is not an allowed host`);
      }
      const ips = await inner.lookup(n);
      if (ips.some((ip) => privateAddress(ip))) {
        refuse(`${n} (resolves to a private address)`);
        throw refusal("ENOTFOUND", `${n} resolves to a private address`);
      }
      if (hosts) for (const ip of ips) resolved.set(ip, (resolved.get(ip) ?? new Set()).add(n));
      return ips;
    },

    connect(addr, ev) {
      const dead = (what: string): UnkernelNetConnection => {
        refuse(what);
        queueMicrotask(() => ev.onClose(refusal("ECONNREFUSED", `${what} is not allowed`)));
        return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 };
      };
      if (privateAddress(addr.host)) return dead(`${addr.host} (a private address)`);
      if (!hosts) return inner.connect(addr, ev);
      if (addr.port !== 443) return dead(`${addr.host}:${addr.port} (hosts: allows port 443 only)`);
      const names = resolved.get(addr.host);
      if (!names) return dead(`${addr.host} (an address, not an allowed host)`);

      // Connected, but nothing the guest sends goes out until its TLS server name checks out.
      let open = true;
      const conn = inner.connect(addr, {
        onConnect: () => open && ev.onConnect(),
        onData: (d) => open && ev.onData(d),
        onEnd: () => open && ev.onEnd(),
        onDrain: () => open && ev.onDrain(),
        onClose: (e) => open && ((open = false), ev.onClose(e)),
      });
      let hello: Uint8Array = new Uint8Array(0);
      let verified = false;
      const stop = (what: string) => {
        if (!open) return;
        open = false;
        refuse(what);
        conn.destroy();
        ev.onClose(refusal("ECONNRESET", `${what} is not an allowed host`));
      };
      return {
        write(data) {
          if (!open) return;
          if (verified) return conn.write(data);
          const next = new Uint8Array(hello.length + data.length);
          next.set(hello);
          next.set(data, hello.length);
          hello = next;
          const name = tlsServerName(hello);
          if (name === undefined) return;
          if (name === null) return stop(`${addr.host} (no TLS server name)`);
          if (!names.has(name.toLowerCase().replace(/\.$/, ""))) return stop(name.toLowerCase());
          verified = true;
          conn.write(hello);
          hello = new Uint8Array(0);
        },
        end() {
          if (verified) conn.end();
          else if (open) ((open = false), conn.destroy(), ev.onClose(null));
        },
        destroy: () => ((open = false), conn.destroy()),
        pause: () => conn.pause(),
        resume: () => conn.resume(),
        get buffered() {
          return conn.buffered;
        },
      };
    },

    close: () => inner.close?.(),
  };
  return {
    backend,
    blocked() {
      const out = [...refused];
      refused = new Set();
      return out;
    },
  };
}

// ── Snapshots, kept as files ──

/** Where snapshots live: `<cache>/halo/unkernel-snapshots`. */
export function snapshotDir(env: Record<string, string | undefined> = process.env): string {
  return join(env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache"), "halo", "unkernel-snapshots");
}

const REF = /^unkernel:([a-z0-9]{8,40})$/;
const files = new Map<string, string>();

function snapshotFile(dir: string, ref: string): string {
  const id = REF.exec(ref)?.[1];
  if (!id) throw new HaloError(`"${ref}" is not an unkernel snapshot`, { code: "TOOL_FAILED" });
  return join(dir, `${id}.snap`);
}

/** Delete snapshot files this process made (forks and saves nothing needs again). */
export function removeSnapshots(refs: string[]): void {
  for (const ref of refs) {
    const file = files.get(ref);
    files.delete(ref);
    if (file) rmSync(file, { force: true });
  }
}

// ── The machine ──

export interface UnkernelStart extends UnkernelOptions {
  tool: string;
  /** Where snapshots are saved and read. */
  dir: string;
  /** A snapshot (a ref this machine's snapshot() returned) to start from, instead of a fresh boot. */
  from?: string;
  /** Called with each snapshot made, so the caller can remove it when the run ends. */
  onSnapshot?(ref: string): void;
}

/** Output of one command beyond this is cut and the command stopped. */
const MAX_CAPTURE = 8 * 1024 * 1024;

const decode = (b: Uint8Array) => new TextDecoder().decode(b);

/** `p`, or undefined if it hasn't settled in `ms`. */
function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((r) => {
    timer = setTimeout(() => r(undefined), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Read a stream into memory; past `limit` bytes it stops and calls `onOver`. */
function drain(stream: ReadableStream<Uint8Array>, limit: number, onOver: () => void) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  let over = false;
  const reader = stream.getReader();
  const done = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        size += value.length;
        if (size > limit) {
          over = true;
          onOver();
          void reader.cancel().catch(() => {});
          return;
        }
        chunks.push(value);
      }
    } catch {}
  })();
  return {
    done,
    over: () => over,
    text: () => {
      const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let at = 0;
      for (const c of chunks) (out.set(c, at), (at += c.length));
      return decode(out);
    },
  };
}

/** What the SDK says when it gave up on a call, by its error code. */
const codeOf = (e: unknown) => (e as { code?: string })?.code;

export async function unkernelMachine(start: UnkernelStart, signal: AbortSignal): Promise<Machine> {
  const { tool } = start;
  const fail = (message: string) => new HaloError(`${tool}: ${message}`, { code: "TOOL_FAILED" });
  const sdk = await loadUnkernel();
  await requireSupport(sdk, tool);

  const net = start.network ? guardedNetwork(sdk.directBackend(), start.hosts) : undefined;
  let vm: UnkernelVm | undefined;
  let abandoned = false;
  const booting = (async () => {
    const distro = await sdk.fetchDistro(start.distro);
    let restore: unknown;
    if (start.from) {
      const file = snapshotFile(start.dir, start.from);
      if (!existsSync(file)) throw fail(`the sandbox's snapshot ${start.from} is gone (looked for ${file}); unkernel snapshots are files, and something removed it`);
      restore = sdk.decodeSnapshot(new Uint8Array(readFileSync(file)));
    }
    const made = await sdk.createKernel({ distro, memoryMiB: start.memoryMiB, ...(net ? { net: net.backend } : {}), ...(restore ? { restore } : {}) });
    if (abandoned) made.stop();
    return made;
  })();
  const deadline = new Promise<never>((_, reject) => {
    const t = setTimeout(() => reject(new TimeoutError(`${tool}: the unkernel sandbox didn't start within ${start.startMs} ms (the first start downloads the ${start.distro} image)`)), start.startMs);
    booting.then(() => clearTimeout(t), () => clearTimeout(t));
    signal.addEventListener("abort", () => (clearTimeout(t), reject(new TimeoutError(`${tool}: starting the unkernel sandbox took too long`))), { once: true });
  });
  try {
    vm = await Promise.race([booting, deadline]);
  } catch (e) {
    abandoned = true;
    booting.then((v) => v.stop(), () => {});
    net?.backend.close?.();
    if (e instanceof HaloError || e instanceof TimeoutError) throw e;
    const why = (e as Error)?.message ?? String(e);
    throw fail(`couldn't start an unkernel sandbox: ${why}${start.from ? " (a snapshot starts again only with the network setting it was saved with)" : ""}`);
  }
  const kernel = vm;

  const withBlocked = () => {
    const blocked = net?.blocked() ?? [];
    return blocked.length ? { blocked } : {};
  };

  /** Run a script as the guest's default user, on pipes. */
  async function runScript(script: string, opts: { timeoutMs: number; signal: AbortSignal }): Promise<ExecResult> {
    const proc = await kernel.spawn("sh", ["-c", script], { pty: false });
    void proc.stdin.getWriter().close().catch(() => {});
    let timedOut = false;
    let stopped = false;
    let killed!: () => void;
    const wasKilled = new Promise<void>((r) => (killed = r));
    const kill = () => {
      killed();
      // The program leads its own session and process group: take the whole group, background jobs too.
      void kernel.exec("sh", ["-c", `kill -9 -- -${proc.pid} 2>/dev/null; kill -9 ${proc.pid} 2>/dev/null; true`], { signal: AbortSignal.timeout(10_000) }).catch(() => proc.kill("KILL"));
    };
    const over = () => ((stopped = true), kill());
    const out = drain(proc.stdout, MAX_CAPTURE, over);
    const err = drain(proc.stderr, MAX_CAPTURE, over);
    const timer = setTimeout(() => ((timedOut = true), kill()), opts.timeoutMs);
    if (opts.signal.aborted) kill();
    else opts.signal.addEventListener("abort", kill, { once: true });
    try {
      // Once it has been killed, don't wait long for output that may never end.
      await Promise.race([Promise.all([out.done, err.done]), wasKilled.then(() => Bun.sleep(3_000))]);
      const end = timedOut || stopped || opts.signal.aborted ? await within(proc.ended, 5_000) : await proc.ended;
      const exitCode = end?.type === "exit" ? end.code : end?.type === "signal" ? 128 + end.signal : -1;
      let stderr = err.text();
      if (stopped) stderr += `\n… output went over ${MAX_CAPTURE} bytes, so the command was stopped`;
      return { stdout: out.text(), stderr, exitCode, timedOut, ...withBlocked() };
    } finally {
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", kill);
      void proc.close().catch(() => {});
    }
  }

  if (!start.from) {
    // The image's home folder starts with a README of its own; it isn't part of anyone's project.
    const r = await runScript("rm -f README", { timeoutMs: 60_000, signal }).catch((e) => ({ exitCode: -1, stderr: (e as Error).message, stdout: "", timedOut: false }) as ExecResult);
    if (r.exitCode !== 0) {
      kernel.stop();
      throw fail(`the unkernel sandbox booted but can't run commands: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
    }
  }

  const id = `uk-${Math.random().toString(36).slice(2, 8)}`;
  let closed: Promise<void> | undefined;
  const timeoutSignal = (sig: AbortSignal, ms?: number) => (ms ? AbortSignal.any([sig, AbortSignal.timeout(ms)]) : sig);

  return {
    backend: "unkernel",
    id,
    async exec(command: string, opts: ExecOptions) {
      return runScript(prelude(opts.cwd, opts.env) + command, { timeoutMs: opts.timeoutMs, signal: opts.signal });
    },
    async read(path, sig, o) {
      const max = o?.maxBytes ?? 64 * 1024 * 1024;
      try {
        const r = await kernel.exec("cat", ["--", path], { encoding: "buffer", maxBuffer: max, signal: timeoutSignal(sig, o?.timeoutMs) });
        if (r.exitCode !== 0) throw fail(decode(r.stderr as Uint8Array).trim() || `can't read ${path}`);
        return r.stdout as Uint8Array;
      } catch (e) {
        if (codeOf(e) === "ENOBUFS") throw fail(`${path} is over ${max} bytes`);
        if (codeOf(e) === "ABORTED" && !sig.aborted) throw new TimeoutError(`${tool}: reading ${path} took longer than ${o?.timeoutMs} ms`);
        throw e;
      }
    },
    async write(path, bytes, sig, o) {
      const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) || "/" : "";
      const script = `${dir ? `mkdir -p -- ${q(dir)} && ` : ""}cat > ${q(path)}`;
      try {
        const r = await kernel.exec("sh", ["-c", script], { input: bytes, signal: timeoutSignal(sig, o?.timeoutMs) });
        if (r.exitCode !== 0) throw fail(String(r.stderr).trim() || `can't write ${path}`);
      } catch (e) {
        if (codeOf(e) === "ABORTED" && !sig.aborted) throw new TimeoutError(`${tool}: writing ${path} took longer than ${o?.timeoutMs} ms`);
        throw e;
      }
    },
    async snapshot() {
      let bytes: Uint8Array;
      try {
        bytes = sdk.encodeSnapshot(await kernel.snapshot());
      } catch (e) {
        throw fail(`couldn't snapshot the sandbox: ${(e as Error).message ?? e}`);
      }
      const ref = `unkernel:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
      const file = snapshotFile(start.dir, ref);
      mkdirSync(start.dir, { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.part`, bytes, { mode: 0o600 });
      renameSync(`${file}.part`, file);
      files.set(ref, file);
      start.onSnapshot?.(ref);
      return ref;
    },
    close() {
      // poweroff is the guest's clean way out; stop() parks the kernel whatever happened.
      closed ??= (async () => {
        await within(kernel.exec("poweroff", [], { user: "root" }).catch(() => {}).then(() => kernel.exited).catch(() => {}), 5_000);
        kernel.stop();
        net?.backend.close?.();
      })();
      return closed;
    },
  };
}
