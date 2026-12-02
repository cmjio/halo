# Deploying

The runtime needs **Bun**. It uses `Bun.file`, `Bun.CryptoHasher`, `bun:sqlite`, `Bun.SQL`, and `Bun.spawn`. Node-based hosts can't run it, including Next.js on Node, AWS Lambda's Node runtimes, and Cloudflare Workers. Any host that runs a Bun process works: a VM, a container (`oven/bun`), or a PaaS that runs Docker images.

The simplest way to run pipelines as a service is [`halo serve`](./serving.md): an HTTP API, webhooks, schedules, approval links, and Studio in one process. For a worked example with a `Dockerfile`, a Fly.io config and a volume for paused runs, start from a [blueprint](./blueprints.md).

## Generate the files for your platform

`halo deploy init` writes the files that run this project on a host you control, and `halo deploy check` tells you what is still missing before you deploy. Neither needs a network, an account, or Docker.

```bash
halo deploy init --target fly        # or docker, render, cloudrun
halo deploy check --target fly       # preflight
```

| Target | Writes | State (paused runs, schedules) lives in |
|---|---|---|
| `docker` | `Dockerfile`, `.dockerignore`, `compose.yaml` | a named volume at `/app/.halo` |
| `fly` | `Dockerfile`, `.dockerignore`, `fly.toml` | a Fly volume at `/app/.halo`; one machine that stays on |
| `render` | `Dockerfile`, `.dockerignore`, `render.yaml` | a Render disk at `/app/.halo` (needs a paid instance type) |
| `cloudrun` | `Dockerfile`, `.dockerignore`, `.gcloudignore`, `deploy-cloudrun.sh` | a bucket (`HALO_STATE_STORE`): Cloud Run has no disk that outlives an instance |

Every `Dockerfile` is `FROM ghcr.io/cmjio/halo:<this Halo's minor version>`, copies the project, and runs `halo validate --strict` while it builds, so a broken pipeline fails the deploy and not the first request. `.dockerignore` keeps `.env` files, `.git` and the state in `.halo` out of the image, and keeps `.halo/packages`, as `halo push` does. The platform file sets up the volume, the health check (`/healthz`), and the variables the project reads: the provider keys for the models its pipelines call, and every `Env.NAME` in a tool declaration or `halo.json`, found the way `halo plan` finds them. `init` won't overwrite a file (`--force` does; `--dry-run` prints them). `--name`, `--region` and `--image-tag` change what the files say.

On Fly and Render the generated `Dockerfile` switches to `USER root`. Those platforms mount a volume owned by root, which the image's own user (`halo`, uid 1000) can't write to. The cost is that tools that run commands (`Bash`, `Code`) run as root in the container; keep their policies tight, or build your own entrypoint that fixes the volume's owner and then drops privileges. The generated files have been checked against each platform's file format and command-line flags, but not deployed: if your volume is writable by uid 1000, delete the `USER root` line.

What `halo deploy check` looks at, with the exit code 1 if any of it is an error (`--strict` counts warnings too):

