/**
 * A tiny A2A 1.0 agent for the client's tests: the agent card, and JSON-RPC at /a2a (SendMessage,
 * GetTask, CancelTask), written from the specification's examples. Every part of what it answers
 * can be replaced by a test, so a test can make it fail, ask for input, or lie.
 */

import { AGENT_CARD_PATH, type AgentCard, type Message, type Task } from "../src/a2a/types";

export const TOKEN = "hr-agent-token-0123456789";

export interface Seen {
  method: string;
  path: string;
  headers: Headers;
  /** The parsed JSON body of a POST. */
  body?: any;
}

/** What the agent holds for a task: what it was sent, and how often it was asked about it. */
export interface FakeTask {
  id: string;
  contextId: string;
  messageId: string;
  polls: number;
  canceled: boolean;
  /** Every message this task was sent, the first one first. */
  inbox: Message[];
}

export type TaskBody = Pick<Task, "status"> & Partial<Pick<Task, "artifacts">>;
export type RpcAnswer = { result: unknown } | { error: { code: number; message: string; data?: unknown } } | Response;

export interface FakeOptions {
  /** The bearer token JSON-RPC requires (default TOKEN; "" requires none). */
  token?: string;
  /** Fields of the card to replace. */
  card?: Partial<AgentCard>;
  rpcPath?: string;
  /** Answer SendMessage yourself (return undefined to let the default do it). */
  send?: (params: any, fake: FakeAgent) => RpcAnswer | undefined;
  /** What GetTask says the task is now. Default: working, then completed with an artifact that echoes the last text it was sent. */
  script?: (task: FakeTask, fake: FakeAgent) => TaskBody;
  /** Answer any JSON-RPC method yourself. */
  rpc?: (method: string, params: any, fake: FakeAgent) => RpcAnswer | undefined | Promise<RpcAnswer | undefined>;
  /** Answer any HTTP request yourself, before anything else. */
  http?: (req: Seen, fake: FakeAgent) => Response | undefined | Promise<Response | undefined>;
  /** Whether a SendMessage with a messageId it has seen attaches to that task (default true: the specification says an agent MAY). */
  dedupe?: boolean;
}

export interface FakeAgent {
  /** http://127.0.0.1:port */
  url: string;
  token: string;
  card: AgentCard;
  seen: Seen[];
  tasks: FakeTask[];
  /** The JSON-RPC requests, in order. */
  rpcs(method?: string): Array<{ method: string; params: any; headers: Headers }>;
  /** Requests for the card, with whether each was conditional. */
  cardRequests(): Array<{ conditional: boolean; headers: Headers }>;
  stop(): void;
}

const servers: Array<() => void> = [];
export const stopAgents = () => servers.splice(0).forEach((stop) => stop());

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

export const rpcFailure = (code: number, message: string, data?: unknown): RpcAnswer => ({ error: { code, message, ...(data !== undefined ? { data } : {}) } });

/** The text of a message's text parts. */
export const textIn = (m: Message | undefined) => (m?.parts ?? []).flatMap((p) => (typeof p.text === "string" ? [p.text] : [])).join("\n");

