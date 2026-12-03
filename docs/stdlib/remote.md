# Remote Computers

`Remote` gives an agent a computer somewhere else to run commands on and move files to. That can be a machine you already have, reached over SSH, or a fresh sandbox that exists only for one run and is deleted afterwards: in the cloud, a Docker container on this machine, or Linux running inside Halo's own process.

```halo
tool Box : Remote("deploy@build.example.com")        // a machine you reach over SSH
tool Lab : Remote("e2b")                              // a fresh cloud sandbox from E2B
tool Lab : Remote("daytona", snapshot: "python")      // ... or from Daytona
tool Lab : Remote("docker", image: "node:22")         // ... or a container on this machine
tool Lab : Remote("unkernel")                         // ... or Linux in WebAssembly, inside Halo (no Docker, optional package)
tool Lab : Remote("auto")                             // Docker if it's running, else E2B, else Daytona, else unkernel if installed
```

Every kind has the same methods, so an agent or pipeline doesn't need to know which one it has:

| Method | Arguments | Returns | Effect |
|---|---|---|---|
| `run` | `command`, `cwd`, `env`, `timeout_ms` (default 120000) | `{ command, stdout, stderr, exitCode, timedOut, json? }` | external |
| `read` | `path`, `timeout_ms` | `{ path, content, bytes, encoding }` (`base64` for binary files) | read |
| `write` | `path`, `content`, `timeout_ms` | `{ path, bytes }` (folders are created) | external |
| `list` | `path` (default: home), `timeout_ms` (default 30000) | `{ path, entries: [{ name, type }] }` | read |
| `upload` | `from` (local), `to` (remote), `timeout_ms` | `{ from, to, bytes }` | external |
| `download` | `from` (remote), `to` (local), `timeout_ms` | `{ from, to, bytes }` | write |
| `info` | | `{ backend, host }` or `{ backend, id }` | read |
| `diff` | `path` (only under it) | `{ files: [{ path, status }], patch }`: what changed since the sandbox started | read |
| `apply` | `to` (local, default: the `from:` folder), `path` | `{ to, written, deleted }`: the changes, written back here | write |
| `keep` | `fork` | `{ fork, snapshot }`: carry on from a fan-out branch's sandbox (Docker, unkernel) | external |

- Commands run in a shell on the remote computer. Remote paths are relative to the home folder.
- When stdout is JSON, it's also returned parsed, as `json`.
- `upload` and `download` use local paths inside `root:` (default `.`); a path can't leave it.
- `upload` won't send a credential file (`.env`, a private key like `id_ed25519` or `*.pem`, `.npmrc`, `.netrc`, `credentials.json`...) and `download` won't write one here, unless the declaration names it: `allowFiles: ["deploy/.env"]` (or, for a sandbox, `files:` names it exactly). A symlink to one counts as one. That way an agent that is talked into it can't copy your keys to a host.
- `timeout_ms` is 120000 unless the call or the declaration sets it (`timeout_ms:` on the declaration is the default for every method). A file that takes longer fails with `TIMEOUT`.
- A file over 50 MB can't be read or downloaded. The check is made as the file arrives, so a huge file isn't read into memory first.
- In a pipeline, `{{placeholders}}` in `command` are shell-quoted, like in `Bash`: `Box.run(command: "grep {{term}} app.log")` is safe whatever `term` holds. Other arguments, like `path`, are filled in as written.

## Sandbox agents

`sandbox:` in an agent's brackets gives the agent a computer of its own. It's the safe place for a `Coder` to run what it writes: the sandbox runs on someone else's machine, has none of your files or secrets, and is gone when the run ends.

```halo
agent Dev [anthropic/claude-sonnet-4-5, preset: Coder, sandbox: "e2b"]

pipeline Build(task: String) -> Result:
  task |> Dev.work("Run it, and the tests, before you say it's done.")
```

With `sandbox: "e2b"`, `"daytona"`, `"docker"` or `"unkernel"`, nothing else needs declaring:

- The agent gets a `Remote` tool named after itself (`DevSandbox`), with a fresh sandbox for each run.
- Every call the agent makes in a run uses the same sandbox, so `Dev.work` can build something and a later `Dev.check` can test it. Agents never share one.
- It may call the tool without `tools:` on each call: `tools: auto`, unless the agent sets `tools:` itself.
- Its system prompt says the sandbox is there and to check its work in it.
- `halo plan` lists `DevSandbox.run` and the other methods like any tool's.

To hand the agent files, or take its work back, name a `Remote` tool you've declared. The agent then uses that tool, and the pipeline's calls to it in the same run reach the same sandbox:

```halo
tool Lab : Remote("e2b", template: "my-python")
agent Fixer [anthropic/claude-sonnet-4-5, preset: Coder, sandbox: Lab]

pipeline Fix(script: String, error: String) -> Result:
  script
    |> Lab.write(path: "main.py", content: script) as given
    |> Fixer.work("main.py fails with this error. Fix it.", error) as report
    |> Lab.read(path: "main.py")
```

