/**
 * Built-in tool providers for local automation and common services:
 *
 *   tool Shell   : Bash()                          run(command: "...")
 *   tool Reader  : Browser()                       fetch(url) → page text
 *   tool History : File(".halo/chat.json", keep: 10)  read / append / clear
 *   tool Chat    : Slack(Env.SLACK_BOT_TOKEN)       post(channel:, text:, buttons:)
 *   tool Mail    : Email(Env.RESEND_API_KEY, from: "bot@example.com")  send, list, read, mark (see mail/provider.ts for via:)
 *   tool App     : Handoff(Env.APP_URL, secret: Env.HALO_HANDOFF_SECRET)  send(kind:, ...) → your app
 *   tool Repo    : GitHub(Env.GITHUB_TOKEN)        create_issue, comment, add_labels, create_pr, get_issue, list_issues, list_comments
 *   tool Tickets : Linear(Env.LINEAR_TOKEN)        create_issue(team:, title:, description:)
 *   tool Design  : Figma(Env.FIGMA_TOKEN)          get_file(file:), get_node(file:, node:)
 *
 * A token can also be written as a string: Slack("Env.SLACK_BOT_TOKEN").
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { HaloError, HttpError } from "./errors.js";
import { email } from "./mail/provider.js";
import { redirectProblem } from "./redirect.js";
import { SIGNATURE_HEADER, signBody } from "./signing.js";
import type { ToolCall, ToolProvider, ToolServices } from "./tools.js";
import { authFetch } from "./oauth.js";

/**
 * How a service's client sends: with the tool's OAuth connection (`auth:`), only to the service's
 * own origin, else with the token header it declares (`headers()` is called only then).
 */
function client(call: ToolCall, services: ToolServices, origin: string, headers: () => Record<string, string>): { send: typeof fetch; auth: Record<string, string> } {
  const signed = authFetch(call, services, origin);
  if (signed) return { send: ((url: string | URL, init?: RequestInit) => signed(url, init)) as typeof fetch, auth: {} };
  return { send: services.fetch, auth: headers() };
}

function str(v: unknown): string {
  return typeof v === "string" ? v : JSON.stringify(v);
}

function need(call: ToolCall, name: string, value: unknown): string {
  if (value === undefined || value === null || value === "") {
    throw new HaloError(`${call.tool.name}.${call.method} needs ${name}`, { code: "TOOL_ARGUMENT" });
  }
  return str(value);
}

function token(call: ToolCall, envHint: string): string {
  const t = call.named.token ?? call.config(0) ?? call.config("token") ?? call.config("apiKey");
  if (typeof t !== "string" || !t) throw new HaloError(`Tool "${call.tool.name}" needs a token, e.g. ${call.tool.provider}(Env.${envHint})`, { code: "TOOL_CONFIG" });
  return t;
}

async function json(res: Response, label: string): Promise<any> {
  const text = await res.text();
  if (!res.ok) throw new HttpError(`${label} failed (${res.status}): ${text.slice(0, 500)}`, res.status, text);
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return text;
  }
}

function unknownMethod(call: ToolCall, methods: string[]): never {
  throw new HaloError(`${call.tool.provider} tool "${call.tool.name}" has no method "${call.method}" (use ${methods.join(", ")})`, { code: "TOOL_METHOD" });
}

// ── Bash ──

/**
 * What every Bash command sees from Halo's own environment: enough to run tools, nothing that is a
 * key. Not HOME: a command gets a fresh, empty home of its own (see `bash`), so `~/.config/halo`
 * (OAuth tokens, package trust), `~/.ssh` and other tools' saved logins aren't where it looks.
 */
export const BASH_BASE_ENV = ["PATH", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TZ", "TERM"] as const;

/**
 * The environment a Bash declaration's commands run with: BASH_BASE_ENV from Halo's process,
 * plus what `env:` passes on. A list names variables, read from the runtime's environment
 * (RuntimeConfig.env, else Halo's) as Env.NAME is; an object gives values. Before 1.7.0 a
 * command inherited all of Halo's environment, every API key included.
 */
export function bashEnv(call: Pick<ToolCall, "tool" | "config">, environ: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of BASH_BASE_ENV) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  const pass = call.config("env");
  if (Array.isArray(pass)) {
    for (const name of pass) {
      if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new HaloError(`Tool "${call.tool.name}": env: lists variable names in quotes, e.g. env: ["DATABASE_URL"]`, { code: "TOOL_CONFIG" });
      }
      if (environ[name] !== undefined) env[name] = environ[name]!;
    }
  } else if (pass && typeof pass === "object") {
    for (const [k, v] of Object.entries(pass)) if (v !== undefined && v !== null) env[k] = typeof v === "string" ? v : JSON.stringify(v);
  } else if (pass !== undefined && pass !== null) {
    throw new HaloError(`Tool "${call.tool.name}": env: must be a list of variable names, e.g. env: ["DATABASE_URL"]`, { code: "TOOL_CONFIG" });
  }
  return env;
}

