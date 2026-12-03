/**
 * Remote: a computer somewhere else that an agent can run commands on and move files to.
 *
 *   tool Box  : Remote("deploy@build.example.com")       a machine you reach over SSH
 *   tool Box  : Remote("ssh://deploy@10.0.0.5:2222", key: "~/.ssh/ci")
 *   tool Lab  : Remote("e2b")                             a fresh cloud sandbox from E2B (E2B_API_KEY)
 *   tool Lab  : Remote("daytona", snapshot: "python")     ... or from Daytona (DAYTONA_API_KEY)
 *   tool Lab  : Remote("docker", image: "node:22")        ... or a container on this machine (Docker)
 *   tool Lab  : Remote("unkernel")                        ... or Linux in this process (WebAssembly; optional `unkernel` package)
 *
 *     run(command, cwd?, env?, timeout_ms?)  →  { command, stdout, stderr, exitCode, timedOut, json? }
 *     read(path)                             →  { path, content, bytes, encoding }
 *     write(path, content)                   →  { path, bytes }
 *     list(path?)                            →  { path, entries: [{ name, type }] }
 *     upload(from, to)                       local file → remote
 *     download(from, to)                     remote file → local
 *     info()                                 →  { backend, host | id }
 *
 * SSH uses the `ssh` on this machine with your keys and ~/.ssh/config's host aliases, in batch
 * mode (it never prompts). Options that would give the host more than a shell (agent and port
 * forwarding, shared connections, StrictHostKeyChecking no...) are pinned off whatever the config
 * says (SSH_PINNED), and ssh gets a small environment (SSH_ENV), so SendEnv can't ship Halo's
 * keys. Host keys are checked against known_hosts, knownHosts:, or the keys hostKey: pins, and
 * every call's final ssh arguments are checked for those options before ssh starts (assertPinned).
 * Each call is its own connection, unless `reuse: true` shares one for the run (see below); remote
 * paths are relative to the login's home folder.
 *
 *   tool Box : Remote("ops@host", reuse: true)       one connection per run, through a private socket
 *   tool Box : Remote("ops@host", commands: ["uptime", "ls *"], denyCommands: ["ls /etc/shadow"])
 *                                                      run sends only commands these allow (command-rules.ts)
 *
 * Each call to a machine over SSH is also reported (RemoteAudit): what ran, on which host, as
 * whom, and what came back by hash and size. The runtime puts it in the run's trace.
 *
 * A sandbox is created on a run's first call, kept for the rest of that run (so a run can
 * write a file, then test it), and deleted when the run ends. If Halo dies before it can
 * delete one, the provider removes it anyway: E2B after `ttl_minutes` (default 30),
 * Daytona once it has been idle `idle_minutes` (default 15), and a Docker container stops
 * (and, being --rm, removes itself) after `ttl_minutes` (default 30).
 *
 * Local paths (upload's `from`, download's `to`) stay inside `root:` (default ".").
 *
 * A sandbox can be narrowed further:
 *   files: ["src/billing"]       with from:, only those paths are copied in, shown by diff, and
 *                                written back by apply, upload and download
 *   secrets: ["STRIPE_TEST_KEY"] those environment variables (read from Halo's environment) are
 *                                set for each command, never stored in the container or its
 *                                snapshots, and their values are masked in what comes back (Docker only)
 */

import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { HaloError, TimeoutError } from "../errors.js";
import type { RemoteAudit, ToolCall, ToolServices } from "../tools.js";
import { checkCommand, CommandRefusal, cwdProblem, envProblem, parseCommand, patternProblem, type CommandLimit } from "../command-rules.js";
import { shellQuote as q } from "../shell.js";
import { intArg, need, unknownMethod } from "./common.js";
import { confine, workspaceRoot } from "./workspace.js";
import { unifiedDiff } from "../../diff.js";
import { mask, maskDeep, maskError } from "../secret-mask.js";
import { inFiles, RESERVED_SECRET, scopePath, SECRET_NAME } from "../../parser/builtins.js";
import { removeSnapshots, snapshotDir, unkernelMachine, unkernelOptions, unkernelUsable } from "./unkernel.js";
import { compareTrees, credentialFile, hashCommand, HOST_PATTERN, parseHashes, prelude, projectFiles, PROXY_SCRIPT, sha256Hex, tarball, type FileChange } from "./sandbox-kit.js";

const METHODS = ["run", "read", "write", "list", "upload", "download", "info", "diff", "apply", "keep"];
const MAX_OUTPUT = 100_000;
const MAX_FILE = 50_000_000;
const DEFAULT_TIMEOUT_MS = 120_000;

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  /** Hosts the sandbox's egress allowlist refused while the command ran. */
  blocked?: string[];
}

export interface ExecOptions {
  cwd?: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal: AbortSignal;
  /** Told how the call got its connection (ssh). */
  report?: (c: { reused: boolean }) => void;
}

/** One remote computer, whichever kind. */
export interface Machine {
  backend: "ssh" | "e2b" | "daytona" | "docker" | "unkernel";
  /** The host (ssh) or sandbox id. */
  id: string;
  /** ssh: who and where, and how the host's key is checked, for the audit trail. */
  audit?: Pick<RemoteAudit, "host" | "user" | "port" | "hostKeyCheck" | "hostKeys">;
  exec(command: string, opts: ExecOptions): Promise<ExecResult>;
  /** timeoutMs: give up after this long; maxBytes: refuse a file bigger than this, without reading it all. */
  read(path: string, signal: AbortSignal, opts?: { timeoutMs?: number; maxBytes?: number; report?: ExecOptions["report"] }): Promise<Uint8Array>;
  write(path: string, bytes: Uint8Array, signal: AbortSignal, opts?: { timeoutMs?: number; report?: ExecOptions["report"] }): Promise<void>;
  /** Save the sandbox's files as something a new sandbox can start from (Docker: an image; unkernel: a file). */
  snapshot?(): Promise<string>;
  close(): Promise<void>;
}

function fail(call: ToolCall, message: string, code = "TOOL_FAILED"): HaloError {
  return new HaloError(`${call.tool.name}.${call.method}: ${message}`, { code });
}

/** An error from a sandbox, which outlives the call that created it: name the tool, not that call's method. */
function sandboxFail(call: ToolCall, message: string): HaloError {
  return new HaloError(`${call.tool.name}: ${message}`, { code: "TOOL_FAILED" });
}

function configError(call: ToolCall, message: string): HaloError {
  return new HaloError(`Tool "${call.tool.name}": ${message}`, { code: "TOOL_CONFIG" });
}

function clip(text: string): string {
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n… (cut at ${MAX_OUTPUT} characters)` : text;
}

// prelude lives in sandbox-kit.ts, so the unkernel backend can use it without importing this file.
export { prelude };

// ── SSH ──

// parseSshTarget and backendOf live in remote-target.ts, which `halo plan` (and the playground) can read.
export { backendOf, parseSshTarget, type SshTarget } from "./remote-target.js";
import { backendOf, parseSshTarget, pickVmRuntime, type SshTarget } from "./remote-target.js";

/**
 * Options set on every ssh call, whatever ~/.ssh/config says: ssh keeps the first value it gets
 * for an option, and -o comes before any config file. So a `Host *` block with ForwardAgent yes,
 * StrictHostKeyChecking no or a ControlMaster doesn't apply to Halo's calls; a host alias's
 * HostName, User, Port, IdentityFile and ProxyJump still do. (SendEnv adds up instead of keeping
 * the first value, so it can't be cleared here: ssh gets a small environment instead, SSH_ENV.)
 */
export const SSH_PINNED = [
  "BatchMode=yes",
  "ForwardAgent=no",
  "ForwardX11=no",
  "ClearAllForwardings=yes",
  "Tunnel=no",
  "GSSAPIDelegateCredentials=no",
  "PermitLocalCommand=no",
  "RemoteCommand=none",
  "RequestTTY=no",
  "EscapeChar=none",
  "ControlMaster=no",
  "ControlPath=none",
  "ControlPersist=no",
  "VerifyHostKeyDNS=no",
];

/** The environment variables ssh gets from Halo's: enough to find programs, your keys and your agent. */
export const SSH_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SSH_AUTH_SOCK", "KRB5CCNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"];

/** ssh's environment: only SSH_ENV, so SendEnv in a config file has nothing secret to send. */
export function sshEnv(from: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of SSH_ENV) if (typeof from[k] === "string") out[k] = from[k]!;
  return out;
}

const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
const KEY_TYPES = ["ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "sk-ssh-ed25519@openssh.com", "sk-ecdsa-sha2-nistp256@openssh.com"];

/**
 * A pinned host key, as written: a fingerprint ("SHA256:…", as `ssh-keygen -lf` prints it) or a
 * public key ("ssh-ed25519 AAAA…", from the host's /etc/ssh/ssh_host_*_key.pub or a known_hosts
 * line; a host name before it or a comment after it is dropped).
 */
export function parseHostKey(text: string): { fingerprint: string } | { type: string; key: string } {
  const t = text.trim().replace(/=+$/, "");
  if (FINGERPRINT.test(t)) return { fingerprint: t };
  const words = text.trim().split(/\s+/);
  const i = words.findIndex((w) => KEY_TYPES.includes(w));
  const key = i >= 0 ? words[i + 1] : undefined;
  if (key && /^AAAA[A-Za-z0-9+/]+={0,2}$/.test(key)) return { type: words[i]!, key };
  throw new Error(`hostKey: ${JSON.stringify(text)} is neither a fingerprint like "SHA256:…" (ssh-keygen -lf) nor a public key like "ssh-ed25519 AAAA…"`);
}

/**
 * hostKey: as ssh options. Known-hosts files are switched off and a KnownHostsCommand answers
 * instead: ssh hands it the key the host showed (%f, %t %K) and it vouches for that key only if
 * it is one of the pins. ssh runs it without a shell in between (argv split, %-tokens expanded
 * per word), so the pins, checked by parseHostKey, are its only input besides ssh's own tokens.
 * Needs OpenSSH 8.5 or later.
 */
export function hostKeyOptions(pins: string[]): string[] {
  const parsed = pins.map(parseHostKey);
  const words = parsed.map((p) => ("fingerprint" in p ? p.fingerprint : `${p.type} ${p.key}`));
  const script = `f=$1 k="$2 $3" h=$4; shift 4; for p; do if [ "$p" = "$f" ] || [ "$p" = "$k" ]; then echo "$h $k"; exit 0; fi; done`;
  const opts = [
    "StrictHostKeyChecking=yes",
    "UserKnownHostsFile=/dev/null",
    "GlobalKnownHostsFile=/dev/null",
    "CheckHostIP=no",
    "UpdateHostKeys=no",
    `KnownHostsCommand=/bin/sh -c '${script}' halo-hostkey %f %t %K %H ${words.map((w) => `"${w}"`).join(" ")}`,
  ];
  // With only whole keys pinned, ask the host for those kinds of key.
  if (parsed.every((p) => "type" in p)) {
    const algs = [...new Set(parsed.flatMap((p) => ((p as { type: string }).type === "ssh-rsa" ? ["rsa-sha2-512", "rsa-sha2-256"] : [(p as { type: string }).type])))];
    opts.push(`HostKeyAlgorithms=${algs.join(",")}`);
  }
  return opts;
}

export interface SshOptions {
  key?: string;
  connectTimeout?: number;
  /** false: trust a host's key the first time (accept-new). */
  strict?: boolean;
  /** Check host keys against only this file. */
  knownHosts?: string;
  /** Trust only these host keys (see parseHostKey). */
  hostKeys?: string[];
  /** reuse: share one connection through the socket at `path` (made by controlDir, private to the run). */
  control?: { path: string };
  /** With `control`: talk to the connection's master (`-O exit`) instead of running a command. */
  controlOp?: "exit" | "check";
}

/** The pinned options reuse: replaces: the socket is the one thing a shared connection needs. */
const CONTROL_KEYS = ["ControlMaster", "ControlPath", "ControlPersist"];
/** A shared connection closes itself this long after its last call, if Halo can't close it (it was killed). */
export const CONTROL_PERSIST_SECONDS = 60;
const CONTROL_PATH = /^[A-Za-z0-9_./+-]+$/;

/** The arguments to `ssh`, before the remote command. */
export function sshArgs(target: SshTarget, opts: SshOptions): string[] {
  const args = ["-o", `ConnectTimeout=${opts.connectTimeout ?? 15}`, "-o", "ServerAliveInterval=15", "-T"];
  for (const o of SSH_PINNED) if (!(opts.control && CONTROL_KEYS.includes(o.split("=")[0]!))) args.push("-o", o);
  if (opts.control) {
    // ssh keeps the first value of an option, so the pinned ControlMaster=no, ControlPath=none and ControlPersist=no are left out above, not overridden here.
    if (!CONTROL_PATH.test(opts.control.path)) throw new Error(`the connection socket path ${JSON.stringify(opts.control.path)} has characters ssh would read specially`);
    args.push("-o", "ControlMaster=auto", "-o", `ControlPath=${opts.control.path}`, "-o", `ControlPersist=${CONTROL_PERSIST_SECONDS}`);
  }
  if (opts.hostKeys?.length) for (const o of hostKeyOptions(opts.hostKeys)) args.push("-o", o);
  else {
    args.push("-o", `StrictHostKeyChecking=${opts.strict === false ? "accept-new" : "yes"}`);
    if (opts.knownHosts) args.push("-o", `UserKnownHostsFile=${opts.knownHosts}`, "-o", "GlobalKnownHostsFile=/dev/null");
  }
  if (target.port) args.push("-p", String(target.port));
  if (opts.key) args.push("-i", opts.key, "-o", "IdentitiesOnly=yes");
  if (target.user) args.push("-l", target.user);
  if (opts.controlOp) args.push("-O", opts.controlOp);
  args.push("--", target.host);
  return args;
}

/** Flags that would reach further than a shell on one host (agent, X11 and port forwarding, jump hosts, a config file, a master of its own). */
const FORBIDDEN_FLAGS = ["-A", "-X", "-Y", "-L", "-R", "-D", "-W", "-w", "-J", "-F", "-S", "-M", "-f", "-g", "-K", "-k", "-N"];

/**
 * Check the arguments Halo is about to give ssh, before it starts: every pinned option is first
 * (ssh keeps the first value), host keys are checked the way the declaration says (pinned keys:
 * strict, no known_hosts files, a KnownHostsCommand that vouches for the pins only), nothing
 * forwards, and the host comes last, after `--`. A mismatch throws: Halo would rather not connect
 * than connect with weaker checks than were declared. It guards the composition of the options
 * (reuse: swaps three of them), not ssh.
 */
export function assertPinned(args: string[], opts: SshOptions): void {
  const dd = args.indexOf("--");
  const head = dd < 0 ? args : args.slice(0, dd);
  const first = new Map<string, string>();
  for (let i = 0; i < head.length; i++) {
    if (head[i] === "-o" && head[i + 1] !== undefined) {
      const [k, ...v] = head[i + 1]!.split("=");
      if (!first.has(k!.toLowerCase())) first.set(k!.toLowerCase(), v.join("="));
      i++;
    }
  }
  const problems: string[] = [];
  const want = (key: string, value: string) => {
    const got = first.get(key.toLowerCase());
    if (got !== value) problems.push(`${key} is ${got === undefined ? "not set" : JSON.stringify(got)}, not ${JSON.stringify(value)}`);
  };
  for (const o of SSH_PINNED) {
    const [k, ...v] = o.split("=");
    if (opts.control && CONTROL_KEYS.includes(k!)) continue;
    want(k!, v.join("="));
  }
  if (opts.control) {
    want("ControlMaster", "auto");
    want("ControlPath", opts.control.path);
  }
  if (opts.hostKeys?.length) {
    want("StrictHostKeyChecking", "yes");
    want("UserKnownHostsFile", "/dev/null");
    want("GlobalKnownHostsFile", "/dev/null");
    if (!first.get("knownhostscommand")?.startsWith("/bin/sh -c ")) problems.push("the pinned host keys have no KnownHostsCommand");
  } else {
    want("StrictHostKeyChecking", opts.strict === false ? "accept-new" : "yes");
    if (opts.knownHosts) {
      want("UserKnownHostsFile", opts.knownHosts);
      want("GlobalKnownHostsFile", "/dev/null");
    }
  }
  for (const a of head) if (FORBIDDEN_FLAGS.includes(a)) problems.push(`the flag ${a} is set`);
  if (dd < 0 || args.length !== dd + 2) problems.push("the host isn't the one argument after --");
  if (problems.length) throw new Error(`ssh arguments don't match what the declaration asks for: ${problems.join("; ")}`);
}

