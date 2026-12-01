import { test, expect, describe, afterAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { appName, artifacts, imageTagFor, TARGETS, type Target } from "../src/deploy/artifacts";
import { checkDeploy, projectFacts, type CheckReport } from "../src/deploy/check";
import { cmdDeploy, parseEnvFile, type DeployFlags } from "../src/deploy/cli";

const root = resolve(`${import.meta.dir}/..`);
const tmp = mkdtempSync(join(tmpdir(), "halo-deploy-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** A project folder holding these files. */
function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmp, "p-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const HELLO = `agent Writer [anthropic/claude-haiku-4-5]

pipeline Hello(name: String) -> Result:
  name |> Writer.greet("Say hello to {{name}}")
`;

const REVIEWED = `agent Writer [anthropic/claude-haiku-4-5]

pipeline Draft(name: String) -> Result:
  name
    |> Writer.greet("Say hello to {{name}}") as draft
    |! yield(msg: "Send it?", [context.data.draft]) as review
`;

const levelOf = (r: CheckReport, id: string) => r.findings.filter((f) => f.id === id).map((f) => f.level);
const errors = (r: CheckReport) => r.findings.filter((f) => f.level === "error").map((f) => f.id);
const text = (r: CheckReport, id: string) => r.findings.filter((f) => f.id === id).map((f) => f.message).join("\n");
/** Every variable a project needs, set. */
const KEYS = { HALO_SERVE_TOKEN: "t", ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k" };

function flags(positional: string[], values: Record<string, string | string[]> = {}, bools: string[] = []): DeployFlags {
  const list = (n: string) => (values[n] === undefined ? [] : Array.isArray(values[n]) ? (values[n] as string[]) : [values[n] as string]);
  return { positional, bools: new Set(bools), get: (n) => list(n).at(-1), all: list };
}

async function halo(f: DeployFlags, env: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await cmdDeploy(f, { out: (l) => out.push(l), err: (l) => err.push(l) }, env);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("generated artifacts", () => {
  const options = (target: Target) => ({ target, name: "my-app", imageTag: "1.12", validate: ["pipelines/"], env: ["ANTHROPIC_API_KEY", "RESEND_API_KEY"] });
  const file = (target: Target, path: string) => artifacts(options(target)).find((f) => f.path === path)?.content ?? "";

  test("every target is the official image, validated while it builds", () => {
    for (const target of TARGETS) {
      const dockerfile = file(target, "Dockerfile");
      expect(dockerfile).toContain("FROM ghcr.io/cmjio/halo:1.12\n");
      expect(dockerfile).toContain("COPY --chown=halo . .");
      expect(dockerfile).toContain("RUN halo validate --strict pipelines/");
    }
  });

  test("the image tag follows the release line, and a prerelease keeps its own", () => {
    expect(imageTagFor("1.12.0")).toBe("1.12");
    expect(imageTagFor("1.13.0-next.2")).toBe("1.13.0-next.2");
    expect(imageTagFor(pkg.version)).toMatch(/^\d+\.\d+/);
  });

  test("only platforms with root-owned volumes run as root, and only compose needs the folder made", () => {
    expect(file("fly", "Dockerfile")).toContain("USER root");
    expect(file("render", "Dockerfile")).toContain("USER root");
    expect(file("docker", "Dockerfile")).not.toContain("USER root");
    expect(file("cloudrun", "Dockerfile")).not.toContain("USER root");
    expect(file("docker", "Dockerfile")).toContain("RUN mkdir -p .halo");
  });

  test("a validate path with a space is quoted", () => {
    const dockerfile = artifacts({ ...options("docker"), validate: ["my flows/", "a;b.halo"] })[0]!.content;
    expect(dockerfile).toContain("RUN halo validate --strict 'my flows/' 'a;b.halo'");
  });

  test(".dockerignore keeps secrets and state out, and packages in", () => {
    const ignore = file("fly", ".dockerignore").split("\n");
    for (const line of [".env", ".env.*", ".git", "node_modules", ".halo/*", "!.halo/packages"]) expect(ignore).toContain(line);
    expect(ignore.indexOf("!.halo/packages")).toBeGreaterThan(ignore.indexOf(".halo/*"));
  });

  test("compose names the token as required, passes the keys through, and keeps a volume at /app/.halo", () => {
    const compose = Bun.YAML.parse(file("docker", "compose.yaml")) as any;
    const service = compose.services["my-app"];
    expect(service.build).toBe(".");
    expect(service.ports).toEqual(["8080:8080"]);
    expect(service.environment.HALO_SERVE_TOKEN).toContain(":?");
    expect(Object.keys(service.environment)).toEqual(["HALO_SERVE_TOKEN", "HALO_PUBLIC_URL", "ANTHROPIC_API_KEY", "RESEND_API_KEY"]);
    expect(service.volumes).toEqual(["halo-state:/app/.halo"]);
    expect(compose.volumes).toHaveProperty("halo-state");
  });

  test("fly.toml is valid TOML: a volume at /app/.halo, one always-on machine, a health check", () => {
    const fly = Bun.TOML.parse(file("fly", "fly.toml")) as any;
    expect(fly.app).toBe("my-app");
    expect(fly.mounts).toEqual({ source: "halo_state", destination: "/app/.halo" });
    expect(fly.http_service).toMatchObject({ internal_port: 8080, auto_stop_machines: "off", min_machines_running: 1 });
    expect(fly.http_service.checks[0].path).toBe("/healthz");
    expect(file("fly", "fly.toml")).toContain("ANTHROPIC_API_KEY=... RESEND_API_KEY=...");
  });

  test("render.yaml is valid YAML: a disk, a generated token, keys asked for, a health check", () => {
    const render = Bun.YAML.parse(file("render", "render.yaml")) as any;
    const web = render.services[0];
    expect(web).toMatchObject({ type: "web", name: "my-app", runtime: "docker", healthCheckPath: "/healthz" });
    expect(web.disk).toEqual({ name: "halo-state", mountPath: "/app/.halo", sizeGB: 1 });
    expect(web.envVars).toEqual([
      { key: "HALO_SERVE_TOKEN", generateValue: true },
      { key: "ANTHROPIC_API_KEY", sync: false },
      { key: "RESEND_API_KEY", sync: false },
    ]);
    expect(web.plan).not.toBe("free");
  });

  test("the Cloud Run script is valid shell, keeps one always-on instance, and needs a state bucket", () => {
    const script = file("cloudrun", "deploy-cloudrun.sh");
    const syntax = Bun.spawnSync(["sh", "-n"], { stdin: new TextEncoder().encode(script) });
    expect(syntax.exitCode).toBe(0);
    expect(script).toContain("--min-instances 1 --max-instances 1");
    expect(script).toContain("--no-cpu-throttling");
    expect(script).toContain("--allow-unauthenticated");
    expect(script).toContain("HALO_SERVE_TOKEN=halo-serve-token:latest");
    expect(script).toContain("ANTHROPIC_API_KEY=anthropic-api-key:latest");
    expect(script).toContain("S3_SECRET_ACCESS_KEY=s3-secret-access-key:latest");
    expect(script).toContain("HALO_STATE_STORE");
    expect(script).toContain("HALO_PUBLIC_URL=$URL");
    expect(artifacts(options("cloudrun")).map((f) => f.path)).toEqual(["Dockerfile", ".dockerignore", "deploy-cloudrun.sh", ".gcloudignore"]);
  });

  test("a variable name that isn't one is left out of the generated files", () => {
    const bad = artifacts({ ...options("render"), env: ["OK_KEY", "bad key: x"] })[2]!.content;
    expect(bad).toContain("key: OK_KEY");
    expect(bad).not.toContain("bad key");
  });

  test("names are made safe for Fly and Cloud Run", () => {
    expect(appName("My Project_2!")).toBe("my-project-2");
    expect(appName("123")).toBe("halo-app");
    expect(appName("a".repeat(80)).length).toBeLessThanOrEqual(40);
  });
});

describe("halo deploy init", () => {
  test("writes the files for a target, with the variables the project reads", async () => {
    const dir = project({ "main.halo": HELLO, "halo.json": JSON.stringify({ files: ["main.halo"] }) });
    const r = await halo(flags(["init", dir], { target: "fly", name: "hello-app", region: "ams" }));
    expect(r.code).toBe(0);
    for (const f of ["Dockerfile", ".dockerignore", "fly.toml"]) expect(existsSync(join(dir, f))).toBe(true);
    expect(readFileSync(join(dir, "Dockerfile"), "utf8")).toContain("RUN halo validate --strict main.halo");
    const fly = readFileSync(join(dir, "fly.toml"), "utf8");
    expect(fly).toContain('app = "hello-app"');
    expect(fly).toContain('primary_region = "ams"');
    expect(fly).toContain("ANTHROPIC_API_KEY=...");
    expect(r.out).toContain("fly volumes create halo_state --size 1 --region ams");
  });

  test("refuses to overwrite, and writes nothing then; --force overwrites", async () => {
    const dir = project({ "main.halo": HELLO, Dockerfile: "FROM mine\n" });
    const r = await halo(flags(["init", dir], { target: "render" }));
    expect(r.code).toBe(1);
    expect(r.err).toContain("Dockerfile already exists");
    expect(readFileSync(join(dir, "Dockerfile"), "utf8")).toBe("FROM mine\n");
    expect(existsSync(join(dir, "render.yaml"))).toBe(false);
    expect((await halo(flags(["init", dir], { target: "render" }, ["force"]))).code).toBe(0);
    expect(readFileSync(join(dir, "Dockerfile"), "utf8")).toContain("FROM ghcr.io/cmjio/halo");
  });

  test("--dry-run prints the files and writes none", async () => {
    const dir = project({ "main.halo": HELLO });
    const r = await halo(flags(["init", dir], { target: "docker" }, ["dry-run"]));
    expect(r.code).toBe(0);
    expect(r.out).toContain("--- compose.yaml");
    expect(r.out).toContain("--- Dockerfile");
    expect(existsSync(join(dir, "Dockerfile"))).toBe(false);
  });

  test("a missing or unknown target, and bad names, are errors", async () => {
    const dir = project({ "main.halo": HELLO });
    expect((await halo(flags(["init", dir]))).err).toContain("Which platform?");
    expect((await halo(flags(["init", dir], { target: "heroku" }))).err).toContain('Unknown target "heroku"');
    expect((await halo(flags(["init", dir], { target: "fly", name: "Bad Name" }))).err).toContain("--name");
    expect((await halo(flags(["init", dir], { target: "fly", "image-tag": "a b" }))).err).toContain("--image-tag");
    expect((await halo(flags(["init", join(dir, "nope")], { target: "fly" }))).err).toContain("is not a folder");
    expect(existsSync(join(dir, "Dockerfile"))).toBe(false);
  });

  test("bare halo deploy says what exists, and unknown subcommands say there is no hosted service", async () => {
    expect((await halo(flags([]))).out).toContain("halo deploy init");
    expect((await halo(flags(["--prod"]))).err).toContain("no hosted Halo Cloud");
  });

  test("what init writes, check accepts, for every target", async () => {
    for (const target of TARGETS) {
      const dir = project({
        "pipelines/main.halo": REVIEWED,
        "halo.json": JSON.stringify({ files: ["pipelines/"], publicUrl: "https://halo.example.com", ...(target === "cloudrun" ? { state: { store: "s3://bucket/halo" } } : {}) }),
      });
      expect((await halo(flags(["init", dir], { target }))).code).toBe(0);
      const report = checkDeploy({ root: dir, env: { ...KEYS, S3_ACCESS_KEY_ID: "a", S3_SECRET_ACCESS_KEY: "s" } });
      expect(report.target).toBe(target);
      expect(report.targetFrom).toBe("files");
      expect(errors(report)).toEqual([]);
      expect(report.warnings).toBe(0);
    }
  });
});

describe("halo deploy check: the project", () => {
  test("a clean project with its variables set has no errors", () => {
    const r = checkDeploy({ root: project({ "main.halo": HELLO }), env: KEYS });
    expect(errors(r)).toEqual([]);
    expect(levelOf(r, "validate")).toEqual(["ok"]);
    expect(levelOf(r, "env")).toEqual(["ok"]);
  });

  test("pipelines that don't validate fail the check, warnings included, as the image build would", () => {
    const broken = checkDeploy({ root: project({ "main.halo": "pipeline Oops(\n" }), env: KEYS });
    expect(errors(broken)).toContain("validate");
    const warned = checkDeploy({ root: project({ "main.halo": HELLO.replace("anthropic/claude-haiku-4-5", "nosuchprovider/model") }), env: KEYS });
    expect(errors(warned)).toContain("validate");
    expect(text(warned, "validate")).toContain("halo validate --strict");
  });

  test("no .halo files, or files outside the folder, are errors", () => {
    expect(errors(checkDeploy({ root: project({ "README.md": "x" }), env: KEYS }))).toContain("files");
    const outside = checkDeploy({ root: project({ "main.halo": HELLO, "halo.json": JSON.stringify({ files: ["../elsewhere/"] }) }), env: KEYS });
    expect(text(outside, "files")).toContain("outside the project folder");
    const missing = checkDeploy({ root: project({ "halo.json": JSON.stringify({ files: ["flows/"] }) }), env: KEYS });
    expect(text(missing, "files")).toContain("doesn't exist");
  });

  test("halo.json that halo serve would refuse: bad JSON, unknown, private or duplicated pipelines, a bad cron", () => {
    expect(text(checkDeploy({ root: project({ "main.halo": HELLO, "halo.json": "{" }), env: KEYS }), "config")).toContain("not valid JSON");
    const config = {
      schedules: [{ pipeline: "Nope", cron: "0 9 * * *" }, { pipeline: "Hello", cron: "not a cron" }, { pipeline: "Hello", cron: "0 9 * * *", tz: "Mars/Base" }],
      webhooks: [{ pipeline: "Missing" }],
    };
    const r = checkDeploy({ root: project({ "main.halo": HELLO, "halo.json": JSON.stringify(config) }), env: KEYS });
    const messages = text(r, "config");
    expect(messages).toContain("schedule in halo.json names Nope");
    expect(messages).toContain('Schedule "not a cron"');
    expect(messages).toContain("Mars/Base");
    expect(messages).toContain("webhook in halo.json names Missing");
    const dup = checkDeploy({ root: project({ "a.halo": HELLO, "b.halo": HELLO }), env: KEYS });
    expect(text(dup, "duplicate")).toContain('Pipeline "Hello" is declared in both a.halo and b.halo');
    const priv = checkDeploy({ root: project({ "main.halo": HELLO.replace("pipeline Hello", "@private\npipeline Hello"), "halo.json": JSON.stringify({ schedules: [{ pipeline: "Hello", cron: "0 9 * * *" }] }) }), env: KEYS });
    expect(text(priv, "config")).toContain("@private");
  });

  test("halo.json can't pin the server to localhost, and secrets in it are flagged", () => {
    const r = checkDeploy({ root: project({ "main.halo": HELLO, "halo.json": JSON.stringify({ host: "127.0.0.1", token: "hunter2", webhooks: [{ pipeline: "Hello", secret: "Env.HOOK" }] }) }), env: { ...KEYS, HOOK: "x" } });
    expect(errors(r)).toContain("host");
    expect(text(r, "secrets-in-config")).toContain("token");
    expect(text(r, "secrets-in-config")).not.toContain("webhooks");
  });
});

describe("halo deploy check: variables", () => {
  test("the model's key, the token and tools' Env.X are required, each saying what reads it", () => {
    const flow = `tool Mail : Email(Env.RESEND_API_KEY, from: Env.SUPPORT_FROM)

${HELLO.replace("Writer.greet", "Writer.greet")}`;
    const r = checkDeploy({ root: project({ "main.halo": flow }), env: {} });
    const env = r.env.map((n) => n.names.filter((x) => x !== "HALO_API_KEY").join("|"));
    expect(env).toEqual(["HALO_SERVE_TOKEN", "ANTHROPIC_API_KEY", "RESEND_API_KEY", "SUPPORT_FROM"]);
    expect(r.env.every((n) => !n.set)).toBe(true);
    expect(text(r, "env")).toContain("anthropic/claude-haiku-4-5, called by Writer in Hello");
    expect(text(r, "env")).toContain("tool Mail (Email) in main.halo");
    expect(errors(r).filter((e) => e === "env")).toHaveLength(4);
  });

  test("HALO_API_KEY stands in for a provider's key, and an empty value is not set", () => {
    expect(errors(checkDeploy({ root: project({ "main.halo": HELLO }), env: { HALO_SERVE_TOKEN: "t", HALO_API_KEY: "k" } }))).toEqual([]);
    expect(errors(checkDeploy({ root: project({ "main.halo": HELLO }), env: { ...KEYS, ANTHROPIC_API_KEY: "  " } }))).toEqual(["env"]);
  });

  test("only the models a pipeline can reach need a key", () => {
    const flow = `agent Used [anthropic/claude-haiku-4-5]
agent Unused [openai/gpt-4o]

pipeline Hello(name: String) -> Result:
  name |> Used.greet("Say hello to {{name}}")
`;
    const r = checkDeploy({ root: project({ "main.halo": flow }), env: { HALO_SERVE_TOKEN: "t", ANTHROPIC_API_KEY: "k" } });
    expect(errors(r)).toEqual([]);
    expect(checkDeploy({ root: project({ "main.halo": flow }), env: { HALO_SERVE_TOKEN: "t", OPENAI_API_KEY: "k" } }).env.find((n) => n.names.includes("ANTHROPIC_API_KEY"))?.set).toBe(false);
  });

  test("an Ollama model needs a server a container can reach", () => {
    const r = checkDeploy({ root: project({ "main.halo": HELLO.replace("anthropic/claude-haiku-4-5", "ollama/llama3.2") }), env: { HALO_SERVE_TOKEN: "t" } });
    expect(text(r, "env")).toContain("OLLAMA_HOST is not set");
    expect(text(r, "env")).toContain("a container's localhost is not your machine");
  });

  test("the token can come from halo.json (a named variable, or users), but a named variable has to be set", () => {
    const named = project({ "main.halo": HELLO, "halo.json": JSON.stringify({ token: "Env.MY_TOKEN" }) });
    expect(text(checkDeploy({ root: named, env: { ANTHROPIC_API_KEY: "k" } }), "env")).toContain("HALO_SERVE_TOKEN or MY_TOKEN is not set");
    expect(errors(checkDeploy({ root: named, env: { ANTHROPIC_API_KEY: "k", MY_TOKEN: "t" } }))).toEqual([]);
    const users = project({ "main.halo": HELLO, "halo.json": JSON.stringify({ users: { ana: { token: "Env.ANA" } } }) });
    expect(errors(checkDeploy({ root: users, env: { ANTHROPIC_API_KEY: "k", ANA: "t" } }))).toEqual([]);
    expect(text(checkDeploy({ root: users, env: { ANTHROPIC_API_KEY: "k" } }), "env")).toContain("ANA is not set");
  });

  test("a state store needs its credentials", () => {
    const dir = project({ "main.halo": HELLO, "halo.json": JSON.stringify({ state: { store: "s3://bucket/state" } }) });
    expect(text(checkDeploy({ root: dir, env: KEYS }), "env")).toContain("S3_ACCESS_KEY_ID or AWS_ACCESS_KEY_ID is not set");
    expect(errors(checkDeploy({ root: dir, env: { ...KEYS, AWS_ACCESS_KEY_ID: "a", S3_SECRET_ACCESS_KEY: "s" } }))).toEqual([]);
  });

  test("--skip-env lists what to set on the host and doesn't fail for it", () => {
    const r = checkDeploy({ root: project({ "main.halo": HELLO }), env: {}, skipEnv: true });
    expect(errors(r)).toEqual([]);
    expect(text(r, "env")).toContain("ANTHROPIC_API_KEY");
    expect(text(r, "env")).toContain("not checked here");
  });

  test("an env file is read, and its values are never in the output", async () => {
    expect(parseEnvFile('# c\nexport A=1\nB="two words"\nC=\'q\' \nD=x # note\nbad line\n')).toEqual({ A: "1", B: "two words", C: "q", D: "x" });
    const dir = project({ "main.halo": HELLO });
    const file = join(dir, "prod.env");
    writeFileSync(file, "HALO_SERVE_TOKEN=super-secret-token\nANTHROPIC_API_KEY=sk-secret\n");
    const r = await halo(flags(["check", dir], { "env-file": file }, ["json"]), {});
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("super-secret-token");
    expect(r.out).not.toContain("sk-secret");
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, errors: 0 });
    expect((await halo(flags(["check", dir], { "env-file": join(dir, "none.env") }))).err).toContain("no such file");
  });
});

describe("halo deploy check: Docker", () => {
  const SANDBOXES = `tool Lab : Remote("docker")
agent Dev [anthropic/claude-haiku-4-5, sandbox: "docker"]

pipeline Build(task: String) -> Result:
  task |> Dev.work("Do {{task}}")
`;

  test("a Docker sandbox is an error where there is no Docker, and E2B or Daytona are the way out", () => {
    const r = checkDeploy({ root: project({ "main.halo": SANDBOXES }), env: KEYS, target: "fly" });
    expect(errors(r)).toContain("docker");
    expect(text(r, "docker")).toContain('tool Lab in main.halo is Remote("docker")');
    expect(text(r, "docker")).toContain('agent Dev in main.halo has sandbox: "docker"');
    expect(text(r, "docker")).toContain("Fly.io");
    const e2b = checkDeploy({ root: project({ "main.halo": SANDBOXES.replaceAll('"docker"', '"e2b"') }), env: KEYS, target: "fly" });
    expect(errors(e2b)).toEqual(["env"]);
    expect(text(e2b, "env")).toContain("E2B_API_KEY is not set");
    expect(errors(checkDeploy({ root: project({ "main.halo": SANDBOXES.replaceAll('"docker"', '"e2b"') }), env: { ...KEYS, E2B_API_KEY: "k" }, target: "fly" }))).toEqual([]);
  });

  test('"auto" needs a cloud key there, and hosts: needs Docker whatever the key', () => {
    const auto = `tool Lab : Remote("auto")
agent Dev [anthropic/claude-haiku-4-5, sandbox: Lab]

pipeline Build(task: String) -> Result:
  task |> Dev.work("Do {{task}}")
`;
    const dir = project({ "main.halo": auto });
    expect(text(checkDeploy({ root: dir, env: KEYS }), "env")).toContain("E2B_API_KEY or DAYTONA_API_KEY is not set");
    expect(errors(checkDeploy({ root: dir, env: { ...KEYS, DAYTONA_API_KEY: "k" } }))).toEqual([]);
    const hosts = project({ "main.halo": auto.replace('Remote("auto")', 'Remote("auto", hosts: ["pypi.org"])') });
    const r = checkDeploy({ root: hosts, env: { ...KEYS, E2B_API_KEY: "k" } });
    expect(errors(r)).toEqual(["docker"]);
    expect(text(r, "docker")).toContain("hosts:");
    const policy = `policy Net : AllowHosts("pypi.org")
agent Dev [anthropic/claude-haiku-4-5, sandbox: "auto"]
  requires Net

pipeline Build(task: String) -> Result:
  task |> Dev.work("Do {{task}}")
`;
    const p = checkDeploy({ root: project({ "main.halo": policy }), env: { ...KEYS, E2B_API_KEY: "k" } });
    expect(text(p, "docker")).toContain("AllowHosts");
  });

  test("forks and keep() are Docker's: the examples that use them are flagged", () => {
    const best = readFileSync(join(root, "examples/patterns/best-of-n.halo"), "utf8");
    const r = checkDeploy({ root: project({ "best-of-n.halo": best }), env: KEYS, target: "render" });
    expect(errors(r)).toEqual(expect.arrayContaining(["docker", "docker-keep"]));
    expect(text(r, "docker-keep")).toContain("Lab.keep in pipeline BestOfThree");
    const fan = `tool Lab : Remote("auto")
agent A [anthropic/claude-haiku-4-5, sandbox: Lab]
agent B [anthropic/claude-haiku-4-5, sandbox: Lab]

pipeline Race(task: String) -> Result:
  task
    |* {
      A.try("Do {{task}}"),
      B.try("Do {{task}}")
    }
`;
    const f = checkDeploy({ root: project({ "main.halo": fan }), env: { ...KEYS, E2B_API_KEY: "k" } });
    expect(levelOf(f, "docker-forks")).toEqual(["warn"]);
    expect(errors(f)).toEqual([]);
  });

  test("Chrome and SSH need programs the image doesn't have, unless the Dockerfile installs them", () => {
    const flow = `tool Web : Chrome()
tool Box : Remote("deploy@build.example.com")

${HELLO}`;
    const bare = checkDeploy({ root: project({ "main.halo": flow }), env: KEYS });
    expect(text(bare, "binary")).toContain("tool Web is a Chrome tool");
    expect(text(bare, "binary")).toContain("tool Box is a Remote over SSH");
    const dockerfile = "FROM ghcr.io/cmjio/halo:1.12\nUSER root\nRUN apt-get update && apt-get install -y chromium openssh-client\n";
    expect(errors(checkDeploy({ root: project({ "main.halo": flow, Dockerfile: dockerfile }), env: KEYS }))).toEqual([]);
  });
});

describe("halo deploy check: the platform", () => {
  const withFiles = (extra: Record<string, string>, base = REVIEWED, config: object = {}) => project({ "main.halo": base, "halo.json": JSON.stringify({ publicUrl: "https://x.example.com", ...config }), ...extra });
  const DOCKERFILE = "FROM ghcr.io/cmjio/halo:1.12\nCOPY --chown=halo . .\n";

  test("paused runs need a volume at /app/.halo: a config without one is an error, with one is fine", () => {
    const none = checkDeploy({ root: withFiles({ Dockerfile: DOCKERFILE, "fly.toml": 'app = "x"\n[http_service]\n  internal_port = 8080\n' }), env: KEYS });
    expect(none.target).toBe("fly");
    expect(text(none, "state")).toContain("mounts nothing at /app/.halo");
    expect(text(none, "state")).toContain("Draft can pause for a person");
    const yes = checkDeploy({ root: withFiles({ Dockerfile: DOCKERFILE, "fly.toml": '[mounts]\n  destination = "/app/.halo"\n  source = "s"\n' }), env: KEYS });
    expect(levelOf(yes, "state")).toEqual(["ok"]);
    const compose = checkDeploy({ root: withFiles({ Dockerfile: DOCKERFILE, "compose.yaml": "services:\n  a:\n    build: .\n" }), env: KEYS });
    expect(errors(compose)).toContain("state");
  });

  test("a project that keeps nothing needs no volume", () => {
    const r = checkDeploy({ root: withFiles({ Dockerfile: DOCKERFILE, "fly.toml": 'app = "x"\n' }, HELLO), env: KEYS });
    expect(r.findings.some((f) => f.id === "state")).toBe(false);
  });

  test("Cloud Run has no disk: state needs a bucket", () => {
    const script = "gcloud run deploy x --min-instances 1 --no-cpu-throttling\n";
    const none = checkDeploy({ root: withFiles({ Dockerfile: DOCKERFILE, "deploy-cloudrun.sh": script }), env: KEYS, target: "cloudrun" });
    expect(text(none, "state")).toContain("no disk that outlives an instance");
    const viaEnv = checkDeploy({ root: withFiles({ Dockerfile: DOCKERFILE, "deploy-cloudrun.sh": script }), env: { ...KEYS, HALO_STATE_STORE: "/mnt/state" }, target: "cloudrun" });
    expect(levelOf(viaEnv, "state")).toEqual(["ok"]);
    const viaConfig = checkDeploy({ root: withFiles({ Dockerfile: DOCKERFILE, "deploy-cloudrun.sh": script }, REVIEWED, { state: { store: "/mnt/state" } }), env: KEYS, target: "cloudrun" });
    expect(levelOf(viaConfig, "state")).toEqual(["ok"]);
  });

  test("schedules and watches need a machine that stays up", () => {
    const config = { schedules: [{ pipeline: "Hello", cron: "0 9 * * *", tz: "UTC" }] };
    const mount = '[mounts]\n  destination = "/app/.halo"\n';
    const fly = checkDeploy({ root: withFiles({ Dockerfile: DOCKERFILE, "fly.toml": `${mount}[http_service]\n  auto_stop_machines = "stop"\n` }, HELLO, config), env: KEYS });
    expect(errors(fly)).toEqual(["always-on"]);
    const on = checkDeploy({ root: withFiles({ Dockerfile: DOCKERFILE, "fly.toml": `${mount}[http_service]\n  auto_stop_machines = "off"\n` }, HELLO, config), env: KEYS });
    expect(errors(on)).toEqual([]);
    const run = checkDeploy({ root: withFiles({ Dockerfile: DOCKERFILE, "deploy-cloudrun.sh": "gcloud run deploy x --min-instances 0\n" }, HELLO, { ...config, state: { store: "s3://b/p" } }), env: { ...KEYS, S3_ACCESS_KEY_ID: "a", S3_SECRET_ACCESS_KEY: "s" }, target: "cloudrun" });
    expect(errors(run)).toEqual(["always-on"]);
    const render = checkDeploy({ root: withFiles({ Dockerfile: DOCKERFILE, "render.yaml": "services:\n  - plan: free\n    disk:\n      mountPath: /app/.halo\n" }, HELLO, config), env: KEYS });
    expect(errors(render)).toContain("always-on");
  });

  test("time zones are a note, not a failure", () => {
    const r = checkDeploy({ root: withFiles({}, HELLO, { schedules: [{ pipeline: "Hello", cron: "0 9 * * *" }] }), env: KEYS });
    expect(levelOf(r, "timezone")).toEqual(["info"]);
  });

  test("approval links need an address where the platform doesn't give one", () => {
    const dir = (config: object) => project({ "main.halo": REVIEWED, "halo.json": JSON.stringify(config), Dockerfile: DOCKERFILE, "compose.yaml": "volumes:\n  - s:/app/.halo\n", "fly.toml": 'destination = "/app/.halo"\n' });
    expect(levelOf(checkDeploy({ root: dir({}), env: KEYS, target: "docker" }), "public-url")).toEqual(["warn"]);
    expect(checkDeploy({ root: dir({}), env: KEYS, target: "fly" }).findings.some((f) => f.id === "public-url")).toBe(false);
    expect(checkDeploy({ root: dir({ publicUrl: "https://x" }), env: KEYS, target: "docker" }).findings.some((f) => f.id === "public-url")).toBe(false);
    expect(checkDeploy({ root: dir({}), env: { ...KEYS, HALO_PUBLIC_URL: "https://x" }, target: "docker" }).findings.some((f) => f.id === "public-url")).toBe(false);
  });

  test("a .env file that the image would copy is an error, until .dockerignore names it", () => {
    const leak = checkDeploy({ root: project({ "main.halo": HELLO, ".env": "ANTHROPIC_API_KEY=sk-x", Dockerfile: DOCKERFILE }), env: KEYS });
    expect(errors(leak)).toEqual(["env-in-image"]);
    expect(text(leak, "env-in-image")).toContain(".env would be copied");
    const safe = checkDeploy({ root: project({ "main.halo": HELLO, ".env": "x=1", ".dockerignore": "node_modules\n.env\n.env.*\n" }), env: KEYS });
    expect(levelOf(safe, "env-in-image")).toEqual(["ok"]);
    const example = checkDeploy({ root: project({ "main.halo": HELLO, ".env.example": "x=" }), env: KEYS });
    expect(example.findings.some((f) => f.id === "env-in-image")).toBe(false);
    const cloud = checkDeploy({ root: project({ "main.halo": HELLO, ".env": "x=1", ".dockerignore": ".env\n", ".gcloudignore": "node_modules\n" }), env: KEYS, target: "cloudrun" });
    expect(text(cloud, "env-in-image")).toContain("uploaded by gcloud");
  });

  test("installed packages sit under the state volume's mount", () => {
    const dir = withFiles({ Dockerfile: DOCKERFILE, "fly.toml": 'destination = "/app/.halo"\n', ".halo/packages/@acme/x/halo.json": "{}" });
    expect(levelOf(checkDeploy({ root: dir, env: KEYS }), "packages")).toEqual(["warn"]);
    expect(checkDeploy({ root: dir, env: KEYS, target: "cloudrun" }).findings.some((f) => f.id === "packages")).toBe(false);
  });

  test("stores that write outside .halo are flagged", () => {
    const flow = `tool Cache : KV("data/cache.sqlite")
tool Fine : KV(".halo/kv.sqlite")

${HELLO}`;
    const r = checkDeploy({ root: project({ "main.halo": flow }), env: KEYS });
    expect(text(r, "store-path")).toContain("tool Cache (KV)");
    expect(text(r, "store-path")).not.toContain("Fine");
  });

  test("a missing Dockerfile or platform config is a warning that names the command", () => {
    const none = checkDeploy({ root: project({ "main.halo": HELLO }), env: KEYS, target: "fly" });
    expect(levelOf(none, "dockerfile")).toEqual(["warn"]);
    const half = checkDeploy({ root: project({ "main.halo": HELLO, Dockerfile: DOCKERFILE }), env: KEYS, target: "render" });
    expect(text(half, "platform-file")).toContain("There is no render.yaml");
    expect(half.findings.find((f) => f.id === "platform-file")?.fix).toContain("halo deploy init --target render");
    const other = checkDeploy({ root: project({ "main.halo": HELLO, Dockerfile: "FROM debian\n" }), env: KEYS });
    expect(levelOf(other, "dockerfile")).toEqual(["info"]);
  });

  test("the target comes from --target, else the config files in the folder", () => {
    const dir = project({ "main.halo": HELLO, "fly.toml": "", "render.yaml": "" });
    const found = checkDeploy({ root: dir, env: KEYS });
    expect(found).toMatchObject({ target: "fly", targetFrom: "files" });
    expect(text(found, "target")).toContain("fly, render");
    expect(checkDeploy({ root: dir, env: KEYS, target: "render" })).toMatchObject({ target: "render", targetFrom: "flag" });
    expect(checkDeploy({ root: project({ "main.halo": HELLO }), env: KEYS }).target).toBeUndefined();
  });
});

describe("the command line", () => {
  test("check prints a report, exits 1 on errors, and --strict fails on warnings", async () => {
    const dir = project({ "main.halo": REVIEWED });
    const bad = await halo(flags(["check", dir]), {});
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("HALO_SERVE_TOKEN is not set");
    expect(bad.out).toMatch(/\d+ error\(s\), \d+ warning\(s\)/);
    const warned = await halo(flags(["check", dir], {}, ["skip-env"]), {});
    expect(warned.code).toBe(0);
    expect((await halo(flags(["check", dir], {}, ["skip-env", "strict"]), {})).code).toBe(0 + (checkDeploy({ root: dir, env: {}, skipEnv: true }).warnings ? 1 : 0));
    expect((await halo(flags(["check", dir], { target: "nope" }))).err).toContain("Unknown target");
  });

  test("the real binary runs init and check", () => {
    const dir = project({ "main.halo": REVIEWED, "halo.json": JSON.stringify({ publicUrl: "https://x.example.com" }) });
    const run = (...args: string[]) => {
      const p = Bun.spawnSync(["bun", join(root, "index.ts"), "deploy", ...args], { cwd: dir, env: { ...Bun.env, NO_COLOR: "1", ...KEYS } });
      return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
    };
    const init = run("init", "--target", "docker");
    expect(init.code).toBe(0);
    expect(existsSync(join(dir, "compose.yaml"))).toBe(true);
    expect(init.out).toContain("docker compose up -d --build");
    const check = run("check", "--json");
    expect(check.code).toBe(0);
    expect(JSON.parse(check.out)).toMatchObject({ target: "docker", ok: true });
    expect(projectFacts(dir).validate).toEqual(["."]);
  }, 60_000);
});