/**
 * Runs `command:` with bash in the current directory. Values inserted into the
 * command with {{...}} are shell-quoted by the runtime, so model output or user
 * input can't inject commands. A failing command is not an error: check
 * `exitCode` (e.g. with `|<> loop`). When stdout is JSON, it is also returned
 * parsed as `json`. The command sees only BASH_BASE_ENV and what `env:` passes on, with HOME a
 * fresh empty folder (removed afterwards) unless `env:` passes HOME on.
 */
export const bash: ToolProvider = async (call, services) => {
  const command = call.named.command;
  if (typeof command !== "string" || !command.trim()) {
    throw new HaloError(`${call.tool.name}.${call.method} needs command: "...", e.g. ${call.tool.name}.run(command: "bun test")`, { code: "TOOL_ARGUMENT" });
  }
  // A call may ask for less time than the tool's limit, never more: a model choosing the call
  // could otherwise keep a command running for as long as it liked.
  const limit = Number(call.config("timeout_ms") ?? 120_000);
  const asked = call.named.timeout_ms === undefined ? limit : Number(call.named.timeout_ms);
  const timeoutMs = Number.isFinite(asked) && asked > 0 ? Math.min(asked, limit) : limit;
  const env = bashEnv(call, services?.env ?? process.env);
  // A private HOME, as Code has, unless `env:` passes one on (env: ["HOME"] for the real one).
  const home = env.HOME === undefined ? mkdtempSync(join(tmpdir(), "halo-bash-")) : undefined;
  if (home) env.HOME = home;
  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    proc = Bun.spawn(["bash", "-c", command], { cwd: (call.config("cwd") as string | undefined) ?? process.cwd(), env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  } catch (e) {
    if (home) rmSync(home, { recursive: true, force: true });
    throw e;
  }
  const kill = () => proc.kill();
  call.signal.addEventListener("abort", kill, { once: true });
  const timer = setTimeout(kill, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const out = stdout.trimEnd();
    // Commands that print JSON (jq, curl, a script) also get it parsed, as `json`.
    let json: unknown;
    if (/^\s*[[{]/.test(out)) {
      try {
        json = JSON.parse(out);
      } catch {}
    }
    return { command, stdout: out, stderr: stderr.trimEnd(), exitCode, ...(json !== undefined ? { json } : {}) };
  } finally {
    clearTimeout(timer);
    call.signal.removeEventListener("abort", kill);
    if (home) rmSync(home, { recursive: true, force: true });
  }
};

export { shellQuote } from "./shell.js";

// ── Browser ──

function htmlToText(html: string): string {
  return html
    .replace(/<head[\s\S]*?<\/head>/i, " ")
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Fetches a page (`url:` or the pipeline value) and returns its readable text. */
export const browser: ToolProvider = async (call, { fetch }) => {
  const raw = need(call, "a url", call.named.url ?? call.positional[0]).trim();
  const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new HaloError(`${call.tool.name}: "${raw}" is not a URL`, { code: "TOOL_ARGUMENT" });
  }
  const res = await fetch(parsed, { headers: { "User-Agent": "Halo-Browser/1.0", Accept: "text/html,text/plain,*/*" }, signal: call.signal });
  const body = await res.text();
  if (!res.ok) throw new HttpError(`${call.tool.name} could not fetch ${parsed.href} (${res.status})`, res.status, body.slice(0, 500));
  const maxChars = Number(call.named.maxChars ?? call.config("maxChars") ?? 15_000);
  const isHtml = (res.headers.get("content-type") ?? "").includes("html") || /^\s*</.test(body);
  const title = isHtml ? (body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").trim() : "";
  const text = isHtml ? htmlToText(body) : body;
  return { url: parsed.href, title, content: text.length > maxChars ? `${text.slice(0, maxChars)}…` : text };
};

// ── File (conversation history / notes) ──

async function readEntries(path: string): Promise<string[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) return [];
  const data = await file.json().catch(() => []);
  return Array.isArray(data) ? data.map(str) : [];
}

const fileQueues = new Map<string, Promise<unknown>>();

/**
 * Run read-modify-write steps on one file one at a time: parallel appends (an agent that
 * equips the file, called from each) would otherwise read the same entries and drop each other's.
 */
function oneAtATime<T>(path: string, work: () => Promise<T>): Promise<T> {
  const key = resolve(path);
  const next = (fileQueues.get(key) ?? Promise.resolve()).then(work, work);
  const tail = next.catch(() => {});
  fileQueues.set(key, tail);
  void tail.then(() => fileQueues.get(key) === tail && fileQueues.delete(key));
  return next;
}

/** A JSON file of text entries: `read` (the last `keep`), `append`, `clear`. */
export const fileStore: ToolProvider = async (call) => {
  const path = call.config(0);
  if (typeof path !== "string" || !path) throw new HaloError(`Tool "${call.tool.name}" needs a file path, e.g. File(".halo/history.json")`, { code: "TOOL_CONFIG" });
  // When the path is filled from data (File(".halo/history-{{user}}.json")), it must stay in the
  // folder its fixed part names, so a value like "../../x" can't reach other files, and each value
  // must stay one name, so "x/../history-alice" can't reach another user's file in that folder.
  if (call.template0?.includes("{{")) {
    const fixed = call.template0.split("{{")[0]!;
    const folder = resolve(fixed.endsWith("/") ? fixed : dirname(`${fixed}x`));
    if (!resolve(path).startsWith(`${folder}${sep}`)) {
      throw new HaloError(`Tool "${call.tool.name}": "${path}" is outside ${relative(process.cwd(), folder) || "."}/`, { code: "TOOL_ARGUMENT" });
    }
    const shape = new RegExp(`^${call.template0.split(/\{\{\s*[\w.]+\s*\}\}/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(?!\\.\\.?(?:[/\\\\]|$))[^/\\\\]*")}$`);
    if (!shape.test(path)) {
      throw new HaloError(`Tool "${call.tool.name}": "${path}" doesn't fit ${call.template0}; a {{value}} in a file path can't contain / or \\ or be . or ..`, { code: "TOOL_ARGUMENT" });
    }
  }
  const keep = Number(call.named.keep ?? call.config("keep") ?? 10);
  switch (call.method) {
    case "read":
    case "load":
    case "history":
      return (await readEntries(path)).slice(-keep).join("\n\n");
    case "append":
    case "add":
    case "save":
    case "write": {
      const entry = need(call, "content", call.named.content ?? call.positional[0]);
      return oneAtATime(path, async () => {
        const entries = [...(await readEntries(path)), entry].slice(-Math.max(keep, 1) * 5);
        mkdirSync(dirname(path), { recursive: true });
        await Bun.write(path, JSON.stringify(entries, null, 2));
        return { saved: true, entries: entries.length };
      });
    }
    case "clear":
      await Bun.write(path, "[]");
      return { cleared: true };
    default:
      return unknownMethod(call, ["read", "append", "clear"]);
  }
};

// ── Slack ──

export const slack: ToolProvider = async (call, services) => {
  const { send: fetch, auth: key } = client(call, services, "https://slack.com", () => ({ Authorization: `Bearer ${token(call, "SLACK_BOT_TOKEN")}` }));
  const auth = { ...key, "Content-Type": "application/json; charset=utf-8" };
  switch (call.method) {
    case "post":
    case "send":
    case "message":
    case "notify":
    case "execute": {
      const channel = need(call, "channel:", call.named.channel ?? call.config("channel"));
      const text = need(call, "text:", call.named.text ?? call.named.message ?? call.positional[0]);
      const buttons = Array.isArray(call.named.buttons) ? call.named.buttons.map(str) : [];
      const blocks = buttons.length
        ? [
            { type: "section", text: { type: "mrkdwn", text } },
            // Each button names the run, so halo serve (/slack/actions) can answer the run's next pause (only that one).
            {
              type: "actions",
              elements: buttons.map((b, i) => ({ type: "button", text: { type: "plain_text", text: b }, value: call.runId ? JSON.stringify({ runId: call.runId, after: call.pauses ?? 0, answer: b }) : b, action_id: `halo_${i}` })),
            },
          ]
        : undefined;
      const res = await fetch("https://slack.com/api/chat.postMessage", { method: "POST", headers: auth, body: JSON.stringify({ channel, text, blocks }), signal: call.signal });
      const body = await json(res, "Slack chat.postMessage");
      if (!body.ok) throw new HaloError(`Slack chat.postMessage failed: ${body.error}`, { code: "TOOL_FAILED" });
      return { ok: true, channel: body.channel, ts: body.ts };
    }
    default:
      return unknownMethod(call, ["post"]);
  }
};

// ── Email: see mail/provider.ts ──

export { email };

// ── Handoff (to the app that hosts the pipelines) ──

const HANDOFF_PLAIN = new Set(["send", "handoff", "hand", "post", "execute", "notify", "emit"]);

/**
 * Hands something to your own app to act on: a note to email, a record to store, a job to
 * queue. Halo POSTs a signed JSON body to the URL the tool declares, and the pipeline goes
 * on with whatever your app answers.
 *
 *   tool App : Handoff(Env.APP_URL, secret: Env.HALO_HANDOFF_SECRET)
 *   ... |> App.send(kind: "winner_note", to: winner.email, note: context.data.note)
 *
 * The body is `{ id, type: "handoff", kind, at, runId, data }`: `id` is the call's
 * idempotency key (the same when the step runs again), and `data` the call's arguments.
 * It is signed like a run callback (`Halo-Signature`, see signing.ts).
 */
export const handoff: ToolProvider = async (call, { fetch }) => {
  const url = call.config(0);
  if (typeof url !== "string" || !/^https?:\/\/[^/]/.test(url)) throw new HaloError(`Tool "${call.tool.name}" needs your app's URL, e.g. Handoff(Env.APP_URL, secret: Env.HALO_HANDOFF_SECRET)`, { code: "TOOL_CONFIG" });
  const secret = call.config("secret");
  if (typeof secret !== "string" || !secret) throw new HaloError(`Tool "${call.tool.name}" needs secret: (e.g. Env.HALO_HANDOFF_SECRET), which your app uses to check the handoff came from Halo`, { code: "TOOL_CONFIG" });
  const { kind: named, ...data } = call.named;
  const kind = named !== undefined ? str(named) : HANDOFF_PLAIN.has(call.method) ? undefined : call.method;
  if (!kind) need(call, `kind: (what this is, e.g. kind: "winner_note")`, undefined);
  const [input] = call.implicitInput ? [] : call.positional;
  const id = call.idempotencyKey ?? crypto.randomUUID();
  const body = JSON.stringify({ id, type: "handoff", kind, at: new Date().toISOString(), runId: call.runId, data, ...(input !== undefined ? { input } : {}) });
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Halo-Event": "handoff", "Halo-Delivery": id, "Idempotency-Key": id, [SIGNATURE_HEADER]: signBody(secret, body) },
    body,
    signal: call.signal,
    redirect: "manual",
  });
  const moved = redirectProblem(res, url);
  if (moved) throw new HaloError(`${call.tool.name} handoff (${kind}) failed: ${moved}`, { code: "TOOL_FAILED" });
  const out = await json(res, `${call.tool.name} handoff (${kind})`);
  return out === "" || (typeof out === "object" && out !== null && !Object.keys(out).length) ? { delivered: true, id, kind } : out;
};

// ── GitHub ──

export const github: ToolProvider = async (call, services) => {
  const method = call.method === "execute" ? String(call.named.method ?? "") : call.method;
  const repo = need(call, `repo: "owner/name"`, call.named.repo ?? call.config("repo"));
  const { send: fetch, auth } = client(call, services, "https://api.github.com", () => ({ Authorization: `Bearer ${token(call, "GITHUB_TOKEN")}` }));
  const api = async (path: string, verb: string, body?: unknown) => {
    const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      method: verb,
      headers: { ...auth, Accept: "application/vnd.github+json", "Content-Type": "application/json", "X-GitHub-Api-Version": "2022-11-28" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: call.signal,
    });
    return json(res, `GitHub ${verb} ${path}`);
  };
  const n = () => need(call, "number:", call.named.number ?? call.named.issue ?? call.named.pr);
  switch (method) {
    case "create_issue": {
      const r = await api("/issues", "POST", { title: need(call, "title:", call.named.title), body: call.named.body, labels: call.named.labels });
      return { number: r.number, url: r.html_url };
    }
    case "comment": {
      const r = await api(`/issues/${n()}/comments`, "POST", { body: need(call, "body:", call.named.body) });
      return { id: r.id, url: r.html_url };
    }
    case "add_labels":
      return { labels: (await api(`/issues/${n()}/labels`, "POST", { labels: call.named.labels })).map((l: { name: string }) => l.name) };
    case "create_pr": {
      const r = await api("/pulls", "POST", {
        title: need(call, "title:", call.named.title),
        head: need(call, "head: (or branch:)", call.named.head ?? call.named.branch),
        base: call.named.base ?? "main",
        body: call.named.body,
      });
      return { number: r.number, url: r.html_url };
    }
    case "get_issue":
      return api(`/issues/${n()}`, "GET");
    case "list_issues":
      return api(`/issues?state=${encodeURIComponent(str(call.named.state ?? "open"))}&per_page=${Number(call.named.limit ?? 30)}`, "GET");
    case "list_comments": {
      // Oldest first, as GitHub returns them; one page, at most 100.
      const limit = Math.min(100, Math.max(1, Math.trunc(Number(call.named.limit ?? 30)) || 30));
      return api(`/issues/${encodeURIComponent(n())}/comments?per_page=${limit}`, "GET");
    }
    default:
      return unknownMethod(call, ["create_issue", "comment", "add_labels", "create_pr", "get_issue", "list_issues", "list_comments"]);
  }
};