// ── A connection shared by a run (reuse: true) ──

const controlDirs = new Set<string>();
let exitHook = false;

/**
 * The folder for a run's connection socket. Anyone who can open that socket can run commands on
 * the host as you, with no key, so: it is made here, new, mode 0700, under a random name (never one
 * a person or another run could guess or have made), and checked (checkControlDir) before every use.
 */
function makeControlDir(): { dir: string; path: string } {
  if (typeof process.getuid !== "function") throw new Error("reuse: needs a Unix-like system (OpenSSH on Windows has no connection sharing)");
  for (const base of [process.env.XDG_RUNTIME_DIR, tmpdir(), "/tmp"]) {
    if (!base) continue;
    const dir = join(base, `halo-ssh-${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`);
    const path = join(dir, "c");
    // ssh adds 17 characters to the socket's name while it makes it, and a socket path holds at most 104 bytes (macOS).
    if (path.length + 17 > 100 || !CONTROL_PATH.test(path)) continue;
    try {
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o700);
      checkControlDir(dir);
    } catch {
      rmSync(dir, { recursive: true, force: true });
      continue;
    }
    controlDirs.add(dir);
    if (!exitHook) {
      exitHook = true;
      // If Halo exits without closing a run (a crash, a kill): the sockets go, so nothing can join those connections, and each one closes itself CONTROL_PERSIST_SECONDS after its last call.
      process.on("exit", () => {
        for (const d of controlDirs) rmSync(d, { recursive: true, force: true });
      });
    }
    return { dir, path };
  }
  throw new Error("reuse: couldn't make a private folder with a short enough path for the connection's socket (set XDG_RUNTIME_DIR or TMPDIR to a short path)");
}

/** The socket folder is a real folder that is ours alone. Throws when it isn't. */
export function checkControlDir(dir: string): void {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${dir} isn't a folder Halo made`);
  if (st.uid !== process.getuid!()) throw new Error(`${dir} isn't owned by this user`);
  if ((st.mode & 0o077) !== 0) throw new Error(`${dir} is open to other users (mode ${(st.mode & 0o777).toString(8)})`);
}

/** Whether the connection's socket exists; throws if something else is at its path, or it isn't ours. */
export function controlSocketLive(path: string): boolean {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return false;
  }
  if (!st.isSocket() || st.uid !== process.getuid!()) throw new Error(`${path} isn't a socket this user made`);
  return true;
}

function expandHome(path: string): string {
  return path.startsWith("~/") ? `${process.env.HOME ?? ""}${path.slice(1)}` : path;
}

/** Read a stream into memory, so whatever arrived can be taken even if it never ends; past `limit` bytes it stops. */
function collect(stream: ReadableStream<Uint8Array>, limit = Infinity, onOver?: () => void) {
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
          onOver?.();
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
    stop: () => void reader.cancel().catch(() => {}),
    bytes: () => {
      const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let at = 0;
      for (const c of chunks) (out.set(c, at), (at += c.length));
      return out;
    },
  };
}

/**
 * Run a program, feeding it `stdin`, killed after `timeoutMs` or when `signal` aborts, or once its
 * stdout passes `maxOut` bytes (then `over` is true). `cleanEnv` is its whole environment;
 * otherwise it gets Halo's, plus `env`.
 */
async function spawnProgram(argv: string[], opts: { stdin?: Uint8Array; timeoutMs: number; signal: AbortSignal; env?: Record<string, string>; cleanEnv?: Record<string, string>; maxOut?: number }) {
  // env: process.env so `docker`/`ssh` are looked up on the PATH as it is now, not as it was at startup.
  const env = opts.cleanEnv ?? (opts.env ? { ...process.env, ...opts.env } : process.env);
  const proc = Bun.spawn(argv, { stdin: opts.stdin ? "pipe" : "ignore", stdout: "pipe", stderr: "pipe", env });
  let timedOut = false;
  const kill = () => proc.kill();
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, opts.timeoutMs);
  opts.signal.addEventListener("abort", kill, { once: true });
  try {
    const out = collect(proc.stdout, opts.maxOut, kill);
    const err = collect(proc.stderr);
    if (opts.stdin && proc.stdin) {
      try {
        proc.stdin.write(opts.stdin);
        await proc.stdin.end();
      } catch {}
    }
    const code = await proc.exited;
    const exitCode = typeof code === "number" ? code : -1;
    // A killed client can leave a child holding its pipes open; don't wait on them past a moment.
    const grace = timedOut || opts.signal.aborted || out.over() ? 500 : 30_000;
    await Promise.race([Promise.all([out.done, err.done]), Bun.sleep(grace)]);
    out.stop();
    err.stop();
    return { out: out.bytes(), err: new TextDecoder().decode(err.bytes()), exitCode, timedOut, over: out.over() };
  } finally {
    clearTimeout(timer);
    opts.signal.removeEventListener("abort", kill);
  }
}

/**
 * Printed to stderr by the remote shell before the command, so an exit of 255 can be told apart:
 * without it ssh never got as far as running anything (safe to try again); with it, the command
 * started, and exited 255 itself or lost its connection part way.
 */
const STARTED = "\x1ehalo:started\x1e";
const STARTED_CMD = `printf '\\036halo:started\\036\\n' >&2; `;
/** What ssh itself prints when a connection it had drops. */
const CONNECTION_LOST = /client_loop: |mux_client_\w+: read from master failed|Connection to \S+ closed by remote host|Broken pipe|Connection reset by|Timeout, server \S+ not responding|packet_write_wait|Write failed/;

/** The key of a declaration's list setting, as strings: `allowFiles: ["a", "b"]` or `allowFiles: "a"`. */
function stringList(call: ToolCall, name: string): string[] | undefined {
  const raw = call.config(name);
  if (raw === undefined || raw === null) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const v of list) if (typeof v !== "string" || !v) throw configError(call, `${name}: lists strings, e.g. ${name}: ["…"]`);
  return list as string[];
}