- **Pipelines.** Every `.halo` file validates with `--strict`, the same command the image build runs. `halo.json` is what `halo serve` accepts: its schedules, webhooks and watches name pipelines that exist and aren't `@private`, crons and time zones parse, and no two files declare the same pipeline.
- **Variables.** The key for each model a pipeline can reach (`halo plan` walks the stages; a model nothing calls needs none), the `Env.NAME` each tool and `halo.json` reads, `E2B_API_KEY` or `DAYTONA_API_KEY` for sandboxes, `OLLAMA_HOST` for local models (a container's `localhost` is not your machine), and the state store's credentials. Each is reported with what reads it.
- **The token.** `HALO_SERVE_TOKEN` (or `token`, or `users`, in `halo.json`). A container listens on every interface, so `halo serve` refuses to start without one.
- **State.** If a pipeline can pause for a person, keeps `@thread` state, or `halo.json` has schedules or watches, the platform file has to keep `/app/.halo` (or the target has to be given a state store). Schedules and watches also need a machine that stays up: Fly's `auto_stop_machines`, Cloud Run's `--min-instances 1`, and Render's free plan are checked.
- **Docker.** None of these platforms has Docker inside the container. Sandboxes of `"docker"`, `"auto"` with `hosts:`, `isolation:` or `secrets:` (or `AllowHosts` on the agent), and `keep(fork: n)` are errors there. `"auto"` needs a cloud sandbox key instead, and forks of a fan-out's branches (a Docker feature) are a warning, since E2B and Daytona branches share one sandbox. A Chrome tool or a `Remote` over SSH needs a browser or an `ssh` the image doesn't have, unless your `Dockerfile` installs it.
- **Leaks and slips.** A `.env` file the image would copy, secrets written into `halo.json`, `halo.json`'s `host` pinned to localhost (it beats the address `PORT` picks), stores that write outside `.halo`, installed packages hidden by the volume (deploy those with `halo push`, below), and approval links on a platform that doesn't tell Halo its address.

Where the variables are checked is where you run the command. Run it in CI with the deploy secrets exposed, or point `--env-file` at a file of the production values (values are used and never printed), or pass `--skip-env` to list what the host must have without testing this machine's environment. With no `--target`, it uses the platform file it finds in the folder.

These commands prepare a deployment on your own infrastructure. They don't deploy anything: you run `docker compose up`, `fly deploy`, `gcloud run deploy`, or push to Render. A hosted service that does that for you isn't built.

## Use what you already have

Each of these is one line or one step in a setup you already run. They ship from Halo 0.5.0.

| You already use | Add Halo with |
|---|---|
| Docker, or any host that runs images | `docker run -p 8080:8080 -v "$PWD:/app" -e HALO_SERVE_TOKEN -e ANTHROPIC_API_KEY ghcr.io/cmjio/halo` |
| Render, Railway, Heroku, Cloud Run, Fly | `halo deploy init`, or a Dockerfile of two lines (below). `halo serve` reads `PORT`; Render, Railway and Fly also give it the app's public address, and on Heroku and Cloud Run you set `HALO_PUBLIC_URL` yourself |
| GitHub Actions | `uses: cmjio/halo@v0.5.0`, then `halo` in any later step |
| npm, pnpm, Yarn or Bun | `npm install --save-dev @halolang/halo`, then `npx halo ...` |
| cron, a shell script, a CI job | `halo run flow.halo --json` (install with `curl -fsSL https://halolang.com/install.sh \| sh`) |
| Another service, in any language | `POST /api/pipelines/<name>/runs` on `halo serve`, or a webhook |
| Claude, Cursor, other MCP clients | `halo mcp`, or `/mcp` on `halo serve` |

### The container image

`ghcr.io/cmjio/halo` is Debian slim with the `halo` binary, `git` and `pdftotext`, for `linux/amd64` and `linux/arm64`. It runs `halo serve` in `/app` as user `halo` (uid 1000), with `PORT=8080`. Tags: the version (`0.5.0`), the minor version (`0.5`), and `latest`.

```bash
# Serve the pipelines in this folder
docker run -p 8080:8080 -v "$PWD:/app" \
  -e HALO_SERVE_TOKEN=change-me -e ANTHROPIC_API_KEY ghcr.io/cmjio/halo

# Any other command
docker run --rm -v "$PWD:/app" ghcr.io/cmjio/halo test main.halo --arg topic=tides
```

To deploy to a host that builds from a Dockerfile:

```dockerfile
FROM ghcr.io/cmjio/halo:0.5
COPY --chown=halo . .
```

- It refuses to serve without `HALO_SERVE_TOKEN`, because it listens on every interface inside the container.
- Paused runs, schedule state, telemetry and stores live in `/app/.halo`. Mount a volume there so runs waiting for approval survive a restart, and so scheduled runs aren't repeated or forgotten. On a host without volumes, set `HALO_STATE_STORE` to a bucket instead (see [State without a disk](./serving.md#state-without-a-disk)).
- The container's clock is UTC. Set `timezone` in `halo.json` for schedules in local time (see [Schedules](./serving.md#schedules)).
- On Linux, a bind-mounted folder must be writable by uid 1000. Otherwise add `--user "$(id -u)"`. A volume a platform mounts (Fly, Render) is owned by root; see `USER root` above.
- A volume at `/app/.halo` also hides the `.halo/packages` the image was built with. If the project uses installed packages, deploy it with `halo push` and `HALO_PROJECT` (below): the pull puts the packages on the volume.
- `halo upgrade` doesn't replace the binary in the image. Use a newer tag.

### Deploy without building an image

The image above already has everything except your project. Instead of building your own image around it (which needs Docker where you build), push the project to a bucket and point the stock image at it:

```bash
# From your machine or CI. No Docker.
halo push --to s3://my-bucket/halo/app
# ✓ Pushed version 3f9c1a2b7d04 to s3://my-bucket/halo/app (14 file(s), 38 KB; 14 new)
```

On the host, run `ghcr.io/cmjio/halo` as it is, with:

| Variable | Value |
|---|---|
| `HALO_PROJECT` | `s3://my-bucket/halo/app` |
| `HALO_STATE_STORE` | `s3://my-bucket/halo/state`, if the host has no lasting disk (see [State without a disk](./serving.md#state-without-a-disk)) |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_ENDPOINT` | The bucket's credentials (the `AWS_` names work too) |
| `HALO_SERVE_TOKEN`, provider keys | As always |

`halo serve` pulls the project into `/app` before it starts. After that, a deploy is `halo push`:

- The server checks for a new version every 30 seconds (`HALO_PROJECT_POLL`). When there is one it pulls it, lets running pipelines reach a stopping point, and starts again on the new files in the same process. No container is replaced, so there is no old container left running the old project.
- If the new version doesn't start (a pipeline has an error), the server goes back to the version it was running, keeps serving it, and logs why. Push a fix and it switches.
- `GET /healthz` reports `project`, the version being served. `halo push` prints the version it pushed, so a deploy script can wait until they match.
- `halo push` checks the project the way `halo serve` does and refuses to push one with errors (`--force` pushes anyway).
- What is pushed: the files git tracks or would track (everything outside dot-folders when there is no git repository), plus installed packages (`.halo/packages`). Never `.env` files, `.git`, `node_modules`, or the state in `.halo`. Secrets stay on the host, as environment variables.
- The same files are the same version, whoever pushes them. The last five versions are kept (`--keep N`).
- A folder works in place of a bucket (`halo push --to /mnt/shared/app`), for hosts with a shared mount.

The project and its state can share one bucket under different prefixes.

### GitHub Actions

```yaml
- uses: cmjio/halo@v0.5.0
  with:
    command: validate --strict pipelines/
- run: halo test pipelines/support.halo -p HandleEmail --body samples/email.json --mocks samples/mocks.json
```

The action installs the version of the tag you use (or `version:`), caches it, and puts `halo` on `PATH` for later steps, on Linux, macOS and Windows runners. `command` is optional. Its output `version` is the installed version.

### npm

```bash
npx @halolang/halo init my-project       # without installing
npm install --save-dev @halolang/halo    # then npx halo, or halo in package.json scripts
```

The package is a small launcher. npm installs the standalone binary for your machine as an optional dependency (`@halolang/halo-<platform>`), so it needs no Bun. It covers macOS, Linux (glibc and musl, x64 and arm64) and Windows x64. If your install omits optional dependencies, or your x64 CPU lacks AVX2, use the install script instead. Update with your package manager; `halo upgrade` says so.

The npm package is the CLI only. To use Halo as a library in a Bun app, see [Option 2](#option-2-embed-the-runtime-in-a-bun-server).

### Sandboxes in production

`Remote("docker")` and `sandbox: "docker"` start containers with the `docker` on the machine Halo runs on. `Remote("unkernel")` needs no Docker, so it may work there if the host's Bun has JSPI and there is memory for the guest (this has not been tried on those hosts); it is slow for CPU-bound work, and its wall is Halo's own process. Halo's own image, and hosts like Fly, Render, Railway, Heroku and Cloud Run, have no Docker inside, so a Docker sandbox can't start there. (Mounting the host's Docker socket into Halo's container would make it work, and would give every agent with a sandbox control of the host: don't.)

Use `sandbox: "auto"` (or `Remote("auto")`) and set `E2B_API_KEY` or `DAYTONA_API_KEY` where you deploy: the same file uses Docker on your laptop and in CI, and a cloud sandbox in production. Allowed hosts (`hosts:`, `AllowHosts`), forks and saved sandboxes need Docker (or unkernel), and `secrets:` needs Docker, so a pipeline that relies on them should run where one of those is: a VM or a CI runner. See [Coding Agents That Run Their Code](../coding-agents.md#which-sandbox).

## Running pipelines yourself

The options below run pipelines from your own process instead of `halo serve`.

## Option 1: run the CLI

For scheduled or one-off jobs, run the CLI directly:

```bash
bun run index.ts run workflows/triage.halo --arg repo=acme/api --json --no-telemetry
```

- Set the provider keys (`ANTHROPIC_API_KEY`, …) in the environment.
- Without a terminal, a run that reaches `|! yield` or `~> listen` **pauses**. It is saved to `.halo/runs/<runId>.json` (with its trace and call history in `<runId>.log.jsonl`, which each later pause only appends to) and prints the `halo resume` command. Use `--auto-approve` for unattended jobs that should never wait.
- `--json` prints the output, status, and full `context` (cost, calls, trace) for your logs.
- The exit code is 1 when validation fails, an error is thrown, or a policy blocks the run. Halted and paused runs exit with 0, so check `status` in the JSON.

## Option 2: embed the runtime in a Bun server

```ts
import { compile, FileRunStore, HaloRuntime } from "halo";

const { ast, ok, diagnostics } = compile(await Bun.file("workflows/support.halo").text());
if (!ok) throw new Error(JSON.stringify(diagnostics));

const runtime = new HaloRuntime({
  runStore: new FileRunStore("/var/lib/halo/runs"),   // paused runs survive restarts
  vectorPath: "/var/lib/halo/vectors.sqlite",
}).load(ast);

Bun.serve({
  port: 3000,
  routes: {
    "/tickets": {
      POST: async (req) => {
        const { ticket } = await req.json();
        const result = await runtime.run("HandleTicket", { ticket });
        // status "paused": a human must answer; store result.runId with the ticket
        return Response.json({ status: result.status, runId: result.runId, output: result.output });
      },
    },
    "/runs/:id/answer": {
      POST: async (req) => {
        const result = await runtime.signal(req.params.id, "yield", await req.json());
        return Response.json({ status: result.status, output: result.output });
      },
    },
  },
});
```

- Load the program once and reuse the runtime across requests. Runs don't share state.
- With a `FileRunStore`, any process that loads the same `.halo` program can resume a paused run. Use one directory on shared storage, or implement `RunStore` over your database. The default `MemoryRunStore` loses paused runs on restart.
- `signal()` throws a `SignalError` (`RUN_NOT_FOUND`, `SIGNAL_MISMATCH`). Map it to a 404 or 409.
- Pass `{ signal: AbortSignal }` to `runtime.run` to cancel runs when clients disconnect. Use `@timeout` on pipelines and agents to bound run time.
- Call `runtime.close()` on shutdown to release SQLite and Postgres handles.

## Long runs

Multi-agent pipelines can take minutes. If your HTTP host has a request time limit, accept the request, run the pipeline in the background (or in a queue worker), and report `result.status` and `output` when it finishes. `@checkpoint` writes a snapshot after each stage to `.halo/checkpoints/` (appending to its log, so a long run stays cheap to checkpoint), so a crashed run can continue with `runtime.resume(path)` or `halo run --checkpoint <path>`.

## Configuration

| Variable | Used for |
|---|---|
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`, `OPENROUTER_API_KEY`, `TOGETHER_API_KEY`, `REPLICATE_API_TOKEN` | Model providers |
| `HALO_API_KEY` | Fallback for any provider without its own key |
| `OLLAMA_HOST` | Ollama server (default `http://localhost:11434`) |
| Whatever your tools read with `Env.X` | e.g. `GITHUB_TOKEN`, `SLACK_BOT_TOKEN`, `RESEND_API_KEY`, `DATABASE_URL` |

There is no project config file. Configure the runtime in code (`RuntimeConfig`) or with CLI flags (`--router`, `--api-key`).

These files are written relative to the working directory unless you configure other paths:

| Path | Written by | Configure with |
|---|---|---|
| `.halo/runs/` | paused runs (CLI) | `FileRunStore(dir)` |
| `.halo/checkpoints/` | `@checkpoint` (snapshots and step histories) | `checkpointDir` |
| `.halo/vectors.sqlite` | `VectorStore` | `vectorPath` |
| `.halo/threads.sqlite` | `@thread` state | `threadPath` |
| `.halo/telemetry.db` | the CLI (Studio) | `--no-telemetry` |

`File` stores write wherever they are declared.

## Costs and safety

- `MaxSpend(usd)` caps the cost of **each run**. There is no monthly or cross-run budget. Use `getCostTracker()` or your own accounting for that.
- Costs are estimates from built-in price tables.
- Run `halo validate --strict` in CI so that policies the runtime can't enforce fail the build instead of being silently ignored.