// ── Linear ──

export const linear: ToolProvider = async (call, services) => {
  // A personal API key goes bare in Authorization; an OAuth token as Bearer (the broker's way).
  const { send: fetch, auth } = client(call, services, "https://api.linear.app", () => ({ Authorization: token(call, "LINEAR_TOKEN") }));
  const gql = async (query: string, variables: Record<string, unknown>) => {
    const res = await fetch("https://api.linear.app/graphql", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: call.signal,
    });
    const body = await json(res, "Linear GraphQL");
    if (body.errors?.length) throw new HaloError(`Linear: ${body.errors.map((e: { message: string }) => e.message).join("; ")}`, { code: "TOOL_FAILED" });
    return body.data;
  };
  const method = call.method === "execute" ? String(call.named.method ?? "") : call.method;
  if (method !== "create_issue") unknownMethod(call, ["create_issue"]);
  const key = need(call, `team: "ENG"`, call.named.team ?? call.config("team"));
  const teams = await gql(`query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id } } }`, { key });
  const teamId = teams.teams.nodes[0]?.id;
  if (!teamId) throw new HaloError(`Linear: no team with key "${key}"`, { code: "TOOL_FAILED" });
  const data = await gql(
    `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier url } } }`,
    { input: { teamId, title: need(call, "title:", call.named.title), description: call.named.description ?? call.named.body } },
  );
  return { id: data.issueCreate.issue.identifier, url: data.issueCreate.issue.url };
};