/** The ssh options a declaration asks for, checked. */
export function sshConfig(call: ToolCall): SshOptions {
  const key = call.config("key");
  const knownHosts = call.config("knownHosts");
  const hostKeys = stringList(call, "hostKey");
  const accept = call.config("accept_new_hosts") === true;
  if (hostKeys && (accept || knownHosts !== undefined)) throw configError(call, `hostKey: pins the host's key, so it can't go with ${accept ? "accept_new_hosts:" : "knownHosts:"}`);
  if (hostKeys) for (const h of hostKeys) {
    try {
      parseHostKey(h);
    } catch (e) {
      throw configError(call, (e as Error).message);
    }
  }
  let known: string | undefined;
  if (knownHosts !== undefined) {
    if (typeof knownHosts !== "string" || !knownHosts || /[\s%$"'\\]/.test(knownHosts)) throw configError(call, `knownHosts: is the path of a known_hosts file, without spaces, quotes, % or $`);
    known = expandHome(knownHosts);
    try {
      statSync(known);
    } catch {
      throw configError(call, `knownHosts: ${knownHosts} doesn't exist; make it with ssh-keyscan, and check the keys it holds`);
    }
  }
  return {
    key: typeof key === "string" && key ? expandHome(key) : undefined,
    connectTimeout: typeof call.config("connect_timeout") === "number" ? (call.config("connect_timeout") as number) : undefined,
    // Only a first connection to a host is trusted on sight; a changed key is still refused.
    strict: accept ? false : undefined,
    knownHosts: known,
    hostKeys,
  };
}

/** How a declaration says the host's key is checked, as the audit trail names it. */
function hostKeyCheck(opts: SshOptions): RemoteAudit["hostKeyCheck"] {
  return opts.hostKeys?.length ? "pinned" : opts.knownHosts ? "knownHosts" : opts.strict === false ? "accept-new" : "known_hosts";
}

/**
 * `commands:` and `denyCommands:` on a declaration: what run may send, for every caller (a
 * pipeline's own calls too, not only an agent's). An empty `commands: []` allows nothing.
 */
export function declaredCommandLimits(call: ToolCall): CommandLimit[] {
  const out: CommandLimit[] = [];
  for (const key of ["commands", "denyCommands"] as const) {
    const list = stringList(call, key);
    if (!list) continue;
    for (const pattern of list) {
      const problem = patternProblem(pattern);
      if (problem) throw configError(call, `${key}: ${problem}`);
    }
    out.push(key === "commands" ? { by: `${call.tool.name} (commands:)`, allow: list } : { by: `${call.tool.name} (denyCommands:)`, deny: list });
  }
  return out;
}

/** reuse: on a declaration, checked. */
function reuseSetting(call: ToolCall): boolean {
  const reuse = call.config("reuse");
  if (reuse === undefined || reuse === false) return false;
  if (reuse !== true) throw configError(call, "reuse: is true or false");
  return true;
}

function sshMachine(call: ToolCall, spec: string, reuse = false): Machine {
  let target: SshTarget;
  try {
    target = parseSshTarget(spec);
  } catch (e) {
    throw configError(call, (e as Error).message);
  }
  const ssh = (call.config("ssh") as string | undefined) ?? "ssh";
  const opts = sshConfig(call);
  const id = `${target.user ? `${target.user}@` : ""}${target.host}${target.port ? `:${target.port}` : ""}`;
  /** The run's shared connection: made on first use. */
  let control: { dir: string; path: string } | undefined;

  /** The arguments before the remote command, checked against what the declaration asks for (assertPinned). */
  const args = (op?: "exit" | "check"): string[] => {
    const o: SshOptions = { ...opts, ...(control ? { control: { path: control.path }, ...(op ? { controlOp: op } : {}) } : {}) };
    try {
      const a = sshArgs(target, o);
      assertPinned(a, o);
      return a;
    } catch (e) {
      throw configError(call, `refusing to connect: ${(e as Error).message}`);
    }
  };
  args(); // a declaration ssh can't be given is an error now, not at the first call

  const spawn = async (remote: string, o: { stdin?: Uint8Array; timeoutMs: number; signal: AbortSignal; maxOut?: number }, report?: ExecOptions["report"]) => {
    let reused = false;
    if (reuse) {
      try {
        control ??= makeControlDir();
        checkControlDir(control.dir);
        reused = controlSocketLive(control.path);
      } catch (e) {
        throw sandboxFail(call, `won't use a shared connection: ${(e as Error).message}`);
      }
    }
    report?.({ reused });
    return spawnProgram([ssh, ...args(), remote], { ...o, cleanEnv: sshEnv() });
  };

  /** ssh exits 255 when it couldn't connect or log in, so nothing ran: safe to try again. */
  const unreachable = (r: { err: string }) => new HaloError(`${call.tool.name}: couldn't reach ${id} over SSH: ${r.err.trim() || "connection failed"}`, { code: "TOOL_FAILED", retryable: true });
  const failedToConnect = (r: { exitCode: number; timedOut: boolean }) => r.exitCode === 255 && !r.timedOut;

  return {
    backend: "ssh",
    id,
    audit: {
      host: target.host,
      ...(target.user ? { user: target.user } : {}),
      ...(target.port ? { port: target.port } : {}),
      hostKeyCheck: hostKeyCheck(opts),
      ...(opts.hostKeys?.length ? { hostKeys: opts.hostKeys } : {}),
    },
    async exec(command, o) {
      const r = await spawn(STARTED_CMD + prelude(o.cwd, o.env) + command, o, o.report);
      const at = r.err.indexOf(STARTED);
      const stderr = at >= 0 ? r.err.slice(0, at) + r.err.slice(at + STARTED.length + 1) : r.err;
      if (failedToConnect(r)) {
        if (at < 0) throw unreachable(r);
        // It started, so it may have done some or all of its work: never run it again on its own.
        if (CONNECTION_LOST.test(stderr)) {
          throw new HaloError(`${call.tool.name}: lost the connection to ${id} while the command ran, so it may have run in part or in full; it isn't retried: ${stderr.trim()}`, { code: "TOOL_FAILED", retryable: false });
        }
      }
      return { stdout: new TextDecoder().decode(r.out), stderr, exitCode: r.exitCode, timedOut: r.timedOut };
    },
    async read(path, signal, o) {
      const r = await spawn(`cat -- ${q(path)}`, { timeoutMs: o?.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal, maxOut: o?.maxBytes }, o?.report);
      if (r.over) throw fail(call, `${path} is over ${o!.maxBytes} bytes`);
      if (r.timedOut) throw new TimeoutError(`${call.tool.name}.${call.method}: reading ${path} took longer than ${o?.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms`);
      if (failedToConnect(r)) throw unreachable(r);
      if (r.exitCode !== 0) throw fail(call, r.err.trim() || `can't read ${path}`);
      return r.out;
    },
    async write(path, bytes, signal, o) {
      const dir = posix.dirname(path);
      // Written to a new file beside it, then renamed over it, so a reader never sees half a file,
      // and a write cut short leaves the old one. The new file keeps the old one's mode.
      const tmp = `${dir === "." ? "" : `${dir}/`}.${posix.basename(path)}.halo-${crypto.randomUUID().slice(0, 8)}`;
      const t = q(tmp.startsWith("-") ? `./${tmp}` : tmp);
      const p = q(path.startsWith("-") ? `./${path}` : path);
      const script =
        `${dir === "." ? "" : `mkdir -p -- ${q(dir)} && `}set -C && cat > ${t} || { rm -f -- ${t}; exit 1; }; ` +
        `if [ -e ${p} ]; then m=$(stat -c %a ${p} 2>/dev/null || stat -f %Lp ${p} 2>/dev/null) && chmod "$m" ${t}; fi; ` +
        `mv -f -- ${t} ${p} || { rm -f -- ${t}; exit 1; }`;
      const r = await spawn(script, { stdin: bytes, timeoutMs: o?.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal }, o?.report);
      if (r.timedOut) throw new TimeoutError(`${call.tool.name}.${call.method}: writing ${path} took longer than ${o?.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms; the file is as it was`);
      if (failedToConnect(r)) throw unreachable(r);
      if (r.exitCode !== 0) throw fail(call, r.err.trim() || `can't write ${path}`);
    },
    /** With reuse: close the run's connection (`ssh -O exit`) and remove its socket folder. */
    async close() {
      const c = control;
      if (!c) return;
      let exit: string[] | undefined;
      try {
        exit = args("exit");
      } catch {}
      control = undefined;
      if (exit) await spawnProgram([ssh, ...exit], { timeoutMs: 10_000, signal: quiet(), cleanEnv: sshEnv() }).catch(() => {});
      controlDirs.delete(c.dir);
      rmSync(c.dir, { recursive: true, force: true });
    },
  };
}

// ── Sandboxes ──

async function api(call: ToolCall, fetchFn: typeof fetch, what: string, url: string, init: RequestInit & { signal?: AbortSignal }): Promise<Response> {
  let res: Response;
  try {
    res = await fetchFn(url, init);
  } catch (e) {
    if (init.signal?.aborted) throw e;
    throw new HaloError(`${call.tool.name}: ${what} failed: ${(e as Error).message}`, { code: "TOOL_FAILED", retryable: true });
  }
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 500);
    const retryable = res.status === 429 || res.status >= 500;
    throw new HaloError(`${call.tool.name}: ${what} failed (${res.status}): ${body || res.statusText}`, { code: res.status === 401 || res.status === 403 ? "TOOL_AUTH" : "TOOL_FAILED", retryable });
  }
  return res;
}

function withTimeout(signal: AbortSignal, ms: number | undefined): AbortSignal {
  return ms ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : signal;
}

/** A response body, refused once it passes `max` bytes rather than after reading it all. */
async function readCapped(call: ToolCall, res: Response, path: string, max = Infinity): Promise<Uint8Array> {
  const length = Number(res.headers.get("content-length"));
  if (length > max) throw sandboxFail(call, `${path} is over ${max} bytes`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? new ReadableStream<Uint8Array>()) {
    size += chunk.length;
    if (size > max) {
      await res.body?.cancel().catch(() => {});
      throw sandboxFail(call, `${path} is over ${max} bytes`);
    }
    chunks.push(chunk);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) (out.set(c, at), (at += c.length));
  return out;
}

function apiKey(call: ToolCall, services: ToolServices, name: string): string {
  const key = call.config("apiKey") ?? (services.env ?? process.env)[name];
  if (typeof key !== "string" || !key) throw new HaloError(`Tool "${call.tool.name}" needs an API key: set ${name}, or declare it with apiKey: Env.${name}`, { code: "MISSING_API_KEY" });
  return key;
}

function envRecord(call: ToolCall, value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw fail(call, "env must be a record of NAME: value", "TOOL_ARGUMENT");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw fail(call, `"${k}" is not an environment variable name`, "TOOL_ARGUMENT");
    out[k] = typeof v === "string" ? v : JSON.stringify(v);
  }
  return out;
}

/** Connect protocol framing: a flags byte, a big-endian length, then the message. */
export function connectFrame(message: unknown, flags = 0): Uint8Array<ArrayBuffer> {
  const body = new TextEncoder().encode(JSON.stringify(message));
  const out = new Uint8Array(5 + body.length);
  out[0] = flags;
  new DataView(out.buffer).setUint32(1, body.length);
  out.set(body, 5);
  return out;
}

/** Read Connect frames from a streamed body as they arrive. */
export async function* connectFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<{ flags: number; message: any }> {
  const reader = body.getReader();
  let buf = new Uint8Array(0);
  for (;;) {
    while (buf.length >= 5) {
      const len = new DataView(buf.buffer, buf.byteOffset).getUint32(1);
      if (buf.length < 5 + len) break;
      const flags = buf[0]!;
      const text = new TextDecoder().decode(buf.subarray(5, 5 + len));
      buf = buf.slice(5 + len);
      yield { flags, message: text ? JSON.parse(text) : {} };
    }
    const { value, done } = await reader.read();
    if (done) return;
    const next = new Uint8Array(buf.length + value.length);
    next.set(buf);
    next.set(value, buf.length);
    buf = next;
  }
}

function b64decode(s: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));
}

async function e2bMachine(call: ToolCall, services: ToolServices, signal: AbortSignal): Promise<Machine> {
  const key = apiKey(call, services, "E2B_API_KEY");
  const base = ((call.config("apiUrl") as string | undefined) ?? (services.env ?? process.env).E2B_API_URL ?? "https://api.e2b.app").replace(/\/+$/, "");
  const ttl = intArg(call, "ttl_minutes", call.config("ttl_minutes"), 30, 1, 24 * 60);
  const res = await api(call, services.fetch, "creating an E2B sandbox", `${base}/sandboxes`, {
    method: "POST",
    headers: { "X-API-Key": key, "Content-Type": "application/json" },
    body: JSON.stringify({ templateID: (call.config("template") as string | undefined) ?? "base", timeout: ttl * 60, secure: true, metadata: { createdBy: "halo" } }),
    signal,
  });
  const sb = (await res.json()) as { sandboxID: string; envdAccessToken?: string; domain?: string | null };
  if (!sb.sandboxID) throw configError(call, "E2B didn't return a sandbox id");
  const envd = `https://49983-${sb.sandboxID}.${sb.domain || "e2b.app"}`;
  const auth: Record<string, string> = sb.envdAccessToken ? { "X-Access-Token": sb.envdAccessToken } : {};
  const user = (call.config("user") as string | undefined) ?? "user";
  const fileUrl = (path: string) => `${envd}/files?${new URLSearchParams({ path, username: user })}`;

  return {
    backend: "e2b",
    id: sb.sandboxID,
    async exec(command, opts) {
      const timeout = AbortSignal.timeout(opts.timeoutMs);
      const both = AbortSignal.any([opts.signal, timeout]);
      let stdout = "";
      let stderr = "";
      let exitCode = -1;
      let pid: number | undefined;
      try {
        const res = await api(call, services.fetch, "running a command", `${envd}/process.Process/Start`, {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/connect+json", "Connect-Protocol-Version": "1" },
          body: connectFrame({ process: { cmd: "/bin/bash", args: ["-l", "-c", command], envs: opts.env, ...(opts.cwd ? { cwd: opts.cwd } : {}) } }),
          signal: both,
        });
        for await (const { flags, message } of connectFrames(res.body!)) {
          if (flags & 2) {
            if (message.error) throw sandboxFail(call, message.error.message ?? message.error.code ?? "the command failed");
            break;
          }
          const ev = message.event ?? {};
          if (ev.start) pid = ev.start.pid;
          if (ev.data?.stdout) stdout += b64decode(ev.data.stdout);
          if (ev.data?.stderr) stderr += b64decode(ev.data.stderr);
          if (ev.end) {
            exitCode = ev.end.exitCode ?? 0;
            if (ev.end.error && !stderr) stderr = ev.end.error;
          }
        }
        return { stdout, stderr, exitCode, timedOut: false };
      } catch (e) {
        if (!timeout.aborted || opts.signal.aborted) throw e;
        // Stop the command too, not just the wait for it.
        if (pid !== undefined) {
          await services.fetch(`${envd}/process.Process/SendSignal`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ process: { pid }, signal: "SIGNAL_SIGKILL" }) }).catch(() => {});
        }
        return { stdout, stderr, exitCode, timedOut: true };
      }
    },
    async read(path, sig, o) {
      const res = await api(call, services.fetch, `reading ${path}`, fileUrl(path), { headers: auth, signal: withTimeout(sig, o?.timeoutMs) });
      return readCapped(call, res, path, o?.maxBytes);
    },
    async write(path, bytes, sig, o) {
      const form = new FormData();
      form.append("file", new Blob([bytes as Uint8Array<ArrayBuffer>]), posix.basename(path));
      await api(call, services.fetch, `writing ${path}`, fileUrl(path), { method: "POST", headers: auth, body: form, signal: withTimeout(sig, o?.timeoutMs) });
    },
    async close() {
      await services.fetch(`${base}/sandboxes/${encodeURIComponent(sb.sandboxID)}`, { method: "DELETE", headers: { "X-API-Key": key }, signal: AbortSignal.timeout(15_000) }).catch(() => {});
    },
  };
}

const DAYTONA_FAILED = new Set(["error", "build_failed", "destroyed", "destroying"]);

