# Remote("unkernel"): a Linux sandbox inside Halo's own process

| | |
|---|---|
| Status | **Implemented as a first slice, on a branch (`feat/bon-unkernel`), not released.** Everything under [What is built](#what-is-built) exists and is tested, against a fake SDK in CI and against the real package on the author's machine. What is listed under [Not yet](#not-yet) is not built. |
| Date | 2 December 2026 |
| Builds on | `Remote` and its sandbox backends (`remote.ts`, `sandbox-kit.ts`), sandbox agents, forks, `@checkpoint` rewind, `hosts:` |
| Verified | **It boots under Bun 1.4.5 and exec works** (see [the experiment](#what-the-experiment-found)): boot 270 to 620 ms, first command about 1 s, later commands 15 to 110 ms. CPU-bound work is 100x or more slower than native. Checks run: `bun run typecheck`; `bun test` on `test/unkernel.test.ts`, `test/remote.test.ts`, `test/sandboxes.test.ts`, `test/migrate.test.ts`, `test/lsp-tools.test.ts`, `test/agent-tools.test.ts`; `bun run validate` (its 2 errors are the uninstalled `@halo/sentry` / `@halo/jira` packages, there before this work). The full suite was started but not finished (the session was interrupted), so it is not claimed. |
| Package | [`unkernel`](https://github.com/pithings/unkernel) 0.3.0-261130-3ef745b, tried with Bun 1.4.5 on macOS (Intel) |

## Summary

unkernel is a real Linux kernel compiled to WebAssembly, with an aarch64 Alpine or Debian userland run on an emulated CPU. Halo can run it in its own process, so a sandbox needs no Docker, no cloud account and no root.

This adds it as a fifth backend, `Remote("unkernel")`, next to SSH, E2B, Daytona and Docker. It is an optional peer dependency, loaded with `import()` when a sandbox starts; Halo never installs it and never needs it.

It is for places where Docker isn't available and a cloud sandbox isn't wanted: CI runners without Docker, a laptop, a host that can only run Bun. It is **not** a replacement for the others. It is slow for CPU-bound work, and its wall is the WebAssembly engine inside Halo's process, which holds Halo's API keys.

## What the experiment found

Run for real in this worktree: `bun add -d unkernel`, then scripts against the SDK and against `remote()`. Machine: an Intel i7-9750H Mac (2019), macOS, Bun 1.4.5 (Node 26.14 for comparison). The package README's numbers come from a faster machine and Node.

**It boots and runs under Bun.** `checkSupport()` reports JSPI (`WebAssembly.Suspending` and `promising` exist in Bun 1.4.5). `createKernel` + `exec`, `spawn` on pipes, `snapshot` and `restore`, a custom network backend and `poweroff` all worked. After `poweroff` and `stop()` the process exits by itself (checked through `remote()`, including after a command was killed on a timeout).

| What | Measured |
|---|---|
| `createKernel` (Alpine, distro cached) | 270 to 620 ms |
| Alpine image download (first use, ~4 MB), Debian (~78 MB) | about 1 s, about 2 s, once, into `~/.cache/unkernel` |
| First command after boot | 1.0 to 1.3 s (the guest's own start-up) |
| Later commands | 15 to 110 ms |
| First Halo call (fetch, boot, first command, `rm README`) | 2 to 4 s |
| Write / read a 20 MB file through the guest | 1.25 s / 0.6 s |
| `find` + `sha256sum` over ~20 MB (what `diff` runs) | 3.1 s |

**CPU-heavy commands are slow, as the README says.** On this machine under Bun, with the JIT on (and off):

| Command | Bun, JIT | Bun, no JIT | Node 26, JIT | Native |
|---|---|---|---|---|
| `i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done` | 7.8 s | 15.0 s | 7.3 s | milliseconds |
| `seq 100000 \| sort -r \| sha256sum` | 11.7 s | 29.7 s | 8.2 s | milliseconds |
| `apk add curl` (network on) | about 50 s | | | seconds |

So Bun is no worse than Node here, the JIT roughly halves the time, and a test suite that takes a second natively can take minutes. The default command timeout (120 s) is easy to hit. Plan for small tasks: edit, run a short script, run a few unit tests.

**Resources.** Each booted guest took about 85 MB (256m), 130 MB (512m) and 195 MB (2g) of this process's RSS. A snapshot takes 0.7 to 2.1 s, writes a 21 to 49 MB file and costs about 270 MB of RSS while it is made. Three forks from one parent put the process at about 870 MB, and RSS did not fall after they were closed. A fork starts in 1 to 2.4 s (it includes snapshotting the parent the first time). All guests share the process's one thread, so a fan-out's CPU-bound branches take turns rather than running in parallel (the SDK's `worker: true` is "experimental" and not used here).

**Other things learned that shaped the design**

- `exec()` rejects on a timeout or when its output passes `maxBuffer`, losing what the command printed. `spawn(..., { pty: false })` gives streams, so the backend uses that: a command that times out still reports its output so far. The program leads its own session, so `kill -9 -- -<pid>` takes its background children too (checked: none left over).
- A command that starts a background job and returns (`sleep 300 & echo started`) returns at once and the job keeps running.
- Aborting works, and the host's event loop stays responsive while a guest spins (largest gap about 50 ms).
- A snapshot restores any number of times from one decoded copy, and the copies, and the parent, are independent (checked: three machines, each writing the same file). A snapshot taken with a network device restores only into a machine with one (the SDK's own error).
- The distro home folder holds a stock `README`, which `diff` would report as an "added" project file; the backend deletes it at start.
- The guest's default user is `user`, with passwordless `sudo`. It is root inside the guest.
- Alpine has busybox only: no bash, git or Python, and `curl` is a stub that runs `apk add curl` on first use (so ~50 s). Debian has bash but, in the minimal image, not git or Python either. `apk` and `apt` need a network.
- The SDK's net backend sees only IPv4 addresses (names are resolved by `lookup`, connections arrive as an address), and has no UDP unless a backend adds it. That is what makes a name-based allowlist possible.
- `stop()` "doesn't shut the guest down cleanly"; Halo runs `poweroff` as root, waits up to 5 s, then calls `stop()` regardless.

## Design

### Where it lives

`src/runtime/providers/unkernel.ts` holds everything specific to the backend. `remote.ts` gains a few lines (a backend in `session()`, `chooseSandbox`, `dropSnapshots`). The SDK's types are declared in `unkernel.ts`, not imported, so Halo type-checks and runs without the package. `prelude()` moved to `sandbox-kit.ts` so the new file doesn't import `remote.ts`.

### Loading, and failing clearly

`import("unkernel")` through a variable (so neither the type checker nor a bundler looks for it), then, if not found, once more resolved from the current folder (a global Halo with unkernel in the project). Not installed: an error that says `bun add unkernel`, that it is optional, and that its kernel is GPL-2.0. Installed but `checkSupport()` not ok: an error naming what's missing (JSPI) before anything boots. `package.json` has `peerDependencies` + `peerDependenciesMeta.optional`, and it is **not** a devDependency (see [Risks](#risks)).

### What a declaration takes

`Remote("unkernel", distro: "alpine" | "debian", memory: "512m", network: true | false, hosts: [...], start_timeout_ms:)`, plus the shared `from:`, `files:`, `root:`, `timeout_ms:`, `allowFiles:`. Options that would be silently wrong fail instead: `image:` (it can't run a container image), `isolation: "vm"` (it isn't a hypervisor), `secrets:` (see below). Options that only make sense for other backends (`cpus:`, `pids:`, `ttl_minutes:`, `docker:`) are ignored, as E2B ignores them.

### Network

The guest has **no network device** unless `network: true` or `hosts:` is set (the SDK's default, and the safer one; this differs from Docker, where it is on by default). Both forms wrap the SDK's `directBackend()` (the host's sockets) in `guardedNetwork()`:

- names resolve only to public addresses (a name that resolves to a private, loopback or link-local address, such as cloud metadata, is refused), and
- a connection goes only to a public address.

`network: true` stops there. `hosts:` adds, and fails closed:

- a name resolves only if a host pattern allows it (`*.pythonhosted.org` = the domain and its subdomains);
- a connection must be to an address an allowed name resolved to (no raw addresses), on port 443;
- the TLS ClientHello is held until its server name is read, and it must be a name that resolved to that address, so another site on the same address, a handshake with no name, and non-TLS bytes are cut before anything reaches the server.

Refusals are collected and returned on the command that was running (`blocked: [...]`), which the runtime already turns into `AllowHosts` violations. The same address, name and SNI checks as the Docker proxy (`sandbox-kit.ts`: `hostAllowed`, `privateAddress`, `tlsServerName`) are reused. Checked against the real guest: an allowed host over HTTPS worked; another host, port 80, `169.254.169.254` and the allowed host's bare IP were all refused and reported.

### Files, `from:`, `diff`, `apply`

All of this already went through `Machine.exec/read/write`, so it works unchanged: `from:` is one tar written then extracted (busybox `tar`), `diff` and `apply` hash the guest's files with `find` + `sha256sum`. Tested on a fake guest with real `tar`, `find` and `sha256sum`, and on the real one.

### Snapshots, forks, rewind, pause

A snapshot is the guest's memory (`vm.snapshot()` while it runs on, `encodeSnapshot`), written to `<cache>/halo/unkernel-snapshots/<id>.snap` (mode 0600, directory 0700), with the ref `unkernel:<id>`. Starting from a ref decodes the file and passes it to `createKernel({ restore })`. Because it is a file, it survives the process, so the same paths Docker uses work:

- each branch of a fan-out starts from a snapshot of its parent and runs in its own guest; `keep(fork: n)` and the end-of-fan-out snapshots work as for Docker;
- `@checkpoint` snapshots are pinned and `halo rewind` restarts from them; a pause saves, stops and later restores;
- snapshots a run no longer needs (forks, superseded saves) are deleted when it ends; pinned and paused ones are kept, as Docker's images are.

A ref is checked (`unkernel:[a-z0-9]{8,40}`) before it becomes a path, since refs come back from stored run state.

### Last resort for `Remote("auto")`

Order: Docker, E2B, Daytona, **then** unkernel, and only when the package is installed and JSPI works (installing it is the explicit opt-in). It is skipped for a declaration it can't honour: `image:`, `secrets:` or `isolation: "vm"`, where the old "found no sandbox" error stays. A run never switches backend (the choice is remembered, as before). `chooseSandbox()` only considers it when a caller passes a probe, so old callers are unchanged.

### Decisions worth arguing with

- **Default network off.** Docker's default is on; unkernel's is off. A sandbox that can't `pip install` fails loudly (`bad address`); one that quietly reaches the internet doesn't.
- **`network: true` blocks private addresses**, unlike Docker's. The guest uses the host's own sockets, so without this it could reach the host's LAN and cloud metadata. A service listening on the host's *public* address is still reachable.
- **`secrets:` fails closed.** The values would have to pass through guest memory, and a snapshot holds all of it; Docker's guarantee ("never in snapshots") can't be kept.
- **Snapshots are files, not memory.** In-memory refs would make `pause`/`resume` and `rewind` silently lose the sandbox when the process exits, which is the usual case.

## What is built

- `src/runtime/providers/unkernel.ts` (new): SDK loading and checks, option parsing, `guardedNetwork`, the machine (`exec` on pipes with timeout, output cap and group kill; `read`, `write`, `snapshot`, `close`), snapshot files.
- `remote.ts`, `remote-target.ts`, `sandbox-kit.ts`: the backend wired in, `Machine.backend`, `backendOf("unkernel")`, branch forking, `hosts:` accepted and `secrets:` refused for unkernel, `chooseSandbox` / `resolveBackend`, snapshot cleanup, `prelude` moved.
- `sandbox-agents.ts` (`sandbox: "unkernel"`, `AllowHosts` accepted, `AllowSecrets` refused), `plan.ts`, `lsp/completions.ts`, `wallet-rules.ts`, `migrate/index.ts` (so `Remote("unkernel")` isn't read as an SSH host), `providers/index.ts`.
- `test/unkernel.test.ts`: 28 tests against a fake SDK whose "guest" is a folder (no package needed), plus one real-boot test that is skipped without the package or JSPI. `test/sandboxes.test.ts` and `test/remote.test.ts` got one-line changes.
- Docs: `docs/stdlib/remote.md`, `docs/guide/coding-agents.md`, and one-line mentions elsewhere.

## Not yet

- **`halo sandboxes` doesn't list or prune unkernel snapshots.** Pinned (`@checkpoint`) and paused snapshots stay in `<cache>/halo/unkernel-snapshots` (21 to 49+ MB each) until deleted by hand. This should be fixed before a release; it needs `halo sandboxes` to work without Docker.
- **A snapshot restores only into the same unkernel version** (the SDK checks a fingerprint). Upgrading the package strands pinned snapshots. Not handled beyond the SDK's error.
- **`secrets:`**, **UDP**, **IPv6**, **HTTP on port 80** and **ports other than 443** under `hosts:`.
- **`worker: true` and more than one CPU**, so branches don't run in parallel and a busy guest slows the others in the same process. Untested whether it is better in practice.
- **Custom images or disks**, persistent data disks, host mounts, host commands, vsock. Only `distro: "alpine" | "debian"` boots; `from:` on Debian was not run.
- **Streaming `read` and `write`** (whole files go through memory; capped at 50 MB as for the others).
- **Tested on one machine** (macOS, Intel, Bun 1.4.5). Not tried on Linux, Windows or Apple silicon, nor with Halo's container image, nor on Fly, Render or Cloud Run (which would be the interesting case: JSPI needs a recent Bun there).
- **The real-boot test does not run in CI**, because the package isn't a devDependency.

## Risks

- **The wall is the engine.** A sandbox escape (an engine bug, or a bug in the SDK's host glue) lands in Halo's own process, which holds model API keys, the wallet and every other tool. That is a weaker position than a cloud VM or even a container. The docs say: not for code from strangers; use E2B or Daytona.
- **GPL.** The npm package is `MIT AND GPL-2.0-only`: the SDK is MIT, the Linux kernel inside it is GPL-2.0. Halo doesn't depend on, bundle or ship it, so Halo's MIT licence is unchanged, but someone who ships Halo *with* unkernel ships a GPL kernel and takes on its obligations. Said in the error message and the docs. This is not legal advice.
- **Slow, and easy to mistake for broken.** CPU-bound commands run at emulation speed; an agent that doesn't know may time out repeatedly. The docs set expectations; the default `timeout_ms` is unchanged.
- **Memory.** Guests and snapshots are large, and RSS doesn't come back soon. A wide fan-out can use gigabytes.
- **Young dependency.** Version 0.3.0 of a project whose version is a date and commit hash; the SDK is documented as having limits (a wasm trap ends the session, `stop()` is not clean). Halo accepts `^0.3.0-0` and checks the functions it uses exist.
- **Optional peer dependency, not a devDependency.** CI never runs the real boot, and a package change could break Halo without a failing test there. Developers who install it get the real test.

## Not doing

A hard dependency on unkernel, a bundled copy, or `auto` choosing it ahead of Docker, E2B or Daytona.