// ── Figma ──

export const figma: ToolProvider = async (call, services) => {
  const method = call.method === "execute" ? String(call.named.method ?? "") : call.method;
  const file = need(call, "file: (the file key from its URL)", call.named.file ?? call.config("file"));
  // A personal access token goes in X-Figma-Token; an OAuth token as Bearer.
  const { send: fetch, auth } = client(call, services, "https://api.figma.com", () => ({ "X-Figma-Token": token(call, "FIGMA_TOKEN") }));
  const get = async (path: string) =>
    json(await fetch(`https://api.figma.com/v1/files/${encodeURIComponent(file)}${path}`, { headers: auth, signal: call.signal }), "Figma");
  switch (method) {
    case "get_file":
      return get(`?depth=${Number(call.named.depth ?? 2)}`);
    case "get_node": {
      const node = need(call, "node: (a node id like 1:2)", call.named.node ?? call.named.ids ?? call.positional[0]);
      return (await get(`/nodes?ids=${encodeURIComponent(node)}`)).nodes?.[node] ?? null;
    }
    default:
      return unknownMethod(call, ["get_file", "get_node"]);
  }
};

export const INTEGRATIONS: Record<string, ToolProvider> = {
  Bash: bash,
  Browser: browser,
  File: fileStore,
  Slack: slack,
  Email: email,
  Handoff: handoff,
  GitHub: github,
  Linear: linear,
  Figma: figma,
};