async function daytonaMachine(call: ToolCall, services: ToolServices, signal: AbortSignal): Promise<Machine> {
  const env = services.env ?? process.env;
  const key = apiKey(call, services, "DAYTONA_API_KEY");
  const base = ((call.config("apiUrl") as string | undefined) ?? env.DAYTONA_API_URL ?? "https://app.daytona.io/api").replace(/\/+$/, "");
  const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  const org = call.config("organization") ?? env.DAYTONA_ORGANIZATION_ID;
  if (typeof org === "string" && org) headers["X-Daytona-Organization-ID"] = org;
  const idle = intArg(call, "idle_minutes", call.config("idle_minutes"), 15, 1, 24 * 60);
  const snapshot = call.config("snapshot");
  const target = call.config("target") ?? env.DAYTONA_TARGET;

  const res = await api(call, services.fetch, "creating a Daytona sandbox", `${base}/sandbox`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    // Stopped after `idle` minutes, and deleted as soon as it stops.
    body: JSON.stringify({ ...(typeof snapshot === "string" ? { snapshot } : {}), ...(typeof target === "string" ? { target } : {}), autoStopInterval: idle, autoDeleteInterval: 0, labels: { "created-by": "halo" } }),
    signal,
  });
  let sb = (await res.json()) as { id: string; state?: string; errorReason?: string; toolboxProxyUrl?: string };
  const id = sb.id;
  const remove = () => services.fetch(`${base}/sandbox/${encodeURIComponent(id)}`, { method: "DELETE", headers, signal: AbortSignal.timeout(15_000) }).then(() => {}, () => {});
  try {
    const deadline = Date.now() + intArg(call, "start_timeout_ms", call.config("start_timeout_ms"), 120_000, 1_000, 600_000);
    while (sb.state !== "started") {
      if (sb.state && DAYTONA_FAILED.has(sb.state)) throw configError(call, `the Daytona sandbox didn't start (${sb.state}${sb.errorReason ? `: ${sb.errorReason}` : ""})`);
      if (Date.now() > deadline) throw new TimeoutError(`${call.tool.name}: the Daytona sandbox didn't start in time (state: ${sb.state ?? "unknown"})`);
      await Bun.sleep(500);
      sb = (await (await api(call, services.fetch, "checking the sandbox", `${base}/sandbox/${encodeURIComponent(id)}`, { headers, signal })).json()) as typeof sb;
    }
    let proxy = sb.toolboxProxyUrl;
    if (!proxy) proxy = ((await (await api(call, services.fetch, "finding the toolbox", `${base}/sandbox/${encodeURIComponent(id)}/toolbox-proxy-url`, { headers, signal })).json()) as { url: string }).url;
    const toolbox = `${proxy.replace(/\/+$/, "")}/${encodeURIComponent(id)}`;

    return {
      backend: "daytona",
      id,
      async exec(command, opts) {
        // The toolbox splits its command into words, so the script travels as base64.
        const b64 = Buffer.from(command).toString("base64");
        const wrapped = `sh -c "echo '${b64}' | base64 -d | bash"`;
        const seconds = Math.max(1, Math.ceil(opts.timeoutMs / 1000));
        try {
          const r = await services.fetch(`${toolbox}/process/execute`, {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({ command: wrapped, ...(opts.cwd ? { cwd: opts.cwd } : {}), envs: opts.env, timeout: seconds }),
            signal: AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs + 15_000)]),
          });
          if (r.status === 408) return { stdout: "", stderr: "", exitCode: -1, timedOut: true };
          if (!r.ok) throw new HaloError(`${call.tool.name}: running a command failed (${r.status}): ${(await r.text()).slice(0, 500)}`, { code: "TOOL_FAILED", retryable: r.status >= 500 });
          const out = (await r.json()) as { exitCode: number; result: string };
          // Daytona returns stdout and stderr together.
          return { stdout: out.result ?? "", stderr: "", exitCode: out.exitCode, timedOut: false };
        } catch (e) {
          if (opts.signal.aborted || !(e instanceof DOMException && e.name === "TimeoutError")) throw e;
          return { stdout: "", stderr: "", exitCode: -1, timedOut: true };
        }
      },
      async read(path, sig, o) {
        const r = await api(call, services.fetch, `reading ${path}`, `${toolbox}/files/download?${new URLSearchParams({ path })}`, { headers, signal: withTimeout(sig, o?.timeoutMs) });
        return readCapped(call, r, path, o?.maxBytes);
      },
      async write(path, bytes, sig, o) {
        const form = new FormData();
        form.append("file", new Blob([bytes as Uint8Array<ArrayBuffer>]), posix.basename(path));
        await api(call, services.fetch, `writing ${path}`, `${toolbox}/files/upload-v2?${new URLSearchParams({ path })}`, { method: "POST", headers, body: form, signal: withTimeout(sig, o?.timeoutMs) });
      },
      close: remove,
    };
  } catch (e) {
    await remove();
    throw e;
  }
}

// ── Docker: a container on this machine ──

const DOCKER_HOME = "/home/user";
/** Image references: registry/name:tag@digest, nothing a shell or docker would read as an option. */
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$/;
/** The image the egress proxy runs in (it needs only Bun). */
const PROXY_IMAGE = "oven/bun:1-alpine";
const PROXY_URL = "http://halo-proxy:3128";

export interface DockerRunOptions {
  image: string;
  ttlSeconds: number;
  /** false: none; a string: that network (Halo's own, see sandboxNetwork). */
  network: boolean | string;
  memory: string;
  cpus: number;
  pids: number;
  runId?: string;
  /** A container runtime other than Docker's default, e.g. gVisor's "runsc". */
  runtime?: string;
  env?: Record<string, string>;
}

/** The arguments to `docker run` that start a sandbox container, which removes itself after `ttlSeconds`. */
export function dockerRunArgs(opts: DockerRunOptions): string[] {
  const args = ["run", "--detach", "--rm", "--init", "--label", "created-by=halo"];
  if (opts.runId) args.push("--label", `halo.run=${opts.runId}`);
  args.push("--workdir", DOCKER_HOME, "--env", `HOME=${DOCKER_HOME}`);
  for (const [k, v] of Object.entries(opts.env ?? {})) args.push("--env", `${k}=${v}`);
  if (opts.network === false) args.push("--network", "none");
  else if (typeof opts.network === "string") args.push("--network", opts.network);
  if (opts.runtime) args.push("--runtime", opts.runtime);
  // No raw sockets (ARP spoofing a neighbour, hand-made packets), no swap beyond the memory limit.
  args.push("--memory", opts.memory, "--memory-swap", opts.memory, "--cpus", String(opts.cpus), "--pids-limit", String(opts.pids), "--ulimit", "nofile=65536:65536", "--security-opt", "no-new-privileges", "--cap-drop", "NET_RAW");
  // The container's only job is to stay up for `ttlSeconds`; commands run beside it with `docker exec`.
  args.push(opts.image, "sleep", String(opts.ttlSeconds));
  return args;
}

/** Run `script` with bash if the image has it, else sh; under coreutils/busybox `timeout` when there is one. */
export function dockerShell(script: string, timeoutSeconds?: number): string[] {
  const limit = timeoutSeconds ? `command -v timeout >/dev/null 2>&1 && t="timeout -s KILL ${timeoutSeconds}" || t=""; ` : `t=""; `;
  return ["sh", "-c", `${limit}command -v bash >/dev/null 2>&1 && exec $t bash -c "$1"; exec $t sh -c "$1"`, "sh", script];
}

export { pickVmRuntime };

const quiet = () => new AbortController().signal;
const decode = (b: Uint8Array) => new TextDecoder().decode(b);

const dockerChecks = new Map<string, { at: number; up: Promise<boolean> }>();

/** Whether a Docker daemon answers (checked at most every 30 seconds). */
export function dockerAvailable(docker = "docker"): Promise<boolean> {
  const hit = dockerChecks.get(docker);
  if (hit && Date.now() - hit.at < 30_000) return hit.up;
  const up = spawnProgram([docker, "version", "--format", "{{.Server.Version}}"], { timeoutMs: 5_000, signal: quiet() }).then(
    (r) => r.exitCode === 0 && !r.timedOut,
    () => false,
  );
  dockerChecks.set(docker, { at: Date.now(), up });
  return up;
}

async function dockerRuntimes(docker: string): Promise<string[]> {
  const r = await spawnProgram([docker, "info", "--format", "{{json .Runtimes}}"], { timeoutMs: 10_000, signal: quiet() }).catch(() => undefined);
  try {
    return r && r.exitCode === 0 ? Object.keys(JSON.parse(decode(r.out)) as object) : [];
  } catch {
    return [];
  }
}

/**
 * An egress allowlist: an internal network with no route out, and a proxy container on it (and on
 * Docker's default network) that lets through only connections to `hosts`.
 */
async function startProxy(call: ToolCall, docker: string, hosts: string[], ttlSeconds: number, signal: AbortSignal) {
  const tag = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const network = `halo-net-${tag}`;
  const name = `halo-proxy-${tag}`;
  const run = (args: string[], timeoutMs = 60_000) => spawnProgram([docker, ...args], { timeoutMs, signal });
  const cleanup = async () => {
    await spawnProgram([docker, "rm", "--force", name], { timeoutMs: 15_000, signal: quiet() }).catch(() => {});
    await spawnProgram([docker, "network", "rm", network], { timeoutMs: 15_000, signal: quiet() }).catch(() => {});
  };
  const must = (r: { exitCode: number; err: string; timedOut: boolean }, what: string) => {
    if (r.exitCode !== 0 || r.timedOut) throw new HaloError(`${call.tool.name}: couldn't set up the sandbox's allowed hosts (${what}): ${r.err.trim() || "failed"}`, { code: "TOOL_FAILED" });
  };
  try {
    // --internal leaves no route out, but the bridge's gateway is still the host: isolate it, or a
    // sandbox could reach services listening on the host. (Docker before 28 doesn't know the
    // option; there the network is only internal.)
    const create = ["network", "create", "--internal", "--label", "created-by=halo", ...(call.runId ? ["--label", `halo.run=${call.runId}`] : [])];
    const isolated = await run([...create, "-o", "com.docker.network.bridge.gateway_mode_ipv4=isolated", "-o", "com.docker.network.bridge.gateway_mode_ipv6=isolated", network]);
    if (isolated.exitCode !== 0) must(await run([...create, network]), "network");
    const script = `${PROXY_SCRIPT}\nsetTimeout(() => process.exit(0), ${ttlSeconds * 1000});`;
    must(
      await run(
        ["run", "--detach", "--rm", "--name", name, "--label", "created-by=halo", ...(call.runId ? ["--label", `halo.run=${call.runId}`] : []), "--env", `HALO_HOSTS=${JSON.stringify(hosts)}`, "--memory", "256m", "--memory-swap", "256m", "--cpus", "0.5", "--pids-limit", "128", "--security-opt", "no-new-privileges", "--cap-drop", "ALL", "--read-only", "--tmpfs", "/tmp", "--user", "65534:65534", PROXY_IMAGE, "bun", "-e", script],
        300_000,
      ),
      `starting the proxy from ${PROXY_IMAGE}`,
    );
    must(await run(["network", "connect", "--alias", "halo-proxy", network, name]), "network connect");
    const deadline = Date.now() + 30_000;
    for (;;) {
      const logs = await run(["logs", name], 10_000);
      if (decode(logs.out).includes('"ready":true')) break;
      if (Date.now() > deadline) throw new HaloError(`${call.tool.name}: the sandbox's proxy didn't start: ${logs.err.trim() || "no output"}`, { code: "TOOL_FAILED" });
      await Bun.sleep(100);
    }
  } catch (e) {
    await cleanup();
    throw e;
  }
  let seen = 0;
  return {
    network,
    cleanup,
    /** Hosts refused since the last time this was asked. */
    async blocked(): Promise<string[]> {
      const r = await spawnProgram([docker, "logs", name], { timeoutMs: 10_000, signal: quiet() }).catch(() => undefined);
      if (!r) return [];
      const hosts = decode(r.out)
        .split("\n")
        .flatMap((l) => {
          try {
            const j = JSON.parse(l) as { blocked?: string };
            return typeof j.blocked === "string" ? [j.blocked] : [];
          } catch {
            return [];
          }
        });
      const fresh = hosts.slice(seen);
      seen = hosts.length;
      return [...new Set(fresh)];
    },
  };
}

/**
 * The network sandboxes without hosts: share: like Docker's default, with a way out, except that
 * containers on it can't reach one another (best-of-N branches, other runs, your own containers).
 */
const SANDBOX_NETWORK = "halo-sandboxes";

async function sandboxNetwork(call: ToolCall, docker: string, signal: AbortSignal): Promise<void> {
  const has = await spawnProgram([docker, "network", "inspect", "--format", "{{.Name}}", SANDBOX_NETWORK], { timeoutMs: 15_000, signal });
  if (has.exitCode === 0) return;
  const r = await spawnProgram([docker, "network", "create", "--label", "created-by=halo", "-o", "com.docker.network.bridge.enable_icc=false", SANDBOX_NETWORK], { timeoutMs: 60_000, signal });
  if (r.exitCode !== 0 && !/already exists/i.test(r.err)) throw new HaloError(`${call.tool.name}: couldn't set up the sandboxes' network: ${r.err.trim() || "docker network create failed"}`, { code: "TOOL_FAILED" });
}

/** `hosts:` on a declaration: the hosts a sandbox may reach, or undefined for no allowlist. */
function hostList(call: ToolCall): string[] | undefined {
  const raw = call.config("hosts");
  if (raw === undefined || raw === null) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const h of list) if (typeof h !== "string" || !HOST_PATTERN.test(h)) throw configError(call, `hosts: ${JSON.stringify(h)} is not a host name like "pypi.org" or "*.pythonhosted.org"`);
  return [...new Set(list as string[])].map((h) => h.toLowerCase());
}