export const defaultCard = (url: string, rpcPath = "/a2a"): AgentCard => ({
  name: "HR Benefits Agent",
  description: "Answers questions about benefits and leave.",
  supportedInterfaces: [{ url: `${url}${rpcPath}`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  provider: { organization: "Example HR", url: "https://hr.example" },
  version: "1.2.0",
  capabilities: { streaming: false, pushNotifications: false },
  securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
  securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  defaultInputModes: ["text/plain", "application/json"],
  defaultOutputModes: ["text/plain", "application/json"],
  skills: [
    { id: "benefits-faq", name: "Benefits FAQ", description: "Answers questions about health, dental and vision plans.", tags: ["hr", "benefits"] },
    { id: "leave-balance", name: "Leave balance", description: "Reports an employee's leave balance.", tags: ["hr", "leave"] },
  ],
});

export function fakeAgent(o: FakeOptions = {}): FakeAgent {
  const token = o.token ?? TOKEN;
  const rpcPath = o.rpcPath ?? "/a2a";
  const byMessage = new Map<string, FakeTask>();
  const fake: FakeAgent = {
    url: "",
    token,
    card: undefined as unknown as AgentCard,
    seen: [],
    tasks: [],
    rpcs: (method) => fake.seen.filter((s) => s.path === rpcPath && s.method === "POST" && (!method || s.body?.method === method)).map((s) => ({ method: s.body?.method, params: s.body?.params, headers: s.headers })),
    cardRequests: () => fake.seen.filter((s) => s.path === AGENT_CARD_PATH).map((s) => ({ conditional: s.headers.has("if-none-match"), headers: s.headers })),
    stop: () => {},
  };

  const script =
    o.script ??
    ((task: FakeTask): TaskBody => {
      if (task.canceled) return { status: { state: "TASK_STATE_CANCELED" } };
      if (task.polls < 2) return { status: { state: "TASK_STATE_WORKING" } };
      return { status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "answer", parts: [{ text: `echo: ${textIn(task.inbox.at(-1))}`, mediaType: "text/plain" }] }] };
    });
  const taskOf = (t: FakeTask, body: TaskBody): Task => ({ id: t.id, contextId: t.contextId, ...body });

  const send = (params: any): RpcAnswer => {
    const message = params?.message as Message | undefined;
    if (!message?.messageId || !Array.isArray(message.parts) || !message.parts.length) return rpcFailure(-32602, "Invalid message");
    if (message.taskId) {
      const task = fake.tasks.find((t) => t.id === message.taskId);
      if (!task) return rpcFailure(-32001, "Task not found", [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TASK_NOT_FOUND", domain: "a2a-protocol.org", metadata: { taskId: message.taskId } }]);
      task.inbox.push(message);
      return { result: { task: taskOf(task, { status: { state: "TASK_STATE_WORKING" } }) } };
    }
    const have = o.dedupe === false ? undefined : byMessage.get(message.messageId);
    if (have) {
      return { result: { task: taskOf(have, script(have, fake)) } };
    }
    const task: FakeTask = { id: `task-${fake.tasks.length + 1}`, contextId: message.contextId ?? `ctx-${fake.tasks.length + 1}`, messageId: message.messageId, polls: 0, canceled: false, inbox: [message] };
    fake.tasks.push(task);
    byMessage.set(message.messageId, task);
    return { result: { task: taskOf(task, { status: { state: "TASK_STATE_SUBMITTED" } }) } };
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const seen: Seen = { method: req.method, path: url.pathname, headers: req.headers };
      if (req.method === "POST") seen.body = await req.clone().json().catch(() => undefined);
      fake.seen.push(seen);
      const replaced = await o.http?.(seen, fake);
      if (replaced) return replaced;

      if (url.pathname === AGENT_CARD_PATH) {
        const etag = `"v${fake.card.version}-${fake.card.skills.length}"`;
        if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
        return json(fake.card, 200, { ETag: etag, "Cache-Control": "max-age=300" });
      }
      if (url.pathname !== rpcPath || req.method !== "POST") return json({ error: "not found" }, 404);
      if (token && req.headers.get("authorization") !== `Bearer ${token}`) return json({ jsonrpc: "2.0", id: seen.body?.id ?? null, error: { code: -32600, message: "no good token" } }, 401);

      const { id, method, params } = seen.body ?? {};
      const answer =
        (await o.rpc?.(method, params, fake)) ??
        (method === "SendMessage"
          ? (o.send?.(params, fake) ?? send(params))
          : method === "GetTask"
            ? (() => {
                const task = fake.tasks.find((t) => t.id === params?.id);
                if (!task) return rpcFailure(-32001, "Task not found");
                task.polls++;
                return { result: taskOf(task, script(task, fake)) };
              })()
            : method === "CancelTask"
              ? (() => {
                  const task = fake.tasks.find((t) => t.id === params?.id);
                  if (!task) return rpcFailure(-32001, "Task not found");
                  task.canceled = true;
                  return { result: taskOf(task, { status: { state: "TASK_STATE_CANCELED" } }) };
                })()
              : rpcFailure(-32601, "Method not found"));
      if (answer instanceof Response) return answer;
      return json({ jsonrpc: "2.0", id, ...answer });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}`;
  fake.card = { ...defaultCard(fake.url, rpcPath), ...o.card };
  fake.stop = () => server.stop(true);
  servers.push(fake.stop);
  return fake;
}
