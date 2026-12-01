/**
 * `halo deploy`: run a project on infrastructure you own.
 *
 *   halo deploy init --target docker|fly|render|cloudrun [dir] [--name n] [--region r] [--image-tag t] [--force] [--dry-run]
 *   halo deploy check [dir] [--target t] [--env-file f]... [--skip-env] [--strict] [--json]
 *
 * `init` writes a Dockerfile on the official image and the platform's own config. `check` is the
 * preflight: it needs no network, no Docker and no account. There is no hosted Halo Cloud to deploy
 * to yet (proposals/halo-cloud.md), so there is no bare `halo deploy`.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { appName, artifacts, imageTagFor, isTarget, STATE_PATH, TARGETS, TARGET_INFO, type Target } from "./artifacts.js";
import { checkDeploy, projectFacts, type CheckReport, type Finding } from "./check.js";

export interface DeployFlags {
  positional: string[];
  bools: Set<string>;
  get(name: string): string | undefined;
  all(name: string): string[];
}

export interface DeployIo {
  out(line: string): void;
  err(line: string): void;
}

export class DeployCliError extends Error {}

export const DEPLOY_HELP = `halo deploy: run a project on your own infrastructure

  halo deploy init --target <docker|fly|render|cloudrun> [dir]
      Write a Dockerfile on ghcr.io/cmjio/halo, a .dockerignore, and the platform's config
      (compose.yaml, fly.toml, render.yaml, or deploy-cloudrun.sh). Refuses to overwrite a file
      (--force overwrites; --dry-run prints them and writes nothing).
      --name <app>  --region <region>  --image-tag <tag> (default: this Halo's minor version)
  halo deploy check [dir] [--target <platform>]
      Preflight, offline: every pipeline validates, the variables the models and tools need are
      set, a token is set for a public address, state outlives a restart, and nothing needs
      Docker where the platform has none. Exits 1 on an error.
      --env-file <file>  also read variables from this file (repeatable); values are never printed
      --skip-env         don't ask whether variables are set here: list them for the host
      --strict           warnings fail too   --json   machine-readable`;

const useColor = process.stdout.isTTY && !Bun.env.NO_COLOR;
const paint = (code: number) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const red = paint(31);
const yellow = paint(33);
const green = paint(32);
const dim = paint(2);
const bold = paint(1);

const fail = (message: string): never => {
  throw new DeployCliError(message);
};

/** KEY=VALUE lines, as a .env file writes them. Values are used, never printed. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2]!.trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    out[m[1]!] = value;
  }
  return out;
}

function directory(flags: DeployFlags): string {
  const root = resolve(flags.positional[1] ?? ".");
  if (!existsSync(root) || !statSync(root).isDirectory()) fail(`${flags.positional[1] ?? "."} is not a folder`);
  return root;
}

function targetFlag(flags: DeployFlags, required: boolean): Target | undefined {
  const t = flags.get("target");
  if (t === undefined) return required ? fail(`Which platform? Pass --target ${TARGETS.join("|")}`) : undefined;
  return isTarget(t) ? t : fail(`Unknown target "${t}" (have: ${TARGETS.join(", ")})`);
}

function steps(target: Target, o: { name: string; env: string[]; region?: string }): string[] {
  const keys = o.env.length ? ` ${o.env.map((n) => `${n}=...`).join(" ")}` : "";
  switch (target) {
    case "docker":
      return [`HALO_SERVE_TOKEN=$(openssl rand -hex 24)${keys} docker compose up -d --build`];
    case "fly":
      return ["fly launch --copy-config --no-deploy", `fly volumes create halo_state --size 1 --region ${o.region ?? "iad"}`, `fly secrets set HALO_SERVE_TOKEN=$(openssl rand -hex 24)${keys}`, "fly deploy --ha=false"];
    case "render":
      return ["Push this folder to a Git repository, then in Render choose New, Blueprint and pick it. Render generates HALO_SERVE_TOKEN and asks for the rest."];
    case "cloudrun":
      return ["Put the secrets in Secret Manager (the commands are in deploy-cloudrun.sh), set HALO_STATE_STORE", "sh deploy-cloudrun.sh"];
  }
}

async function init(flags: DeployFlags, io: DeployIo): Promise<number> {
  const target = targetFlag(flags, true)!;
  const root = directory(flags);
  const name = flags.get("name") ?? appName(basename(root));
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) fail(`--name "${name}" must be lowercase letters, digits and dashes, starting with a letter (40 characters at most)`);
  const imageTag = flags.get("image-tag") ?? imageTagFor(pkg.version);
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(imageTag)) fail(`--image-tag "${imageTag}" is not a valid image tag`);
  const region = flags.get("region");
  if (region !== undefined && !/^[a-z0-9][a-z0-9-]{0,30}$/.test(region)) fail(`--region "${region}" is not a region name`);

  const facts = projectFacts(root, {});
  const files = artifacts({ target, name, region, imageTag, validate: facts.validate, env: facts.env, stateStore: facts.stateStore });

  if (flags.bools.has("dry-run")) {
    for (const f of files) io.out(`${bold(`--- ${f.path}`)}\n${f.content}`);
    return 0;
  }
  const clash = files.filter((f) => existsSync(join(root, f.path)));
  if (clash.length && !flags.bools.has("force")) fail(`Not written: ${clash.map((f) => f.path).join(", ")} already ${clash.length > 1 ? "exist" : "exists"}. Pass --force to overwrite, or --dry-run to see what would be written`);
  for (const f of files) await Bun.write(join(root, f.path), f.content);
  io.out(`${green("✓")} Wrote ${files.map((f) => f.path).join(", ")} for ${TARGET_INFO[target].label}`);
  if (facts.env.length) io.out(dim(`  Variables the project reads: ${facts.env.join(", ")} (plus HALO_SERVE_TOKEN)`));
  io.out("\nNext:");
  io.out("  halo deploy check" + (target ? ` --target ${target}` : "") + dim("   # preflight: offline, no account needed"));
  for (const s of steps(target, { name, env: facts.env, region })) io.out(`  ${s}`);
  if (TARGET_INFO[target].state === "volume") io.out(dim(`\n  Paused runs and schedule state live in ${STATE_PATH}: the generated config keeps a volume there.`));
  return 0;
}

const MARK: Record<Finding["level"], (s: string) => string> = { ok: green, error: red, warn: yellow, info: dim };
const SIGN: Record<Finding["level"], string> = { ok: "✓", error: "✗", warn: "!", info: "·" };

export function formatReport(report: CheckReport): string {
  const t = report.target ? `${TARGET_INFO[report.target].label}${report.targetFrom === "files" ? ` (found ${TARGET_INFO[report.target].file})` : ""}` : "no platform chosen";
  const lines = [bold(`halo deploy check: ${t}`), ""];
  const order: Finding["level"][] = ["error", "warn", "ok", "info"];
  for (const f of [...report.findings].sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level))) {
    const [first, ...rest] = f.message.split("\n");
    lines.push(`${MARK[f.level](SIGN[f.level])} ${first}`, ...rest);
    if (f.fix && f.level !== "ok") lines.push(dim(`    fix: ${f.fix}`));
  }
  const summary = `${report.errors} error(s), ${report.warnings} warning(s)`;
  lines.push("", report.errors ? red(summary) : report.warnings ? yellow(summary) : green(summary));
  return lines.join("\n");
}

async function check(flags: DeployFlags, io: DeployIo, env: Record<string, string | undefined>): Promise<number> {
  const target = targetFlag(flags, false);
  const root = directory(flags);
  const merged: Record<string, string | undefined> = { ...env };
  for (const file of flags.all("env-file")) {
    const path = resolve(file);
    if (!existsSync(path)) fail(`--env-file ${file}: no such file`);
    Object.assign(merged, parseEnvFile(readFileSync(path, "utf8")));
  }
  const report = checkDeploy({ root, env: merged, target, skipEnv: flags.bools.has("skip-env") });
  if (flags.bools.has("json")) {
    io.out(JSON.stringify({ ...report, env: report.env.map(({ names, why, set, level }) => ({ names, why, set, level })), ok: report.errors === 0 && !(flags.bools.has("strict") && report.warnings > 0) }, null, 2));
  } else io.out(formatReport(report));
  return report.errors || (flags.bools.has("strict") && report.warnings) ? 1 : 0;
}

export async function cmdDeploy(
  flags: DeployFlags,
  io: DeployIo = { out: (l) => console.log(l), err: (l) => console.error(l) },
  env: Record<string, string | undefined> = Bun.env,
): Promise<number> {
  const sub = flags.positional[0];
  try {
    if (sub === "init") return await init(flags, io);
    if (sub === "check") return await check(flags, io, env);
    if (sub === undefined || sub === "help") {
      io.out(DEPLOY_HELP);
      return sub === undefined ? 1 : 0;
    }
    return fail(`Unknown deploy command "${sub}" (try halo deploy init or halo deploy check). There is no hosted Halo Cloud to deploy to yet: these commands prepare a deployment on your own infrastructure`);
  } catch (err) {
    if (err instanceof DeployCliError) {
      io.err(red(`Error: ${err.message}`));
      return 1;
    }
    throw err;
  }
}