/** `files:` on a declaration: the paths (inside `from:`) the sandbox gets and may write back, or undefined for all. */
function fileList(call: ToolCall): string[] | undefined {
  const raw = call.config("files");
  if (raw === undefined || raw === null) return undefined;
  if (call.config("from") === undefined) throw configError(call, `files: picks paths from the project that from: copies in; add from: "." (or the folder they're in)`);
  const list = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const f of list) {
    const p = typeof f === "string" ? scopePath(f) : undefined;
    if (p === undefined) throw configError(call, `files: ${JSON.stringify(f)} should be a path inside from:, like "src/billing" (no leading /, no ..)`);
    out.push(p);
  }
  return [...new Set(out)];
}

/** `secrets:` on a declaration: the environment variables to set for each command, with their values. */
function secretValues(call: ToolCall, services: ToolServices): Map<string, string> | undefined {
  const raw = call.config("secrets");
  if (raw === undefined || raw === null) return undefined;
  const env = services.env ?? process.env;
  const out = new Map<string, string>();
  for (const n of Array.isArray(raw) ? raw : [raw]) {
    // Never echo the entry: secrets: [Env.KEY] puts the value itself here.
    if (typeof n !== "string" || !SECRET_NAME.test(n)) throw configError(call, `secrets: each entry should be the name of an environment variable, like "STRIPE_TEST_KEY" (not Env.STRIPE_TEST_KEY, which is its value)`);
    if (RESERVED_SECRET.test(n)) throw configError(call, `secrets: ${n} can't be a secret: it changes how the sandbox or Docker itself runs`);
    const value = env[n];
    if (value === undefined || value === "") {
      // A key can look like a name (sk_test_51abc…): don't echo one that's really a value.
      if (Object.values(env).includes(n)) throw configError(call, `secrets: an entry is the value of an environment variable, not its name; write secrets: ["NAME"], not secrets: [Env.NAME]`);
      throw configError(call, `secrets: ${n} is not set in Halo's environment`);
    }
    out.set(n, value);
  }
  return out;
}

// mask() is shared (secret-mask.ts): the runtime masks what it read from Env.* the same way.
// Here it's the backstop for secrets: values a sandbox sends back. This catches accidents, not a
// determined agent: pair secrets: with hosts:.
export { mask };

/** The name of a secret whose value is in `bytes`, if any (checked as text, ignoring case). */
function secretIn(bytes: Uint8Array, secrets: Map<string, string> | undefined): string | undefined {
  if (!secrets) return undefined;
  const text = Buffer.from(bytes).toString("latin1").toLowerCase();
  for (const [name, value] of secrets) {
    const v = value.trim().toLowerCase();
    if (v.length >= 4 && text.includes(Buffer.from(v, "utf8").toString("latin1"))) return name;
  }
  return undefined;
}

/** A local path (relative to root) as a path inside `from:`, if it is inside it. */
function insideFrom(rel: string, from: string): string | undefined {
  if (from === "." || from === "") return rel;
  return rel === from ? "." : rel.startsWith(from + "/") ? rel.slice(from.length + 1) : undefined;
}

/**
 * Refuse to copy a credential file (.env, a private key, .npmrc...) to or from the remote computer
 * unless the declaration names it: allowFiles: ["deploy/.env"], or, for a sandbox, files: exactly.
 * `asked` is the path as the call gave it, `rel` where it leads (through any symlink).
 */
function checkCredential(call: ToolCall, asked: unknown, rel: string, what: string): void {
  if (!credentialFile(rel) && !(typeof asked === "string" && credentialFile(asked))) return;
  const norm = (p: string) => posix.normalize(p.replace(/\\/g, "/")).replace(/^\.\//, "");
  const allowed = stringList(call, "allowFiles") ?? [];
  if (allowed.some((p) => norm(p) === norm(rel))) return;
  const files = call.config("files") !== undefined ? fileList(call) : undefined;
  if (files && call.config("from") !== undefined) {
    const inner = insideFrom(rel, confine(call, workspaceRoot(call, call.config("root"), false), call.config("from")).rel);
    if (inner !== undefined && files.includes(inner)) return;
  }
  throw new HaloError(`${call.tool.name}: ${rel} looks like a credential file (a key, .env or token file), so it isn't ${what} the remote computer unless the declaration names it: allowFiles: ["${rel}"]`, { code: "TOOL_ARGUMENT" });
}

/** Refuse a local path outside the sandbox's `files:` (when it has them). */
function checkFiles(call: ToolCall, rel: string, what: string): void {
  const files = fileList(call);
  if (!files) return;
  const from = confine(call, workspaceRoot(call, call.config("root"), false), call.config("from")).rel;
  const inner = insideFrom(rel, from);
  if (inner === undefined || !inFiles(inner, files)) {
    throw new HaloError(`${call.tool.name}: ${what} ${rel} is outside the sandbox's files: ${files.map((f) => (from === "." ? f : `${from}/${f}`)).join(", ")}`, { code: "TOOL_ARGUMENT" });
  }
}

let snapshots = 0;
/** Snapshots this process made, and the run each belongs to: removed when the run ends, unless pinned. */
const made = new Map<string, { docker: string; runId: string }>();
/** Snapshots a @checkpoint recorded: kept after the run, for `halo rewind`. */
const pinned = new Set<string>();
/** Snapshots a pause recorded: kept until the run resumes (perhaps in another process, which then keeps them). */
const paused = new Set<string>();

/** Remove a run's snapshots nothing will need again (forks, superseded saves). */
async function dropSnapshots(runId?: string): Promise<void> {
  const drop = [...made].filter(([ref, o]) => (runId === undefined || o.runId === runId) && !pinned.has(ref) && !paused.has(ref));
  for (const [ref] of drop) made.delete(ref);
  const byDocker = new Map<string, string[]>();
  for (const [ref, o] of drop) byDocker.set(o.docker, [...(byDocker.get(o.docker) ?? []), ref]);
  for (const [docker, refs] of byDocker) {
    // An empty docker is an unkernel snapshot: a file, not an image.
    if (!docker) removeSnapshots(refs);
    else await spawnProgram([docker, "rmi", ...refs], { timeoutMs: 60_000, signal: quiet() }).catch(() => {});
  }
}

async function dockerMachine(call: ToolCall, signal: AbortSignal, from?: string, secrets?: Map<string, string>): Promise<Machine> {
  const docker = (call.config("docker") as string | undefined) ?? "docker";
  const image = from ?? (call.config("image") as string | undefined) ?? "python:3.12-slim";
  if (typeof image !== "string" || !IMAGE_RE.test(image)) throw configError(call, `"${image}" is not a Docker image name`);
  const memory = String(call.config("memory") ?? "2g");
  if (!/^\d+(\.\d+)?[bkmg]?$/i.test(memory)) throw configError(call, `memory: "${memory}" should look like "512m" or "2g"`);
  const cpusRaw = call.config("cpus") ?? 2;
  const cpus = typeof cpusRaw === "number" ? cpusRaw : Number(cpusRaw);
  if (!Number.isFinite(cpus) || cpus <= 0) throw configError(call, `cpus: must be a positive number`);
  const ttl = intArg(call, "ttl_minutes", call.config("ttl_minutes"), 30, 1, 24 * 60);
  const pids = intArg(call, "pids", call.config("pids"), 512, 16, 65_536);
  const netRaw = call.config("network") ?? true;
  if (netRaw !== true && netRaw !== false && netRaw !== "none") throw configError(call, `network: is true or false, not ${JSON.stringify(netRaw)}`);
  const network = netRaw === true;
  const startMs = intArg(call, "start_timeout_ms", call.config("start_timeout_ms"), 300_000, 1_000, 1_800_000);
  const hosts = hostList(call);
  if (hosts && !network) throw configError(call, `hosts: lets the sandbox reach those hosts, and network: false cuts it off from all of them; use one or the other`);

  let runtime = call.config("runtime") as string | undefined;
  if (runtime !== undefined && (typeof runtime !== "string" || !/^[\w.-]+$/.test(runtime))) throw configError(call, `runtime: "${runtime}" is not a container runtime name`);
  const isolation = call.config("isolation") ?? "container";
  if (isolation !== "container" && isolation !== "vm") throw configError(call, `isolation: is "container" or "vm", not ${JSON.stringify(isolation)}`);
  if (isolation === "vm" && !runtime) {
    const names = await dockerRuntimes(docker);
    runtime = pickVmRuntime(names);
    if (!runtime) {
      throw configError(
        call,
        `isolation: "vm" needs a runtime registered with Docker that gives each container its own kernel, such as gVisor (runsc) or Kata Containers; this Docker has ${names.join(", ") || "none it reports"}. Or use Remote("e2b") or Remote("daytona"), which run each sandbox in its own VM.`,
      );
    }
  }

  const proxy = hosts ? await startProxy(call, docker, hosts, ttl * 60, signal) : undefined;
  if (!proxy && network) await sandboxNetwork(call, docker, signal);
  const proxyEnv = proxy ? Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].map((k) => [k, PROXY_URL]).concat([["NO_PROXY", "localhost,127.0.0.1"], ["no_proxy", "localhost,127.0.0.1"]])) : undefined;
  let started;
  try {
    started = await spawnProgram([docker, ...dockerRunArgs({ image, ttlSeconds: ttl * 60, network: proxy ? proxy.network : network ? SANDBOX_NETWORK : false, memory, cpus, pids, runId: call.runId, runtime, env: proxyEnv })], { timeoutMs: startMs, signal });
  } catch (e) {
    await proxy?.cleanup();
    throw e;
  }
  const id = decode(started.out).trim().split("\n").pop()?.trim() ?? "";
  if (started.timedOut || started.exitCode !== 0 || !/^[0-9a-f]{12,64}$/.test(id)) {
    await proxy?.cleanup();
    if (started.timedOut) throw new TimeoutError(`${call.tool.name}: the Docker container didn't start in time (pulling ${image}?)`);
    const why = started.err.trim() || "docker run failed";
    const hint = /Cannot connect to the Docker daemon|docker daemon/i.test(why) ? " Is Docker running?" : "";
    throw new HaloError(`${call.tool.name}: couldn't start a Docker sandbox from ${image}: ${why}${hint}`, { code: "TOOL_FAILED" });
  }

  // A command's stderr is the sandbox's to write, so text that looks like Docker's own error isn't
  // proof: ask Docker whether the container is still running before calling it gone.
  const daemonError = async (r: { exitCode: number; err: string }) => {
    if (r.exitCode === 0 || !/No such container|is not running|Error response from daemon|Cannot connect to the Docker daemon/i.test(r.err)) return undefined;
    const state = await spawnProgram([docker, "inspect", "--format", "{{.State.Running}}", id], { timeoutMs: 15_000, signal: quiet() }).catch(() => undefined);
    if (state && state.exitCode === 0 && decode(state.out).trim() === "true") return undefined;
    const why = !state || state.timedOut ? "Docker didn't answer" : state.exitCode === 0 || /No such/i.test(state.err) ? `No such container, or it has stopped (it stops after ttl_minutes: ${ttl})` : state.err.trim() || "Docker didn't answer";
    return new HaloError(`${call.tool.name}: the Docker sandbox ${id.slice(0, 12)} is unavailable: ${why}`, { code: "TOOL_FAILED" });
  };
  const tool = call.tool.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40) || "sandbox";

  return {
    backend: "docker",
    id: id.slice(0, 12),
    async exec(command, opts) {
      const seconds = Math.max(1, Math.ceil(opts.timeoutMs / 1000));
      const began = Date.now();
      // The in-container `timeout` stops the command; the client-side limit is a backstop.
      // Secrets go in by name (--env NAME), their values only in docker's own environment: not in
      // any command line, and not in the container's config, so docker commit never saves them.
      const names = [...(secrets?.keys() ?? [])].flatMap((n) => ["--env", n]);
      const r = await spawnProgram([docker, "exec", ...names, id, ...dockerShell(prelude(opts.cwd, opts.env) + command, seconds)], {
        timeoutMs: opts.timeoutMs + 5_000,
        signal: opts.signal,
        env: secrets ? Object.fromEntries(secrets) : undefined,
      });
      const e = await daemonError(r);
      if (e && !r.timedOut) throw e;
      // `timeout -s KILL` exits 137 (124 for some builds); either way it ran out the clock.
      const killed = (r.exitCode === 124 || r.exitCode >= 128 || r.exitCode < 0) && Date.now() - began >= opts.timeoutMs - 250;
      const blocked = proxy ? await proxy.blocked() : [];
      return { stdout: decode(r.out), stderr: r.err, exitCode: r.exitCode, timedOut: r.timedOut || killed, ...(blocked.length ? { blocked } : {}) };
    },
    async read(path, sig, o) {
      const r = await spawnProgram([docker, "exec", id, "cat", "--", path], { timeoutMs: o?.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: sig, maxOut: o?.maxBytes });
      if (r.over) throw sandboxFail(call, `${path} is over ${o!.maxBytes} bytes`);
      if (r.timedOut) throw new TimeoutError(`${call.tool.name}: reading ${path} took longer than ${o?.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms`);
      const e = await daemonError(r);
      if (e) throw e;
      if (r.exitCode !== 0) throw sandboxFail(call, r.err.trim() || `can't read ${path}`);
      return r.out;
    },
    async write(path, bytes, sig, o) {
      const dir = posix.dirname(path);
      const script = `${dir === "." ? "" : `mkdir -p -- ${q(dir)} && `}cat > ${q(path)}`;
      const r = await spawnProgram([docker, "exec", "--interactive", id, "sh", "-c", script], { stdin: bytes, timeoutMs: o?.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: sig });
      if (r.timedOut) throw new TimeoutError(`${call.tool.name}: writing ${path} took longer than ${o?.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms`);
      const e = await daemonError(r);
      if (e) throw e;
      if (r.exitCode !== 0) throw sandboxFail(call, r.err.trim() || `can't write ${path}`);
    },
    async snapshot() {
      const ref = `halo-sandbox:${(call.runId ?? "run").slice(0, 8)}-${tool}-${Date.now().toString(36)}${(snapshots++).toString(36)}`;
      const labels = ["--change", "LABEL created-by=halo", ...(call.runId ? ["--change", `LABEL halo.run=${call.runId}`] : [])];
      const r = await spawnProgram([docker, "commit", ...labels, id, ref], { timeoutMs: 300_000, signal: quiet() });
      const e = await daemonError(r);
      if (e) throw e;
      if (r.exitCode !== 0) throw sandboxFail(call, `couldn't snapshot the sandbox: ${r.err.trim() || "docker commit failed"}`);
      made.set(ref, { docker, runId: call.runId ?? "" });
      return ref;
    },
    async close() {
      await spawnProgram([docker, "rm", "--force", id], { timeoutMs: 15_000, signal: quiet() }).catch(() => {});
      await proxy?.cleanup();
    },
  };
}