Naming a tool is also how to set a sandbox's options, such as `template:` or `snapshot:`. `sandbox:` can name an SSH `Remote` too, if the agent should work on a real machine.

## How sandboxes last

A run gets its sandbox on its first call to the tool. The same sandbox is used for the rest of that run, and Halo deletes it when the run ends. Two runs never share a sandbox. A run that pauses (waiting for an approval, say) keeps its sandbox until it ends.

| Backend | Key | Declaration options |
|---|---|---|
| `"e2b"` | `E2B_API_KEY` | `template:` (default `"base"`), `ttl_minutes:` (30), `user:` (`"user"`), `apiUrl:` |
| `"daytona"` | `DAYTONA_API_KEY` | `snapshot:`, `idle_minutes:` (15), `target:` (or `DAYTONA_TARGET`), `organization:` (or `DAYTONA_ORGANIZATION_ID`), `apiUrl:` (or `DAYTONA_API_URL`) |
| `"docker"` | none (Docker running here) | `image:` (`"python:3.12-slim"`), `ttl_minutes:` (30), `network:` (`true`), `memory:` (`"2g"`), `cpus:` (2), `pids:` (512), `start_timeout_ms:` (300000), `docker:` (the docker program, e.g. `"podman"`) |
| `"unkernel"` | none (the `unkernel` package, [below](#unkernel-linux-inside-halo)) | `distro:` (`"alpine"`), `memory:` (`"512m"`), `network:` (`false`), `start_timeout_ms:` (120000) |
| `"auto"` | whichever it picks | Docker when it's running (and has a VM runtime, with `isolation: "vm"`), else E2B with `E2B_API_KEY`, else Daytona with `DAYTONA_API_KEY`, else, last of all, unkernel when its package is installed (and the declaration has no `image:`, `secrets:` or `isolation: "vm"`, which it can't give). The options of whichever it picks apply. One run never switches |

`apiKey:` on the declaration overrides the environment variable. If Halo exits before it can delete a sandbox, the service deletes it: E2B after `ttl_minutes`, Daytona once it has been idle for `idle_minutes`. Daytona returns stdout and stderr together, in `stdout`.

## unkernel: Linux inside Halo

`Remote("unkernel")` runs a real Linux kernel, compiled to WebAssembly, inside Halo's own process, with Alpine (or Debian) on top. It needs no Docker, no account and no root, so it works where nothing else does: a CI runner without Docker, a laptop, a host that can only run Bun.

```halo
tool Lab : Remote("unkernel")
tool Lab : Remote("unkernel", distro: "debian", memory: "1g", network: true)
agent Dev [anthropic/claude-sonnet-4-5, preset: Coder, sandbox: "unkernel"]
```

It is an optional package. Halo never installs it and works without it:

```bash
bun add unkernel        # next to Halo (bun add -g unkernel for a global Halo)
```

Without it, `Remote("unkernel")` fails saying so. It also needs WebAssembly JSPI (JavaScript Promise Integration), which Bun 1.4 has (it was tried on 1.4.5); Halo checks first and says what's missing, before booting anything. The first start downloads the Alpine image (about 4 MB, 78 MB for Debian) into `~/.cache/unkernel`; after that it starts in about half a second.

What to know before choosing it:

- **It is slow for CPU-bound work.** The guest is one emulated aarch64 CPU, with a JIT. Starting a program, reading files and short scripts are fine (tens of milliseconds). A shell loop of 20,000 iterations took about 8 seconds and `seq 100000 | sort -r` about 12 on a 2019 laptop, against milliseconds natively; `apk add` of a package takes tens of seconds. Use it for small edits, short scripts and a few unit tests, not for builds or large test suites, and raise `timeout_ms` if you need to.
- **Isolation is the WebAssembly engine, not a hypervisor.** The guest shares no kernel with this machine and has no files, devices or environment of yours, but it runs inside Halo's process, which holds your API keys. A bug in the engine is a way out into Halo. That is a different trade from a container or a cloud VM, and weaker than a cloud VM: for code from strangers, use E2B or Daytona.
- **Alpine is small.** busybox only: no `bash`, `git` or Python until you `apk add` them (which needs `network: true`; with `hosts:` it needs the package mirror's name, `dl-cdn.alpinelinux.org`, and was not tried). Debian has `bash`. There is no `image:`: it can't run container images (`image:` and `isolation: "vm"` are errors).
- **The guest has no network** unless you ask. `network: true` reaches the public internet through this machine's sockets, but never a private, loopback or link-local address (your LAN, `localhost`, a cloud's metadata service). Commands see no way out otherwise: a name doesn't resolve.
- **Memory:** `memory:` is the guest's, from 64m to 2g. Each running guest also takes roughly 100 to 200 MB of Halo's own, and a snapshot of one, 20 to 50 MB of disk.
- **One thread:** guests share Halo's thread, so branches of a fan-out take turns on CPU-bound work instead of running in parallel.
- **Licence:** the package is `MIT AND GPL-2.0-only`: its SDK is MIT, and the Linux kernel inside is GPL-2.0. Halo doesn't ship it; if you ship Halo together with it, you ship a GPL-2.0 kernel and take on what that asks of you.

Everything else works as in other sandboxes: `from:`, `files:`, `diff`, `apply`, `upload` and `download`, `read`, `write`, `list`, timeouts (the command and its background jobs are killed, and what it printed so far is returned), and a command's output over 8 MB is cut and the command stopped.

**`hosts:`** works, and is enforced the way Docker's proxy does, without a proxy: the guest's network is Halo's own. A name resolves only if `hosts:` allows it, only to a public address; a connection goes only to an address one of those names resolved to, on port 443, and its TLS server name must be that name. Anything else (another host, a bare IP, port 80, a handshake for another site on the same address) is refused, listed as `blocked`, and recorded as an `AllowHosts` violation. Plain HTTP and other ports are not available with `hosts:`.

**Forks, rewind and pauses** work: a snapshot of the guest's memory is a file in `~/.cache/halo/unkernel-snapshots` (`XDG_CACHE_HOME` moves it), each branch of a fan-out starts from the parent's and runs in its own guest, and `keep(fork: n)` carries one on. A `@checkpoint`'s and a pause's snapshots are kept until you delete them: `halo sandboxes` doesn't list unkernel's yet. A snapshot restores only into the same version of the package and, if it was taken with a network, a sandbox with one.

**`secrets:` is refused** with unkernel (an error, not ignored): a snapshot holds all of the guest's memory, so Halo can't keep a secret out of it the way it does for Docker. `AllowSecrets` for a sandbox agent is refused too.

## Docker sandboxes

`Remote("docker")` needs no account: it starts a container from `image:` with the `docker` on this machine, so it works offline, costs nothing, and can use any image you can pull or have built, such as one with your project's toolchain already in it.

```halo
tool Lab : Remote("docker", image: "node:22", network: false, memory: "1g")
agent Dev [anthropic/claude-sonnet-4-5, preset: Coder, sandbox: "docker"]
```

- The container gets none of your files, environment or Docker socket: nothing is mounted. Move files in and out with `write`, `upload` and `download`.
- It runs with `--memory` (and no swap beyond it), `--cpus` and `--pids-limit` set, `no-new-privileges`, and without raw sockets (`NET_RAW`). `network: false` cuts it off from the network (so `pip install` won't work either).
- With the network on, it sits on `halo-sandboxes`, a Docker network where containers can't reach one another: not other runs' sandboxes, not a best-of-N's other branches, not your own containers. It can still reach the internet and this machine (on Docker Desktop, `host.docker.internal` includes services bound to `127.0.0.1`). Use `hosts:` to choose where it can go.
- Commands run with `bash` when the image has it, else `sh`, in `/home/user`.
- The container is started with `--rm` and only lives `ttl_minutes`, so if Halo dies before deleting it, it removes itself. Containers Halo made carry the label `created-by=halo` (`docker ps --filter label=created-by=halo`).
- The first run pulls the image if it isn't here yet; `start_timeout_ms:` is how long that may take.

A container shares this machine's kernel, so it keeps an agent away from your files but isn't as strong a wall as a cloud sandbox. For code you trust less, use `isolation: "vm"` (below), or E2B or Daytona.

## A project in, its changes out

`from:` copies a local folder (inside `root:`) into the sandbox when it starts: git's files when it's a repository (tracked, plus untracked ones that aren't ignored), else everything outside `node_modules`, `.git`, `.venv` and the like. The agent works on the copy. `diff` then says what it changed, and `apply` writes those changes back, after you've looked:

```halo
tool Repo : Remote("docker", from: ".", image: "node:22")
tool Git : Git(".", write: true)
agent Dev [anthropic/claude-sonnet-4-5, preset: Coder, sandbox: Repo]

pipeline Fix(issue: String) -> Result:
  issue
    |> Dev.work("Fix this. Run the tests until they pass.") as report
    |> Repo.diff() as changes
    |! yield(msg: "Apply this change?", [context.data.changes.patch]) as review
    |? (context.data.review.approved == true)
    |> Repo.apply() as applied
    |> Git.commit(message: "{{issue}}")
```

- `diff` compares the sandbox's files with the ones it was given (with no `from:`, with nothing, so it lists everything the agent made). It skips the same folders, and dot-folders at the top (`.cache`, `.local`…) the project didn't have. `patch` is a unified diff; binary files are named, not shown.
- `apply` writes added and changed files, and deletes deleted ones, under `to:` (default: the `from:` folder). Like `download`, it can't leave `root:`. It is a `write`, so `ApproveEffects(write)` or a `|! yield` before it puts a person in charge of what lands.
- `from:` works with every sandbox kind; it is copied in as one archive, at most 20,000 files and 50 MB.
- Credential files stay behind: `.env` and `.env.*` (but not `.env.example` and other templates), private keys (`*.pem`, `*.key`, `id_rsa`…), and logins such as `.npmrc`, `.pypirc`, `.netrc` and `.git-credentials`. A secret goes in through [`secrets:`](#secrets) instead, where policies limit it and output masks it. To copy one in anyway, name it exactly in `files:`. A credential file the sandbox writes is listed as `outside` and never applied over yours.

### Only some of the project

`files:` narrows `from:` to some of its folders and files, for a task that should see and change only those:

```halo
tool Billing : Remote("docker", from: ".", files: ["src/billing", "test/billing"], image: "node:22")
```

- Only those paths are copied in. The rest of the project isn't in the sandbox at all.
- `diff` shows changes inside them. Changes elsewhere (build output, caches, an edit the agent shouldn't have made) are listed apart, as `outside`, and not shown.
- `apply` writes back only changes inside them, to where they came from (`to:` can't move them), and returns the rest as `outside`. Nothing outside `files:` is ever written.
- `upload` and `download` refuse a local path outside them.

Paths are relative to the `from:` folder, with no leading `/` and no `..`. For a sandbox agent, an `AllowFiles` policy does the same (see [Sandbox agents' limits](#sandbox-agents-limits)). For one call, a [scope](../guide/architecture/scopes.md) can narrow `files:`, `hosts:` and `secrets:` further (`|> Task(...) within t.scope`); it gets a fresh sandbox, never a fork of the run's.

## Forks

In a Docker or unkernel sandbox, each branch of a fan-out (`|* { ... }` or `|* each`) gets its own copy of the sandbox as it was when the fan-out started. Three attempts at a fix don't trip over each other, and each starts from the same files. After the fan-out, `keep(fork: n)` carries on with branch `n`'s sandbox:

```halo
tool Lab : Remote("docker", from: ".")
agent Dev [anthropic/claude-sonnet-4-5, preset: Coder, sandbox: Lab]
agent Picker [anthropic/claude-sonnet-4-5]
  system "Reply with JSON: {\"index\": <the number of the attempt you pick, from 0>}"

pipeline BestOfThree(task: String) -> Result:
  task
    |* each(style in ["minimal", "thorough", "fast"]) => Dev.work("Do it, {{style}}. Run the tests.") as attempts
    |> Picker.choose("Which attempt passed its tests with the smallest change?", context.data.attempts) as best
    |> Lab.keep(fork: context.data.best.index)
    |> Lab.diff()
```

A branch that never used the sandbox has nothing to keep. The branches' containers stop when the fan-out ends; what they did is kept as snapshots (images) until the run ends. E2B and Daytona sandboxes don't fork: a fan-out's branches share the run's one sandbox. (An unkernel fork is a copy of the guest's memory, saved to a file: 20 to 50 MB and a second or two each.)

## Rewind and pauses

A Docker sandbox's files follow the run:

- In a `@checkpoint` pipeline, the sandbox is saved (`docker commit`) at each step where it changed. `halo rewind` to step N starts the new run's sandbox from the files it had after step N, not from scratch. These snapshots outlive the run, for rewinding later.
- When a run pauses (at `|! yield`, say), its Docker sandboxes are saved and stopped, so a pause that lasts days holds no containers. `halo resume` starts them again from the snapshot, on the same Docker. E2B and Daytona sandboxes stay up while a run pauses, as before.

Snapshots are images named `halo-sandbox:...`, labelled `created-by=halo`. `halo sandboxes` lists them (and running sandboxes); `halo sandboxes prune` removes them.

## Allowed hosts

`hosts:` lets a Docker or unkernel sandbox reach only those hosts (for unkernel, see [above](#unkernel-linux-inside-halo) for how). `"*.pythonhosted.org"` means that domain and its subdomains:

```halo
tool Lab : Remote("docker", hosts: ["pypi.org", "*.pythonhosted.org", "registry.npmjs.org"])
```

The sandbox sits on an internal Docker network with no route out, not even to this machine. Its only way out is a proxy (a small, locked-down container from `oven/bun:1-alpine`) that lets through connections to those hosts, and `HTTP_PROXY` and `HTTPS_PROXY` point at it, so `pip`, `npm`, `curl` and `git` over HTTPS work as usual. A connection to any other host is refused: the run's result for that command says so (`blocked: ["evil.example"]`), and it is recorded in `context.meta.violations` (rule `AllowHosts`, phase `tool`). A program that ignores the proxy settings can't get out at all; it doesn't get a name lookup either.

What the proxy checks:

- **Ports:** HTTPS on 443 and plain HTTP on 80, nothing else.
- **Addresses:** an allowed name that resolves to a private, loopback or link-local address (a cloud's metadata service at `169.254.169.254`, say) is refused, and the proxy connects to the address it checked. `hosts:` takes names only: no IP addresses, no `localhost`.
- **The site, not just the server:** over HTTPS, the TLS server name must be the host the connection was opened to; over plain HTTP, the proxy sets the `Host` header itself. So allowing `pypi.org` doesn't let a request reach another site on the same CDN by naming it.

One gap remains: inside an encrypted connection, a CDN may route a request by its `Host` header, which the proxy can't see without decrypting. Allowing a host on a shared CDN (Fastly, Cloudflare) is a narrow way out rather than a sealed one, so keep `hosts:` short, and keep secrets out of a sandbox whose hosts aren't ones you'd hand them to anyway.

For a sandbox agent, an `AllowHosts` policy does the same, so the rule sits with the agent's other policies:

```halo
policy Deps : AllowHosts("pypi.org", "*.pythonhosted.org")

agent Dev [anthropic/claude-sonnet-4-5, preset: Coder, sandbox: "docker"]
  requires Deps
```

Several `AllowHosts` policies narrow, by pattern: `AllowHosts("*.stripe.com")` and `AllowHosts("api.stripe.com", "pypi.org")` together allow only `api.stripe.com`. `AllowHosts` needs a sandbox the agent owns (`sandbox: "docker"` or `"auto"`); for a `Remote` tool shared with the pipeline, put `hosts:` on its declaration. Docker and [unkernel](#unkernel-linux-inside-halo) enforce it. E2B and Daytona can't, so `hosts:` with them is an error rather than a promise Halo can't keep; `network: false` is the way to cut a Docker sandbox off entirely.

## Secrets

`secrets:` gives a Docker sandbox's commands environment variables from Halo's own environment, such as a test API key:

```halo
tool Pay : Remote("docker", from: ".", files: ["src/billing"], secrets: ["STRIPE_TEST_KEY"], hosts: ["api.stripe.com"])
```

- Each command (`run`) gets them, by name. The values are passed to `docker exec` in its environment, never on a command line, and never in the container's settings, so `docker commit` doesn't save them there, and a resumed or rewound sandbox gets them from Halo's environment again. A file a command writes them into is another matter: it is saved in snapshots like any file.
- Their values are masked in everything that comes back to the run: output, file contents, file names, blocked hosts and error messages show `[secret STRIPE_TEST_KEY]` instead, ignoring case. (Values shorter than 4 characters aren't masked.)
- File content that holds a secret's value doesn't leave the sandbox: a `read` that would come back as base64, a `download`, and an `apply` that includes such a file are refused (`apply` then writes nothing).
- Masking catches accidents, not an agent set on getting a secret out: it can encode the value first. What stops that is `hosts:`, so the code holding the secret can reach only the service it's for.
- A secret that isn't set is an error when the sandbox starts. Write names (`secrets: ["STRIPE_TEST_KEY"]`), not values (`Env.STRIPE_TEST_KEY`); the validator says so. Names that change how the shell or Docker runs (`PATH`, `HOME`, `LD_*`, `DOCKER_*`, `*_PROXY`…) can't be secrets.
- Only Docker sandboxes take `secrets:`; E2B, Daytona and unkernel refuse it. Give a secret to a sandbox with `hosts:` so the code that holds it can reach only the service it's for.

## Sandbox agents' limits

For an agent with its own sandbox (`sandbox: "docker"` or `"auto"`), policies set these limits, so they sit with the agent's other rules:

| Policy | Sets | |
|---|---|---|
| `AllowHosts("pypi.org", ...)` | `hosts:` | [Allowed hosts](#allowed-hosts) |
| `AllowFiles("src/billing", ...)` | `from: "."` and `files:` | [Only some of the project](#only-some-of-the-project) |
| `AllowSecrets("STRIPE_TEST_KEY", ...)` | `secrets:` | [Secrets](#secrets) |

```halo
policy Billing : AllowFiles("src/billing", "test/billing") & AllowHosts("api.stripe.com") & AllowSecrets("STRIPE_TEST_KEY")

agent Payments [anthropic/claude-sonnet-4-5, preset: Coder, sandbox: "docker"]
  requires Billing
```

Several policies narrow: each path, host and secret must be allowed by every rule of its kind. So a broad policy for a role and a narrow one for a task combine into the narrow one. For a `Remote` tool shared with the pipeline, put `hosts:`, `files:` and `secrets:` on its declaration instead; the policies are an error there. `AllowHosts` needs Docker or unkernel and `AllowSecrets` needs Docker; `AllowFiles` works with every sandbox kind.

## Isolation

A Docker container shares this machine's kernel. `isolation: "vm"` asks for more: a container runtime registered with Docker that gives each container its own kernel, such as gVisor (`runsc`) or Kata Containers. Halo picks one Docker reports (`docker info`), and refuses to start, saying what's missing, if there's none. `runtime:` names one yourself.

```halo
tool Lab : Remote("docker", isolation: "vm")
tool Lab : Remote("auto", isolation: "vm")       // a Docker VM runtime if there is one, else E2B or Daytona
```

E2B and Daytona run each sandbox in its own VM already. unkernel is not a hypervisor (see [above](#unkernel-linux-inside-halo)), so `isolation: "vm"` with it is an error.

## A machine over SSH

```halo
tool Box : Remote("deploy@build.example.com")
tool Box : Remote("ssh://deploy@10.0.0.5:2222", key: "~/.ssh/ci_ed25519")
tool Box : Remote("staging")                       // a Host alias from ~/.ssh/config
```

Halo runs the `ssh` on this machine, so your keys, your agent and the host aliases in `~/.ssh/config` (`HostName`, `User`, `Port`, `IdentityFile`, `ProxyJump`) all apply. It never prompts for anything (`BatchMode`). Each call is its own connection, unless you ask for [one per run](#one-connection-per-run). Other options: `key:`, `connect_timeout:` (seconds, default 15), `cwd:` (the default folder for `run`), `timeout_ms:`, `ssh:` (the ssh program), and the three that make a machine safer to hand over: [`commands:` and `denyCommands:`](#which-commands-may-run) and [`reuse:`](#one-connection-per-run).

`diff`, `apply` and `keep` are for sandboxes, so an agent isn't offered them on a machine over SSH. `halo plan` shows where each SSH tool goes: the host, the login and port (or that `~/.ssh/config` decides), which key, how the host's key is checked, whether the run shares one connection, and the [command rules](#which-commands-may-run) in force: the tool's own, and each agent's policies'.

### What your ssh config can't change

Some settings in `~/.ssh/config` would hand the remote host more than a place to run commands. Halo sets these on every call, and ssh takes the first value it gets, so a `Host *` block can't turn them back on:

| Setting | Halo's value | Why |
|---|---|---|
| `StrictHostKeyChecking` | `yes` (`accept-new` with `accept_new_hosts: true`) | `no` would connect to whoever answers |
| `ForwardAgent`, `ForwardX11`, `GSSAPIDelegateCredentials` | `no` | the host could use your keys or credentials to log in elsewhere as you |
| `ClearAllForwardings`, `Tunnel` | `yes`, `no` | no ports or tunnels open between the host and this machine |
| `PermitLocalCommand`, `RemoteCommand`, `RequestTTY`, `EscapeChar` | `no`, `none`, `no`, `none` | nothing runs here, and the command is the one Halo sends |
| `ControlMaster`, `ControlPath`, `ControlPersist` | `no`, `none`, `no` | each call is its own connection, not one shared with your other ssh sessions. With `reuse: true` these three are replaced by a private socket made for the run ([below](#one-connection-per-run)); your config's socket is never used |
| `VerifyHostKeyDNS` | `no` | a host key is trusted only from known_hosts or `hostKey:` |

ssh also gets only `PATH`, `HOME`, `USER`, `LOGNAME`, `SSH_AUTH_SOCK`, `KRB5CCNAME`, `TMPDIR`, `LANG`, `LC_ALL` and `LC_CTYPE` from Halo's environment. So `SendEnv *` in a config file can't send your API keys to the host.

### Host keys

By default the host's key must already be in `known_hosts`, and a key that doesn't match is refused. Three ways to say which key to trust:

```halo
tool Box : Remote("deploy@build.example.com", hostKey: "SHA256:rqHBoqTqavuOg1MchxTFBTtPkCiMS3pyWA4UzaE4tn8")
tool Box : Remote("deploy@build.example.com", hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBk1FqzfEaSaOw2sMCLMRc3M6tAORun7UnfSdL3H8rya")
tool Box : Remote("deploy@build.example.com", knownHosts: "ci/known_hosts")
```

- `hostKey:` trusts only that key, and ignores `known_hosts`. Give a fingerprint (on the host, `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`) or the public key itself. A list (`hostKey: ["SHA256:…", "SHA256:…"]`) trusts any of them, for when a key is being replaced. With a fingerprint, pin the kind of key ssh asks for first (usually ed25519); with a public key, Halo asks for that kind. Needs OpenSSH 8.5 or later on this machine.
- `knownHosts:` checks keys against only that file (`ssh-keyscan host > ci/known_hosts`, then check what it holds).
- `accept_new_hosts: true` trusts a host's key the first time Halo connects to it, and refuses a key that later changes. That first connection could be to someone else, so `halo validate` warns about it unless `knownHosts:` is set too. It can't go with `hostKey:`.

Before it starts ssh, Halo checks the arguments it is about to give it against what the declaration says: every setting in the table above is first, a pinned `hostKey:` comes with the `KnownHostsCommand` that enforces it (and no known_hosts file), `knownHosts:` and `accept_new_hosts:` are what they say, nothing forwards, and the host is the one argument after `--`. If anything doesn't match, the call fails with `refusing to connect` and ssh is never started. This guards how Halo builds the options (a shared connection swaps three of them); it doesn't read the key the host shows, which is ssh's job.

### Which commands may run

By default `run` sends whatever it's given, so the only limits are the user's own on the host. `commands:` and `denyCommands:` on the declaration, and the `AllowCommands` and `DenyCommands` policies for an agent, narrow it to the commands you name:

```halo
tool Box : Remote("ops@prod-1.example.com", commands: ["uptime", "df -h", "ls *"], denyCommands: ["ls /etc/shadow"])

policy LookAround : AllowCommands(Box, "systemctl status *", "journalctl --no-pager -u app *", "df -h")

agent Oncall [anthropic/claude-haiku-4-5, tools: auto]
  equips Box
  requires LookAround
```

A command is checked as words, not as text:

1. It is read as **one simple command**: words separated by blanks, with `'…'`, `"…"` and `\c` quoting. Anything else is refused, not guessed at: `;` `&` `|` `<` `>` `(` `)`, `$`, backticks, a glob (`*`, `?`, `[`), `{…}`, `~`, a leading `#`, a newline, or a first word like `FOO=1` (which sets a variable). `systemctl status nginx; rm -rf /` is refused whole, whatever `systemctl status *` allows.
2. Its words are matched against the patterns. A pattern is words too. With no `*` the command must be exactly those words (`df -h` allows `df -h`, not `df -h /`). A `*` on its own at the end allows any further words, none included (`systemctl status *`). A `?` on its own is exactly one word (`ls ?`). A word `re:` and a regular expression, quoted (`'re:\d+'`), matches one word whole, on the same safe engine as `DenyArgs` and `Match`: `head -n 're:\d+' ?`. The first word must be a literal program name, so a pattern can't be `*`. A `DenyCommands` pattern matches as a prefix: `DenyCommands(Box, "rm")` refuses `rm -rf /` too.
3. **What is sent is not the text that came in.** It is the words that were checked, each in single quotes: `'systemctl' 'status' 'nginx'`. So what runs is exactly the argv that was matched, whatever the text looked like.

Which means a few things are refused that you might expect to work:

- A word with a `'`, a backslash or a `!` (`grep "it's"`). fish, csh and tcsh read those differently inside single quotes, so on a host with one of them as the login shell the command could run as something other than the checked words. Use a regular expression or a file instead.
- `env:` on the call, whatever its value. `PATH`, `LD_PRELOAD` or `BASH_ENV` change what an allowed program does. `cwd:` can't hold the same three characters.
- Anything, when a rule allows no commands (`commands: []`, or `AllowCommands(Box)` with none): the validator says so.

Rules add up and never widen: a call must pass the tool's `commands:` and every `AllowCommands` of the agent's policies (each is an allow-list of its own), and match no `denyCommands:` or `DenyCommands` pattern. A rule that can't be decided (a pattern that couldn't be read, a regular expression that ran out of time) refuses. `commands:` holds for every caller, a pipeline's own `Box.run(...)` included; the policies hold for the agents that require them. The rules apply to `run` on every kind of `Remote`, sandboxes included, and a refused command doesn't start a sandbox. The `command` in the result is the one that was sent.

What it can't do:

- It can't see what a program does with its arguments. `find * -exec`, `less` (`!sh`), `vim`, `awk`, `sed`, `git -c core.pager=…`, `tar --to-command`, `env`, `xargs`, `sudo` and the shells all run other commands. `halo validate` warns when an allow pattern leaves one of them open (`find *`, `sudo *`); a fixed command like `find / -name core` is fine.
- `write` and `upload` aren't commands, so these rules don't limit them, and a file written there can be run by any allowed program that takes a script (`bash *`). To keep an agent from changing the host, also drop them: `AllowTools(Box.run, Box.read, Box.list)`.
- It is no stronger than the host. On a machine you care about, also restrict the key itself: a `command=` option in `authorized_keys` that runs a script reading `SSH_ORIGINAL_COMMAND` and allowing only a list, and a user whose rights are read rights.
- The program is found on the remote shell's `PATH`, as the user has it.

Existing `DenyArgs("Box.run", "command", "…")` and `Match("command", "…")` rules still work and still check the raw text. They sit beside these: use them for what you want to refuse by shape (`DenyArgs` for `/etc/shadow` anywhere in a command), and `AllowCommands` for what to allow.

### One connection per run

```halo
tool Box : Remote("deploy@build.example.com", reuse: true)
```

Without it, every call is a new connection: a handshake and a login, often a second or more on a far host. With `reuse: true`, the run's calls to the tool share one, through a socket made for that run:

- The first call opens the connection (`ControlMaster=auto`, `ControlPersist=60`), later calls join it, and when the run ends Halo closes it (`ssh -O exit`) and removes the socket's folder. A run that pauses closes it too, so a pause that lasts days holds no connection; the next call opens a new one.
- Anyone who can open that socket can run commands on the host as you, with no key. So it lives in a folder Halo makes new for the run (mode 0700, under `XDG_RUNTIME_DIR`, else the temp folder, named at random, not after the host). Before every call Halo checks that the folder is a real folder owned by this user and closed to others, and that anything at the socket's path is a socket this user made; if not, the call is refused and ssh isn't started.
- Two runs never share a socket, even to the same host, and two tools in one run don't either. A fan-out's branches share the run's. A call with no run behind it (a direct provider call) never shares.
- The options that keep a host from reaching you (the table above) still apply: the connection is opened with them, and `ControlMaster`, `ControlPath` and `ControlPersist` are replaced by the run's, not added after.
- If Halo is killed, the sockets are removed as it exits where it can, and an idle connection closes itself 60 seconds after its last call. A folder left behind by a killed process is empty and harmless; it can be deleted.
- A host's `MaxSessions` (10 by default) limits how many calls share one connection at once. A call over the limit fails before the command starts, so it can be retried.
- Needs a Unix-like system: OpenSSH on Windows has no connection sharing.

### What the trace records

Each call to a machine over SSH (`run`, `read`, `write`, `list`, `upload`, `download`) adds a record to `context.meta.remote`, as a `remote` event, and to the run's trace chain:

```json
{ "kind": "remote", "tool": "Box", "method": "run", "host": "build.example.com", "user": "deploy", "port": 22,
  "hostKeyCheck": "pinned", "hostKeys": ["SHA256:rqHB…"], "outcome": "ok",
  "command": "'systemctl' 'status' 'nginx'", "argv": ["systemctl", "status", "nginx"],
  "exitCode": 0, "stdoutSha256": "…", "stdoutBytes": 412, "stderrBytes": 0,
  "reused": true, "agent": "Oncall", "startedAt": "…", "ms": 412 }
```

- Output is kept by hash and size, not content: the trace outlives a run's logs. `read`, `write`, `upload` and `download` record the path, size and sha256 of what moved. `env:` records names, never values. Anything the run read from its environment (an API key in a command) is masked, as in every result.
- `outcome` is `ok`, `error` (the call failed: `error` says why) or `refused` (a `commands:` rule stopped it before anything was sent). A command an agent's *policy* refused never reaches the tool; it is in `context.meta.violations` instead.
- `user` is the login the declaration names. When it names none, ssh's config picks it, which Halo doesn't read, so the record has none. `hostKeyCheck` (and `hostKeys`) is how the host's key was *required* to be checked: Halo reads the key the host showed no more than ssh tells it, so this is what ssh was told to demand, not a reading of the key.
- `argv` is the command's words when it was one simple command, which a rule guarantees. `reused` is true when the call joined a connection that was already open.
- In the chain, the record is part of the stage's effects (without `startedAt`, `ms` or `reused`, which change from run to run), so `verifyTrace` covers what ran where, as whom, and what came back.
- A run keeps the first 10,000 records in `meta.remote`; the chain and the events have every one.

### Exit codes and retries

ssh exits 255 both when it can't connect and when the remote command itself exits 255. Halo tells them apart: the remote shell prints a marker before the command starts.

- No marker: ssh never got as far as running anything. The error says it couldn't reach the host, and `@retry` may try again.
- The command started and exited 255: that is its result (`exitCode: 255`), like any other exit code.
- The command started and then the connection dropped: the error says it may have run, and it is never retried, since running it again could do its work twice.

### Files

`write` (and `upload`) writes to a new file next to the target, then renames it over the target. A reader never sees half a file, and a write that is cut short leaves the old file as it was. The new file keeps the old one's permissions. A symlink at the path is replaced by the file, not written through.

The host must look like a host. Anything starting with `-`, or containing spaces or shell characters, is refused, so a value can't turn into an ssh option. To reach a host literally named `e2b` or `daytona`, write `ssh://e2b`.

## Keeping it in bounds

`run` and `write` are `external`: they change a computer that isn't this one. So a policy can keep an agent to looking only:

```halo
policy LookOnly : AllowEffects(read)

agent Inspector [anthropic/claude-haiku-4-5, tools: auto]
  equips Box
  requires LookOnly           // read, list and info only
```

To narrow `run` itself, name the commands ([Which commands may run](#which-commands-may-run)): `AllowCommands(Box, "systemctl status *", "df -h")` lets an agent look at a server's services and disk and nothing else.

On a server you care about, use an SSH key that can do only what the agent should, such as a separate user, or a `command=` restriction in `authorized_keys`. Command rules are enforced here, on this machine; the host's own limits are the ones that hold if this machine is the thing that's compromised. Give the agent a sandbox instead when it doesn't need your machine.