// ── Sessions: one sandbox per (tool, run, branch) ──

/** The files a sandbox started with (from `from:`), to tell what it changed. */
interface Baseline {
  /** The local folder they came from, relative to root. */
  from: string;
  hashes: Map<string, string>;
  content: Map<string, Uint8Array>;
}

interface Session {
  tool: string;
  runId: string;
  /** "" for the run itself; "3.0", "3.0/5.2"… for the branches of a fan-out (Docker only). */
  branch: string;
  machine: Promise<Machine>;
  /** Changed since `image` was saved. */
  dirty: boolean;
  /** The snapshot (or image) that holds this sandbox's files as of its last save. */
  image?: string;
  saving?: Promise<string | undefined>;
  baseline?: Baseline;
  /** secrets: values, masked in what comes back. */
  secrets?: Map<string, string>;
}

/** Where a new sandbox starts from, instead of its declared image. */
interface Seed {
  image: string;
  baseline?: Baseline;
}

const sessions = new Map<string, Session>();
/** Set by rewind, resume and keep: the next sandbox for (tool, run, branch) starts from this. */
const seeds = new Map<string, Seed>();
/** The sandboxes each branch of a fan-out ended with, for `keep(fork: n)`, by (tool, run, the fan-out's own branch). */
const forks = new Map<string, Seed[]>();
/** What `Remote("auto")` chose, by (tool, run), so a run doesn't switch backends halfway. */
const autoChoices = new Map<string, Promise<"docker" | "e2b" | "daytona" | "unkernel">>();

const sKey = (tool: string, runId: string, branch = "") => `${tool}\0${runId}\0${branch}`;
const parentBranch = (branch: string) => (branch.includes("/") ? branch.slice(0, branch.lastIndexOf("/")) : "");
/**
 * A branch a `within` scope began (its last part starts with "@"): its sandboxes start fresh,
 * never as a fork of one from outside the scope, which may hold files the scope doesn't allow.
 */
const scopeBoundary = (branch: string) => branch.slice(branch.lastIndexOf("/") + 1).startsWith("@");
/** The innermost scope a branch is in ("3.0/@3/1.2" is in "3.0/@3"), or "" for none. */
const scopeOf = (branch: string) => {
  const parts = branch.split("/");
  const last = parts.findLastIndex((p) => p.startsWith("@"));
  return last < 0 ? "" : parts.slice(0, last + 1).join("/");
};

/** Save a session's files and return the snapshot (or the last one, when nothing changed since). */
function save(s: Session): Promise<string | undefined> {
  if (s.saving) return s.saving;
  s.saving = (async () => {
    const m = await s.machine;
    if (!m.snapshot) return undefined;
    if (!s.dirty && s.image) return s.image;
    s.dirty = false;
    try {
      s.image = await m.snapshot();
    } catch (e) {
      s.dirty = true;
      throw e;
    }
    return s.image;
  })().finally(() => (s.saving = undefined));
  return s.saving;
}

async function closeSession(key: string): Promise<void> {
  const s = sessions.get(key);
  if (!s) return;
  sessions.delete(key);
  await s.machine.then((m) => m.close(), () => {});
}

/** Delete sandboxes: all of them, or one run's (when it ends). Snapshots stay, for rewind. */
export async function closeRemoteSessions(runId?: string): Promise<void> {
  const keys = [...sessions.values()].filter((s) => runId === undefined || s.runId === runId).map((s) => sKey(s.tool, s.runId, s.branch));
  for (const map of [seeds, forks, autoChoices]) for (const k of [...map.keys()]) if (runId === undefined || k.split("\0")[1] === runId) map.delete(k);
  await Promise.all(keys.map(closeSession));
  await dropSnapshots(runId);
}

/**
 * Snapshot a run's sandboxes that can be (Docker): tool name → snapshot. Only sandboxes that changed
 * since their last snapshot are saved again. For @checkpoint, so `halo rewind` can restore them.
 */
export async function snapshotRemoteSessions(runId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const s of [...sessions.values()].filter((x) => x.runId === runId && x.branch === "")) {
    const image = await save(s).catch(() => undefined);
    if (image) (out[s.tool] = image), pinned.add(image);
  }
  return out;
}

/**
 * For a run that pauses: snapshot its Docker sandboxes and stop them, so a pause that lasts days
 * holds no containers. Returns tool → snapshot, for seedRemoteSessions when it resumes. Cloud
 * sandboxes can't be saved this way and stay up, as before.
 */
export async function suspendRemoteSessions(runId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const s of [...sessions.values()].filter((x) => x.runId === runId)) {
    const m = await s.machine.catch(() => undefined);
    // A pause can last days: a shared SSH connection isn't kept open for it. The next call makes a new one.
    if (m?.backend === "ssh") {
      await closeSession(sKey(s.tool, s.runId, s.branch));
      continue;
    }
    if (!m?.snapshot) continue;
    const image = s.branch === "" ? await save(s).catch(() => undefined) : undefined;
    // Pinned: the run may resume in another process, which can't know to remove it.
    if (image) (out[s.tool] = image), paused.add(image);
    await closeSession(sKey(s.tool, s.runId, s.branch));
  }
  return out;
}

/** Start a run's next sandboxes from these snapshots (tool name → snapshot): after rewind or resume. */
export function seedRemoteSessions(runId: string, images: Record<string, string> | undefined): void {
  for (const [tool, image] of Object.entries(images ?? {})) {
    // A pause's snapshot has done its job once the run resumes from it.
    paused.delete(image);
    if (!sessions.has(sKey(tool, runId))) seeds.set(sKey(tool, runId), { image });
  }
}

/**
 * Whether any of these fan-out branches (or a branch nested in one) has a sandbox of its own in
 * this run. Those aren't kept while a run waits, so a fan-out with one can't pause.
 */
export function remoteBranchesOpen(runId: string, branches: string[]): boolean {
  return [...sessions.values()].some((s) => s.runId === runId && s.branch !== "" && branches.some((b) => s.branch === b || s.branch.startsWith(`${b}/`)));
}

/**
 * A fan-out ended: snapshot and stop the sandboxes its branches forked, keeping the snapshots so
 * `keep(fork: n)` can carry one branch's work on. `branches` are the branch keys, in order.
 */
export async function endRemoteBranches(runId: string, branches: string[]): Promise<void> {
  if (!branches.length) return;
  const parent = parentBranch(branches[0]!);
  const tools = new Set([...sessions.values()].filter((s) => s.runId === runId && branches.includes(s.branch)).map((s) => s.tool));
  for (const tool of tools) {
    const kept: Seed[] = [];
    await Promise.all(
      branches.map(async (b, i) => {
        // Branches nested in this one end with it too.
        const own = [...sessions.values()].filter((s) => s.runId === runId && s.tool === tool && (s.branch === b || s.branch.startsWith(`${b}/`)));
        const s = own.find((x) => x.branch === b);
        if (s) {
          const image = await save(s).catch(() => undefined);
          if (image) kept[i] = { image, baseline: s.baseline };
        }
        await Promise.all(own.map((x) => closeSession(sKey(x.tool, x.runId, x.branch))));
      }),
    );
    forks.set(sKey(tool, runId, parent), kept);
  }
}

/**
 * A `within` scope's stage ended: delete the sandboxes made in it (`branch` and the branches
 * inside it). Nothing is kept for `keep(fork:)` outside it: a silo's sandbox doesn't outlive it.
 */
export async function endRemoteScope(runId: string, branch: string): Promise<void> {
  const inside = (b: string) => b === branch || b.startsWith(`${branch}/`);
  for (const map of [seeds, forks]) for (const k of [...map.keys()]) if (k.split("\0")[1] === runId && inside(k.split("\0")[2] ?? "")) map.delete(k);
  const own = [...sessions.values()].filter((s) => s.runId === runId && inside(s.branch));
  await Promise.all(own.map((s) => closeSession(sKey(s.tool, s.runId, s.branch))));
}

/**
 * `Remote("auto")`: Docker when it's running (with a VM runtime, for isolation: "vm"), else E2B, else
 * Daytona, and only then, as a last resort, unkernel: when `unkernel` says the package is installed and
 * this runtime can run it. It is left out unless a caller passes it, and resolveBackend does not for a
 * declaration it can't serve (image:, secrets:, isolation: "vm").
 */
export async function chooseSandbox(opts: { docker: string; isolation?: unknown; env: Record<string, string | undefined>; apiKey?: unknown; unkernel?: () => Promise<boolean> }): Promise<"docker" | "e2b" | "daytona" | "unkernel" | undefined> {
  if (await dockerAvailable(opts.docker)) {
    if (opts.isolation !== "vm" || pickVmRuntime(await dockerRuntimes(opts.docker))) return "docker";
  }
  if (opts.env.E2B_API_KEY) return "e2b";
  if (opts.env.DAYTONA_API_KEY) return "daytona";
  if (opts.unkernel && (await opts.unkernel())) return "unkernel";
  return undefined;
}

async function resolveBackend(call: ToolCall, services: ToolServices): Promise<"ssh" | "e2b" | "daytona" | "docker" | "unkernel"> {
  const backend = backendOf(call.config(0));
  if (!backend) throw configError(call, `needs a host or a sandbox service, e.g. Remote("deploy@build.example.com"), Remote("e2b") or Remote("docker")`);
  if (backend !== "auto") return backend;
  const key = `${call.tool.name}\0${call.runId ?? ""}`;
  let choice = autoChoices.get(key);
  if (!choice) {
    // unkernel is a last resort, and only for a declaration it can honour: no image, no secrets, no hypervisor.
    const lastResort = call.config("image") === undefined && call.config("secrets") === undefined && call.config("isolation") !== "vm";
    choice = chooseSandbox({ docker: (call.config("docker") as string | undefined) ?? "docker", isolation: call.config("isolation"), env: services.env ?? process.env, unkernel: lastResort ? unkernelUsable : undefined }).then((c) => {
      if (c) return c;
      const vm = call.config("isolation") === "vm";
      throw configError(
        call,
        `Remote("auto") found no sandbox to use: ${vm ? "Docker isn't running or has no VM runtime (gVisor or Kata)" : "Docker isn't running"}, and neither E2B_API_KEY nor DAYTONA_API_KEY is set${lastResort ? ", and the unkernel package isn't installed (or this runtime can't run it)" : ""}`,
      );
    });
    autoChoices.set(key, choice);
    choice.catch(() => autoChoices.get(key) === choice && autoChoices.delete(key));
  }
  return choice;
}

async function session(call: ToolCall, services: ToolServices): Promise<Session> {
  const backend = await resolveBackend(call, services);
  if (backend === "ssh") {
    for (const k of ["files", "secrets"]) if (call.config(k) !== undefined) throw configError(call, `${k}: is for sandboxes, not a machine over SSH`);
    const reuse = reuseSetting(call);
    // A shared connection belongs to one run and one tool: never to a call that has no run (nothing would end it).
    if (!reuse || !call.runId) return { tool: call.tool.name, runId: "", branch: "", machine: Promise.resolve(sshMachine(call, call.config(0) as string)), dirty: false };
    // A fan-out's branches share the run's connection: the key has no branch.
    const key = sKey(call.tool.name, call.runId);
    const existing = sessions.get(key);
    if (existing) return existing;
    const made: Session = { tool: call.tool.name, runId: call.runId, branch: "", machine: Promise.resolve(sshMachine(call, call.config(0) as string, true)), dirty: false };
    sessions.set(key, made);
    return made;
  }
  if (call.config("reuse") !== undefined) throw configError(call, `reuse: shares a connection to a machine over SSH, and ${backend} is a sandbox`);
  const runId = call.runId ?? "";
  // Only Docker and unkernel sandboxes fork; a fan-out's branches share one E2B or Daytona sandbox, as they always
  // have, except that each `within` scope gets its own (never the run's, made without its limits).
  const branch = backend === "docker" || backend === "unkernel" ? (call.branch ?? "") : scopeOf(call.branch ?? "");
  const key = sKey(call.tool.name, runId, branch);
  const existing = sessions.get(key);
  if (existing) return existing;

  const s: Session = { tool: call.tool.name, runId, branch, dirty: false, machine: undefined as unknown as Promise<Machine> };
  sessions.set(key, s);
  s.machine = (async () => {
    // Not the call's own signal: the sandbox outlives the call that created it.
    // Docker may have to pull the image first; it has its own start_timeout_ms.
    const create = AbortSignal.timeout(backend === "docker" ? 1_800_000 : 180_000);
    let seed = seeds.get(key);
    seeds.delete(key);
    if (!seed && branch && !scopeBoundary(branch)) {
      // A branch of a fan-out starts as a copy of the sandbox the fan-out started from, if there is
      // one, looking no further out than the scope it is in.
      for (let b = parentBranch(branch); ; b = parentBranch(b)) {
        const parent = sessions.get(sKey(call.tool.name, runId, b));
        if (parent) {
          const image = await save(parent);
          if (image) seed = { image, baseline: parent.baseline };
          break;
        }
        if (b === "" || scopeBoundary(b)) break;
      }
    }
    if (backend !== "docker" && backend !== "unkernel" && call.config("hosts") !== undefined) throw configError(call, `hosts: is enforced by Docker and unkernel sandboxes, and this one is ${backend}; use Remote("docker"), or drop hosts:`);
    if (backend !== "docker" && call.config("secrets") !== undefined) {
      throw configError(call, backend === "unkernel" ? `secrets: is enforced by Docker sandboxes; an unkernel sandbox's snapshots hold all of its memory, so it can't promise to keep a secret out of them. Use Remote("docker"), or drop secrets:` : `secrets: is enforced by Docker sandboxes, and this one is ${backend}; use Remote("docker"), or drop secrets:`);
    }
    fileList(call); // check files: before starting anything
    s.secrets = secretValues(call, services);
    const m =
      backend === "e2b"
        ? await e2bMachine(call, services, create)
        : backend === "daytona"
          ? await daytonaMachine(call, services, create)
          : backend === "unkernel"
            ? await unkernelMachine(
                { ...unkernelOptions(call, hostList(call)), tool: call.tool.name, dir: snapshotDir(services.env ?? process.env), from: seed?.image, onSnapshot: (ref) => made.set(ref, { docker: "", runId }) },
                create,
              )
            : await dockerMachine(call, create, seed?.image, s.secrets);
    s.image = seed?.image;
    try {
      const from = call.config("from");
      if (seed) s.baseline = seed.baseline ?? (from !== undefined ? localBaseline(call, from) : undefined);
      else if (from !== undefined) {
        s.baseline = localBaseline(call, from);
        await copyIn(call, m, s.baseline, create);
      }
    } catch (e) {
      await m.close();
      throw e;
    }
    return m;
  })();
  s.machine.catch(() => sessions.get(key) === s && sessions.delete(key));
  return s;
}

// ── A project in, its changes out ──

const MAX_PROJECT_FILES = 20_000;

/** Read `from:` (a local folder inside root) as the files a sandbox starts with. */
function localBaseline(call: ToolCall, from: unknown): Baseline {
  if (typeof from !== "string" || !from) throw configError(call, `from: is a local folder to copy into the sandbox, e.g. from: "."`);
  const root = workspaceRoot(call, call.config("root"), false);
  const dir = confine(call, root, from);
  const only = fileList(call);
  // Credential files stay behind unless files: names them exactly: a secret goes in through
  // secrets:, where AllowSecrets limits it and output masks it.
  const files = projectFiles(dir.abs).filter((p) => (only ? inFiles(p, only) : true) && (!credentialFile(p) || !!only?.includes(p)));
  if (files.length > MAX_PROJECT_FILES) throw configError(call, `from: "${from}" has ${files.length} files; a sandbox takes at most ${MAX_PROJECT_FILES}`);
  const hashes = new Map<string, string>();
  const content = new Map<string, Uint8Array>();
  let total = 0;
  for (const rel of files) {
    const bytes = new Uint8Array(readFileSync(`${dir.abs}/${rel}`));
    total += bytes.length;
    if (total > MAX_FILE) throw configError(call, `from: "${from}" is over ${MAX_FILE} bytes`);
    hashes.set(rel, sha256Hex(bytes));
    content.set(rel, bytes);
  }
  return { from: dir.rel, hashes, content };
}

/** Copy a baseline's files into a new sandbox's home folder, as one archive. */
async function copyIn(call: ToolCall, m: Machine, base: Baseline, signal: AbortSignal): Promise<void> {
  if (!base.content.size) return;
  const root = workspaceRoot(call, call.config("root"), false);
  const files = [...base.content].map(([path, bytes]) => {
    let mode = 0o644;
    try {
      if (statSync(`${root}/${base.from}/${path}`).mode & 0o111) mode = 0o755;
    } catch {}
    return { path, bytes, mode };
  });
  await m.write(".halo-seed.tar", tarball(files), signal);
  const r = await m.exec("tar -xf .halo-seed.tar; s=$?; rm -f .halo-seed.tar; exit $s", { env: {}, timeoutMs: 300_000, signal });
  if (r.exitCode !== 0) throw sandboxFail(call, `couldn't unpack ${base.from} in the sandbox: ${(r.stderr || r.stdout).trim()}`);
}

/**
 * What the sandbox changed, compared with what it started with (nothing, without `from:`). With
 * files:, changes elsewhere (build output, caches, stray edits) are listed apart as `outside`.
 */
async function changes(call: ToolCall, s: Session, m: Machine, under?: string): Promise<{ files: FileChange[]; outside: string[] }> {
  const r = await m.exec(hashCommand(), { env: {}, timeoutMs: 300_000, signal: call.signal });
  if (r.exitCode !== 0 && !r.stdout) throw sandboxFail(call, `couldn't list the sandbox's files: ${r.stderr.trim()}`);
  let all = compareTrees(s.baseline?.hashes ?? new Map(), parseHashes(r.stdout));
  const prefix = under ? under.replace(/^\.\/|\/+$/g, "") + "/" : undefined;
  if (prefix && prefix !== "./") all = all.filter((c) => c.path.startsWith(prefix));
  const only = fileList(call);
  // A credential file the project kept back (a .env the sandbox wrote, say) is never written over
  // the real one: it counts as outside, like changes beyond files:.
  const ours = (p: string) => (only ? inFiles(p, only) : true) && (!credentialFile(p) || !!only?.includes(p));
  return { files: all.filter((c) => ours(c.path)), outside: all.filter((c) => !ours(c.path)).map((c) => c.path) };
}

const MAX_PATCH_FILES = 200;

// ── The provider ──

function remotePath(call: ToolCall, value: unknown, name = "path"): string {
  const path = need(call, name, value);
  if (path.includes("\0")) throw fail(call, `${name} contains a NUL byte`, "TOOL_ARGUMENT");
  return path;
}

function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8192);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, n));
  } catch {
    // A multi-byte character cut at the edge isn't binary.
    return n === bytes.length;
  }
  return false;
}

/** `keep(fork: n)`: carry on from branch n of the last fan-out; the sandbox's next call starts from that branch's snapshot. */
async function keep(call: ToolCall): Promise<unknown> {
  const runId = call.runId ?? "";
  const branch = call.branch ?? "";
  const n = Number(call.named.fork ?? (call.implicitInput ? undefined : call.positional[0]));
  const kept = forks.get(sKey(call.tool.name, runId, branch));
  if (!kept?.length) throw fail(call, `has no forks to keep: a Docker or unkernel sandbox forks when the branches of a |* fan-out or each call it`, "TOOL_ARGUMENT");
  if (!Number.isInteger(n) || !kept[n]) throw fail(call, `fork: must be the index of a branch that used the sandbox (0–${kept.length - 1}), got ${JSON.stringify(call.named.fork ?? call.positional[0])}`, "TOOL_ARGUMENT");
  const key = sKey(call.tool.name, runId, branch);
  await closeSession(key);
  seeds.set(key, kept[n]!);
  return { fork: n, snapshot: kept[n]!.image };
}

/** Methods that change the sandbox, so it needs saving again before a snapshot. */
const CHANGES = new Set(["run", "write", "upload", "keep"]);

/**
 * A Remote call. Everything it returns or throws passes through mask(): file names, hosts and
 * error messages carry text the sandbox chose, so any of them could carry a secret.
 */
export async function remote(call: ToolCall, services: ToolServices): Promise<unknown> {
  const hold: { secrets?: Map<string, string> } = {};
  try {
    return maskDeep(await dispatch(call, services, hold), hold.secrets);
  } catch (e) {
    throw maskError(e, hold.secrets);
  }
}

/** Refuse to hand over file content holding a secret's value: not to the model, not to disk. */
function refuseSecret(call: ToolCall, bytes: Uint8Array, secrets: Map<string, string> | undefined, path: string, what: string): void {
  const name = secretIn(bytes, secrets);
  if (name) throw fail(call, `${path} holds the value of secret ${name}, so it isn't ${what}`);
}

async function dispatch(call: ToolCall, services: ToolServices, hold: { secrets?: Map<string, string> }): Promise<unknown> {
  if (!METHODS.includes(call.method)) unknownMethod(call, METHODS);
  if (call.method === "keep") return keep(call);
  // A sandbox isn't started for a command its rules refuse.
  if (call.method === "run" && (await resolveBackend(call, services)) !== "ssh") commandToSend(call, runCommand(call), {});
  const s = await session(call, services);
  hold.secrets = s.secrets;
  const m = await s.machine;
  if (CHANGES.has(call.method)) s.dirty = true;
  if (m.backend !== "ssh" || !AUDITED.has(call.method)) return perform(call, s, m, {});
  return audited(call, services, m, (ev) => perform(call, s, m, ev));
}

/** run's command, from its arguments. */
function runCommand(call: ToolCall): string {
  const command = call.named.command ?? (call.implicitInput ? undefined : call.positional[0]);
  if (typeof command !== "string" || !command.trim()) throw fail(call, `needs command: "...", e.g. ${call.tool.name}.run(command: "uname -a")`, "TOOL_ARGUMENT");
  return command;
}

/**
 * What run sends: the command as it is, or, when the declaration has commands: or denyCommands:
 * (which hold for every caller), the command checked as words and sent as those words, quoted, so
 * what runs is what was checked. Throws when a rule refuses; `ev` notes it as refused and what was checked.
 */
function commandToSend(call: ToolCall, command: string, ev: Audit): string {
  const limits = declaredCommandLimits(call);
  if (!limits.length) return command;
  const refuse = (why: string): never => {
    ev.outcome = "refused";
    ev.error = why.slice(0, 500);
    throw fail(call, `refused: ${why}`, "TOOL_ARGUMENT");
  };
  const cwd = call.named.cwd ?? call.config("cwd");
  const bad = envProblem(call.named.env) ?? cwdProblem(cwd);
  if (bad) refuse(bad);
  try {
    const checked = checkCommand(command, limits);
    ev.command = checked.command;
    ev.argv = checked.argv;
    return checked.command;
  } catch (e) {
    if (e instanceof CommandRefusal) refuse(e.message);
    throw e;
  }
}

/** What a call adds to its audit record as it goes. */
type Audit = Partial<Omit<RemoteAudit, "kind" | "tool" | "method" | "host" | "user" | "port" | "hostKeyCheck" | "hostKeys" | "startedAt" | "ms">> & { local?: string };

/** The methods that reach a machine over SSH, and so leave an audit record. */
const AUDITED = new Set(["run", "read", "write", "list", "upload", "download"]);

/**
 * Run a call to a machine over SSH and report it: what was asked, to which host as whom, and how it
 * ended. Reported whether it succeeded, failed or was refused before anything was sent. The report
 * is made after the fact, so a failure to record it can't make a call that ran look as if it hadn't.
 */
async function audited(call: ToolCall, services: ToolServices, m: Machine, work: (ev: Audit) => Promise<unknown>): Promise<unknown> {
  const ev: Audit = {};
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const report = (outcome: "ok" | "error", error?: string) => {
    // The words of a command that is one simple command (which command rules guarantee).
    if (ev.command !== undefined && !ev.argv) {
      const parsed = parseCommand(ev.command);
      if (parsed.ok) ev.argv = parsed.words;
    }
    try {
      services.remoteEvent?.({
        kind: "remote",
        tool: call.tool.name,
        method: call.method,
        ...m.audit!,
        ...ev,
        outcome: ev.outcome ?? outcome,
        ...(ev.error === undefined && error ? { error: error.slice(0, 500) } : {}),
        startedAt,
        ms: Math.round(performance.now() - t0),
      });
    } catch {}
  };
  try {
    const value = await work(ev);
    report("ok");
    return value;
  } catch (e) {
    report("error", e instanceof Error ? e.message : String(e));
    throw e;
  }
}

async function perform(call: ToolCall, s: Session, m: Machine, ev: Audit): Promise<unknown> {
  const named = call.named;
  const report = (c: { reused: boolean }) => void (ev.reused = c.reused);
  /** read, write, list, upload and download: timeout_ms: on the call or the declaration. */
  const io = () => ({ timeoutMs: intArg(call, "timeout_ms", named.timeout_ms ?? call.config("timeout_ms"), DEFAULT_TIMEOUT_MS, 1_000, 3_600_000), maxBytes: MAX_FILE, report });
  const timed = async <T>(p: Promise<T>, ms: number): Promise<T> => {
    try {
      return await p;
    } catch (e) {
      if (e instanceof DOMException && e.name === "TimeoutError" && !call.signal.aborted) throw new TimeoutError(`${call.tool.name}.${call.method}: took longer than ${ms} ms`);
      throw e;
    }
  };

  switch (call.method) {
    case "info":
      return m.backend === "ssh" ? { backend: m.backend, host: m.id } : { backend: m.backend, id: m.id };

    case "run": {
      const command = runCommand(call);
      const timeoutMs = intArg(call, "timeout_ms", named.timeout_ms ?? call.config("timeout_ms"), DEFAULT_TIMEOUT_MS, 1_000, 3_600_000);
      const cwd = named.cwd ?? call.config("cwd");
      const env = envRecord(call, named.env);
      ev.command = command;
      if (typeof cwd === "string" && cwd) ev.cwd = cwd;
      if (Object.keys(env).length) ev.env = Object.keys(env);
      const sent = commandToSend(call, command, ev);
      const r = await m.exec(sent, { cwd: typeof cwd === "string" && cwd ? cwd : undefined, env, timeoutMs, signal: call.signal, report });
      ev.exitCode = r.exitCode;
      ev.timedOut = r.timedOut;
      ev.stdoutSha256 = sha256Hex(new TextEncoder().encode(r.stdout));
      ev.stdoutBytes = Buffer.byteLength(r.stdout);
      ev.stderrBytes = Buffer.byteLength(r.stderr);
      const stdout = clip(mask(r.stdout, s.secrets).trimEnd());
      let json: unknown;
      if (/^\s*[[{]/.test(stdout)) {
        try {
          json = JSON.parse(stdout);
        } catch {}
      }
      return {
        command: sent,
        stdout,
        stderr: clip(mask(r.stderr, s.secrets).trimEnd()),
        exitCode: r.exitCode,
        timedOut: r.timedOut,
        ...(json !== undefined ? { json } : {}),
        ...(r.blocked?.length ? { blocked: r.blocked } : {}),
      };
    }

    case "read": {
      const path = remotePath(call, named.path ?? (call.implicitInput ? undefined : call.positional[0]));
      const o = io();
      ev.path = path;
      // Capped as it arrives: a huge file isn't read into memory to find it's too big.
      const bytes = await timed(m.read(path, call.signal, o), o.timeoutMs);
      ev.bytes = bytes.length;
      ev.sha256 = sha256Hex(bytes);
      if (looksBinary(bytes)) {
        refuseSecret(call, bytes, s.secrets, path, "returned"); // base64 would hide it from mask()
        return { path, content: Buffer.from(bytes).toString("base64"), bytes: bytes.length, encoding: "base64" };
      }
      return { path, content: clip(mask(new TextDecoder().decode(bytes), s.secrets)), bytes: bytes.length, encoding: "utf8" };
    }

    case "write": {
      const path = remotePath(call, named.path);
      const content = named.content ?? (call.implicitInput ? call.positional[0] : call.positional[1] ?? call.positional[0]);
      if (content === undefined || content === null) throw fail(call, "needs content", "TOOL_ARGUMENT");
      const bytes = new TextEncoder().encode(typeof content === "string" ? content : JSON.stringify(content, null, 2));
      const o = io();
      ev.path = path;
      ev.bytes = bytes.length;
      ev.sha256 = sha256Hex(bytes);
      await timed(m.write(path, bytes, call.signal, o), o.timeoutMs);
      return { path, bytes: bytes.length };
    }

    case "list": {
      const path = named.path === undefined || named.path === null || named.path === "" ? "." : remotePath(call, named.path);
      const timeoutMs = named.timeout_ms ?? call.config("timeout_ms") ? io().timeoutMs : 30_000;
      ev.path = path;
      const r = await m.exec(`ls -1Ap -- ${q(path)}`, { env: {}, timeoutMs, signal: call.signal, report });
      if (r.timedOut) throw new TimeoutError(`${call.tool.name}.list: listing ${path} took longer than ${timeoutMs} ms`);
      if (r.exitCode !== 0) throw fail(call, (r.stderr || r.stdout).trim() || `can't list ${path}`);
      const entries = r.stdout.split("\n").filter(Boolean).map((line) => (line.endsWith("/") ? { name: line.slice(0, -1), type: "dir" } : { name: line, type: "file" }));
      return { path, entries };
    }

    case "upload": {
      const root = workspaceRoot(call, call.config("root"), false);
      const from = confine(call, root, named.from);
      checkFiles(call, from.rel, "upload from");
      checkCredential(call, named.from, from.rel, "uploaded to");
      const to = remotePath(call, named.to ?? named.from, "to");
      const file = Bun.file(from.abs);
      if (!(await file.exists())) throw fail(call, `${from.rel} doesn't exist`, "TOOL_ARGUMENT");
      if (file.size > MAX_FILE) throw fail(call, `${from.rel} is over ${MAX_FILE} bytes`, "TOOL_ARGUMENT");
      const bytes = await file.bytes();
      const o = io();
      ev.path = to;
      ev.local = from.rel;
      ev.bytes = bytes.length;
      ev.sha256 = sha256Hex(bytes);
      await timed(m.write(to, bytes, call.signal, o), o.timeoutMs);
      return { from: from.rel, to, bytes: bytes.length };
    }

    case "download": {
      const from = remotePath(call, named.from, "from");
      const root = workspaceRoot(call, call.config("root"), true);
      const to = confine(call, root, named.to ?? posix.basename(from));
      checkFiles(call, to.rel, "download to");
      checkCredential(call, named.to ?? posix.basename(from), to.rel, "downloaded from");
      const o = io();
      ev.path = from;
      ev.local = to.rel;
      const bytes = await timed(m.read(from, call.signal, o), o.timeoutMs);
      ev.bytes = bytes.length;
      ev.sha256 = sha256Hex(bytes);
      refuseSecret(call, bytes, s.secrets, from, "downloaded");
      mkdirSync(dirname(to.abs), { recursive: true });
      await Bun.write(to.abs, bytes);
      return { from, to: to.rel, bytes: bytes.length };
    }

    case "diff": {
      if (m.backend === "ssh") throw fail(call, "diff works on sandboxes, not on a machine over SSH", "TOOL_ARGUMENT");
      const { files, outside } = await changes(call, s, m, typeof named.path === "string" ? named.path : undefined);
      const parts: string[] = [];
      for (const c of files.slice(0, MAX_PATCH_FILES)) {
        const before = s.baseline?.content.get(c.path) ?? new Uint8Array();
        const after = c.status === "deleted" ? new Uint8Array() : await m.read(c.path, call.signal);
        if (looksBinary(before) || looksBinary(after)) parts.push(`Binary file ${c.path} ${c.status}\n`);
        else parts.push(unifiedDiff(decode(before), decode(after), { a: c.status === "added" ? "/dev/null" : `a/${c.path}`, b: c.status === "deleted" ? "/dev/null" : `b/${c.path}` }));
      }
      return {
        files,
        patch: clip(mask(parts.join(""), s.secrets)),
        ...(files.length > MAX_PATCH_FILES ? { truncated: true } : {}),
        ...(outside.length ? { outside: outside.slice(0, MAX_PATCH_FILES) } : {}),
      };
    }

    case "apply": {
      if (m.backend === "ssh") throw fail(call, "apply works on sandboxes, not on a machine over SSH", "TOOL_ARGUMENT");
      const root = workspaceRoot(call, call.config("root"), true);
      const own = s.baseline?.from ?? ".";
      const base = typeof named.to === "string" && named.to ? named.to : own;
      if (fileList(call) && posix.normalize(base) !== posix.normalize(own)) {
        throw fail(call, `apply(to:) can't move changes elsewhere when the sandbox has files:; they go back where they came from (${own})`, "TOOL_ARGUMENT");
      }
      const { files, outside } = await changes(call, s, m, typeof named.path === "string" ? named.path : undefined);
      // Read and check everything first, so a refusal leaves the project untouched.
      const plan: { target: { abs: string; rel: string }; bytes?: Uint8Array }[] = [];
      for (const c of files) {
        const target = confine(call, root, posix.join(base, c.path));
        if (c.status === "deleted") plan.push({ target });
        else {
          const bytes = await m.read(c.path, call.signal);
          refuseSecret(call, bytes, s.secrets, c.path, "applied; nothing was");
          plan.push({ target, bytes });
        }
      }
      const written: string[] = [];
      const deleted: string[] = [];
      for (const { target, bytes } of plan) {
        if (!bytes) {
          await Bun.file(target.abs).delete().catch(() => {});
          deleted.push(target.rel);
        } else {
          mkdirSync(dirname(target.abs), { recursive: true });
          await Bun.write(target.abs, bytes);
          written.push(target.rel);
        }
      }
      // With files:, changes outside them stay in the sandbox: listed, never written.
      return { to: base, written, deleted, ...(outside.length ? { outside: outside.slice(0, MAX_PATCH_FILES) } : {}) };
    }

  }
  return unknownMethod(call, METHODS);
}

// ── Housekeeping (halo sandboxes) ──

export interface SandboxListing {
  containers: { id: string; image: string; run?: string; status: string }[];
  snapshots: { ref: string; run?: string; created: string; size: string }[];
  networks: { name: string; run?: string }[];
}

function jsonLines(text: string): Record<string, string>[] {
  return text
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as Record<string, string>];
      } catch {
        return [];
      }
    });
}

const runLabel = (labels: string | undefined) => /(?:^|,)halo\.run=([^,]+)/.exec(labels ?? "")?.[1];

/** Everything Halo made in Docker that's still there: sandboxes, snapshots, networks. */
export async function listDockerSandboxes(docker = "docker"): Promise<SandboxListing> {
  const run = async (args: string[]) => {
    const r = await spawnProgram([docker, ...args], { timeoutMs: 30_000, signal: quiet() });
    if (r.exitCode !== 0) throw new HaloError(`docker ${args[0]}: ${r.err.trim() || "failed"}${/daemon/i.test(r.err) ? " (is Docker running?)" : ""}`);
    return jsonLines(decode(r.out));
  };
  const [containers, images, networks] = await Promise.all([
    run(["ps", "--all", "--filter", "label=created-by=halo", "--format", "{{json .}}"]),
    run(["images", "--filter", "label=created-by=halo", "--format", "{{json .}}"]),
    run(["network", "ls", "--filter", "label=created-by=halo", "--format", "{{json .}}"]),
  ]);
  return {
    containers: containers.map((c) => ({ id: c.ID ?? "", image: c.Image ?? "", run: runLabel(c.Labels), status: c.Status ?? "" })),
    snapshots: images.map((i) => ({ ref: `${i.Repository}:${i.Tag}`, run: undefined, created: i.CreatedSince ?? "", size: i.Size ?? "" })),
    networks: networks.map((n) => ({ name: n.Name ?? "", run: runLabel(n.Labels) })),
  };
}

/** Remove Halo's snapshots and networks (and, with `containers`, its running sandboxes too). Snapshots still in use stay. */
export async function pruneDockerSandboxes(opts: { docker?: string; containers?: boolean } = {}): Promise<{ containers: number; snapshots: number; networks: number }> {
  const docker = opts.docker ?? "docker";
  const list = await listDockerSandboxes(docker);
  let containers = 0;
  if (opts.containers && list.containers.length) {
    const r = await spawnProgram([docker, "rm", "--force", ...list.containers.map((c) => c.id)], { timeoutMs: 60_000, signal: quiet() });
    if (r.exitCode === 0) containers = list.containers.length;
  }
  let snapshots = 0;
  for (const sn of list.snapshots) {
    const r = await spawnProgram([docker, "rmi", sn.ref], { timeoutMs: 60_000, signal: quiet() });
    if (r.exitCode === 0) snapshots++;
  }
  let networks = 0;
  for (const n of list.networks) {
    const r = await spawnProgram([docker, "network", "rm", n.name], { timeoutMs: 30_000, signal: quiet() });
    if (r.exitCode === 0) networks++;
  }
  return { containers, snapshots, networks };
}
