/**
 * A2A (Agent2Agent) protocol, version 1.0: the data model, errors and helpers both halves share.
 * https://a2a-protocol.org/latest/specification/
 *
 * Halo speaks the JSON-RPC binding (section 9). Names follow the specification's ProtoJSON rules:
 * camelCase fields, enum values as their SCREAMING_SNAKE names, and a part's kind given by which
 * member is present (`text`, `raw`, `url` or `data`), with no `kind` field (that was 0.3).
 *
 * Pure: no Node or Bun APIs.
 */

/** The protocol version this implementation speaks (`Major.Minor`). */
export const A2A_VERSION = "1.0";
/** Where an agent card is published (section 8.2). */
export const AGENT_CARD_PATH = "/.well-known/agent-card.json";
/** Where Halo answers JSON-RPC. */
export const A2A_PATH = "/a2a";
export const ERROR_DOMAIN = "a2a-protocol.org";

// ── Data model (section 4) ──

export type TaskState =
  | "TASK_STATE_UNSPECIFIED"
  | "TASK_STATE_SUBMITTED"
  | "TASK_STATE_WORKING"
  | "TASK_STATE_COMPLETED"
  | "TASK_STATE_FAILED"
  | "TASK_STATE_CANCELED"
  | "TASK_STATE_INPUT_REQUIRED"
  | "TASK_STATE_REJECTED"
  | "TASK_STATE_AUTH_REQUIRED";

/** A task in one of these states is over: it takes no further messages. */
export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set(["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"]);
/** A task in one of these states waits for its client. */
export const INTERRUPTED_STATES: ReadonlySet<TaskState> = new Set(["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"]);

export type Role = "ROLE_UNSPECIFIED" | "ROLE_USER" | "ROLE_AGENT";

/** Exactly one of `text`, `raw` (base64 in JSON), `url` or `data` is set. */
export interface Part {
  text?: string;
  raw?: string;
  url?: string;
  data?: unknown;
  metadata?: Record<string, unknown>;
  filename?: string;
  mediaType?: string;
}

export interface Message {
  messageId: string;
  contextId?: string;
  taskId?: string;
  role: Role;
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
  referenceTaskIds?: string[];
}

export interface TaskStatus {
  state: TaskState;
  message?: Message;
  /** ISO 8601, UTC, with milliseconds (section 5.6.1). */
  timestamp?: string;
}

export interface Artifact {
  artifactId: string;
  name?: string;
  description?: string;
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
}

export interface Task {
  id: string;
  contextId?: string;
  status: TaskStatus;
  artifacts?: Artifact[];
  history?: Message[];
  metadata?: Record<string, unknown>;
}

export interface TaskStatusUpdateEvent {
  taskId: string;
  contextId: string;
  status: TaskStatus;
  metadata?: Record<string, unknown>;
}

export interface TaskArtifactUpdateEvent {
  taskId: string;
  contextId: string;
  artifact: Artifact;
  append?: boolean;
  lastChunk?: boolean;
  metadata?: Record<string, unknown>;
}

/** What a streaming call sends: exactly one member per event. */
export interface StreamResponse {
  task?: Task;
  message?: Message;
  statusUpdate?: TaskStatusUpdateEvent;
  artifactUpdate?: TaskArtifactUpdateEvent;
}

/** What `SendMessage` answers: a task, or a direct message. */
export interface SendMessageResponse {
  task?: Task;
  message?: Message;
}

export interface SendMessageConfiguration {
  acceptedOutputModes?: string[];
  taskPushNotificationConfig?: Record<string, unknown>;
  historyLength?: number;
  returnImmediately?: boolean;
}

export interface SendMessageRequest {
  tenant?: string;
  message: Message;
  configuration?: SendMessageConfiguration;
  metadata?: Record<string, unknown>;
}

// ── Agent card (section 4.4) ──

export interface AgentInterface {
  url: string;
  /** `JSONRPC`, `GRPC` or `HTTP+JSON`. Halo serves `JSONRPC`. */
  protocolBinding: string;
  tenant?: string;
  protocolVersion: string;
}

export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
  securityRequirements?: Array<Record<string, unknown>>;
}

export interface AgentCapabilities {
  streaming?: boolean;
  pushNotifications?: boolean;
  extensions?: Array<{ uri?: string; description?: string; required?: boolean; params?: Record<string, unknown> }>;
  extendedAgentCard?: boolean;
}

export interface AgentCard {
  name: string;
  description: string;
  supportedInterfaces: AgentInterface[];
  provider?: { url: string; organization: string };
  version: string;
  documentationUrl?: string;
  capabilities: AgentCapabilities;
  securitySchemes?: Record<string, Record<string, unknown>>;
  securityRequirements?: Array<{ schemes: Record<string, { list: string[] }> }>;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkill[];
  signatures?: Array<{ protected: string; signature: string; header?: Record<string, unknown> }>;
  iconUrl?: string;
}

// ── Configuration: halo.json `a2a` ──

/**
 * halo.json `a2a`. Off unless `enabled` is true: Halo publishes no agent card and answers nothing at `/a2a`.
 *
 *   "a2a": { "enabled": true, "description": "Finance's close and reconciliation pipelines", "publicSkills": false }
 *
 * Callers authenticate with the same tokens as the rest of the API (the operator's, a user's, or a
 * peer's from `peers`). What a caller may see and call is exactly what `discovery.expose` and its
 * role already say. Halo to Halo calls that are all Halo's should use `Halo(...)` instead: it keeps
 * types, effects and cost, which A2A treats as opaque.
 */
export interface A2AConfig {
  enabled?: boolean;
  /** The agent's name. Default: `discovery.instance.name`, else "halo". */
  name?: string;
  description?: string;
  provider?: { organization: string; url: string };
  documentationUrl?: string;
  /** Name the pipelines in the card anyone can fetch. Default false: that card has no skills, and the extended card (with a token) has them. */
  publicSkills?: boolean;
  /**
   * A request with no `A2A-Version` header is, by the specification, a 0.3 client, which Halo doesn't speak.
   * With `lenient` it is treated as 1.0 instead.
   */
  lenient?: boolean;
  /** Answer `SendStreamingMessage` and `SubscribeToTask`. Default true. */
  streaming?: boolean;
  /** The pipeline that gets a free-text message that names no skill (`metadata.skill`). Default: the caller's only skill, if it has just one. */
  entry?: string;
  /**
   * Let a calling agent that isn't a peer answer a task's `|! yield` or approval pause with a message. Default false:
   * the answer belongs to this instance's people, through their approval link or Studio.
   */
  answerGates?: boolean;
  /** How long (ms) a blocking `SendMessage` waits before it answers with the task as it is. Default 120000. */
  blockMs?: number;
}

// ── Errors (sections 3.3.2, 5.4 and 9.5) ──

/** The A2A-specific errors and the standard JSON-RPC ones, with their codes and HTTP statuses. */
export const A2A_ERRORS = {
  JSONParseError: { code: -32700, reason: "JSON_PARSE", http: 400 },
  InvalidRequestError: { code: -32600, reason: "INVALID_REQUEST", http: 400 },
  MethodNotFoundError: { code: -32601, reason: "METHOD_NOT_FOUND", http: 404 },
  InvalidParamsError: { code: -32602, reason: "INVALID_PARAMS", http: 400 },
  InternalError: { code: -32603, reason: "INTERNAL", http: 500 },
  TaskNotFoundError: { code: -32001, reason: "TASK_NOT_FOUND", http: 404 },
  TaskNotCancelableError: { code: -32002, reason: "TASK_NOT_CANCELABLE", http: 400 },
  PushNotificationNotSupportedError: { code: -32003, reason: "PUSH_NOTIFICATION_NOT_SUPPORTED", http: 400 },
  UnsupportedOperationError: { code: -32004, reason: "UNSUPPORTED_OPERATION", http: 400 },
  ContentTypeNotSupportedError: { code: -32005, reason: "CONTENT_TYPE_NOT_SUPPORTED", http: 400 },
  InvalidAgentResponseError: { code: -32006, reason: "INVALID_AGENT_RESPONSE", http: 500 },
  ExtendedAgentCardNotConfiguredError: { code: -32007, reason: "EXTENDED_AGENT_CARD_NOT_CONFIGURED", http: 400 },
  ExtensionSupportRequiredError: { code: -32008, reason: "EXTENSION_SUPPORT_REQUIRED", http: 400 },
  VersionNotSupportedError: { code: -32009, reason: "VERSION_NOT_SUPPORTED", http: 400 },
} as const;

export type A2AErrorName = keyof typeof A2A_ERRORS;

export class A2AError extends Error {
  constructor(readonly kind: A2AErrorName, message: string, readonly metadata: Record<string, string> = {}) {
    super(message);
    this.name = kind;
  }
  get code(): number {
    return A2A_ERRORS[this.kind].code;
  }
  /** The JSON-RPC error object, with a `google.rpc.ErrorInfo` in `data` (section 9.5). */
  toRpc(): { code: number; message: string; data: unknown[] } {
    const e = A2A_ERRORS[this.kind];
    return {
      code: e.code,
      message: this.message,
      data: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: e.reason, domain: ERROR_DOMAIN, metadata: { ...this.metadata, timestamp: new Date().toISOString() } }],
    };
  }
}

/** The error a JSON-RPC response carries, from a name and a reason (for a client reading one back). */
export function errorNameOf(code: number): A2AErrorName | undefined {
  return (Object.keys(A2A_ERRORS) as A2AErrorName[]).find((k) => A2A_ERRORS[k].code === code);
}

// ── JSON-RPC 2.0 ──

export type RpcId = string | number | null;

export const rpcResult = (id: RpcId, result: unknown) => ({ jsonrpc: "2.0" as const, id, result });
export const rpcError = (id: RpcId, e: A2AError) => ({ jsonrpc: "2.0" as const, id, error: e.toRpc() });

// ── Helpers ──

/** Now as the specification wants a timestamp: ISO 8601, UTC, milliseconds. */
export const timestamp = (at: Date | number = new Date()): string => new Date(at).toISOString();

export const textPart = (text: string): Part => ({ text, mediaType: "text/plain" });
export const dataPart = (data: unknown): Part => ({ data, mediaType: "application/json" });

/** A message from the agent (a status note, a clarification). */
export function agentMessage(text: string, o: { taskId?: string; contextId?: string } = {}): Message {
  return { messageId: crypto.randomUUID(), role: "ROLE_AGENT", parts: [textPart(text)], ...(o.taskId ? { taskId: o.taskId } : {}), ...(o.contextId ? { contextId: o.contextId } : {}) };
}

/** The text of a message's text parts, joined. */
export function textOf(parts: Part[] | undefined): string {
  return (parts ?? []).flatMap((p) => (typeof p.text === "string" ? [p.text] : [])).join("\n");
}

/** Whether a part has exactly one of text, raw, url and data (section 4.1.6). */
export function partKind(p: Part): "text" | "raw" | "url" | "data" | undefined {
  const set = (["text", "raw", "url", "data"] as const).filter((k) => p[k] !== undefined && p[k] !== null);
  return set.length === 1 ? set[0] : undefined;
}

/**
 * A request's message, checked: an id, a role, and at least one part that has exactly one kind.
 * Throws InvalidParamsError naming what is wrong.
 */
export function checkMessage(raw: unknown): Message {
  const bad = (why: string): never => {
    throw new A2AError("InvalidParamsError", `Invalid message: ${why}`);
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("it isn't an object");
  const m = raw as Record<string, unknown>;
  if (typeof m.messageId !== "string" || !m.messageId) bad("messageId is required (any unique string)");
  if (m.role !== "ROLE_USER" && m.role !== "ROLE_AGENT") bad('role is "ROLE_USER" or "ROLE_AGENT"');
  if (!Array.isArray(m.parts) || !m.parts.length) bad("parts needs at least one part");
  for (const [i, p] of (m.parts as unknown[]).entries()) {
    if (!p || typeof p !== "object" || Array.isArray(p)) bad(`parts[${i}] isn't an object`);
    const kind = partKind(p as Part);
    if (!kind) bad(`parts[${i}] needs exactly one of text, raw, url or data${"kind" in (p as object) ? " (this looks like A2A 0.3: the \"kind\" field is gone in 1.0)" : ""}`);
  }
  for (const k of ["contextId", "taskId"] as const) if (m[k] !== undefined && typeof m[k] !== "string") bad(`${k} is a string`);
  return m as unknown as Message;
}

/** The task state for a state's wire name; undefined for anything else. */
export const isTaskState = (s: unknown): s is TaskState => typeof s === "string" && /^TASK_STATE_[A-Z_]+$/.test(s);

/**
 * A hash of what a caller's token and trust rest on: where the agent is reached (every interface's binding, version,
 * address and tenant) and how it authenticates (its security schemes). A changed digest makes Halo refuse calls until
 * the card is pinned again, so it holds only what matters to that: not the skills (which Halo checks by name when a tool
 * names one, and never feeds to a model), the capabilities (Halo polls) or the description.
 */
export async function cardDigest(card: Pick<AgentCard, "supportedInterfaces" | "securitySchemes">): Promise<string> {
  const pick = {
    interfaces: [...card.supportedInterfaces].map((i) => [i.protocolBinding, i.protocolVersion, i.url, i.tenant ?? ""]).sort(),
    security: card.securitySchemes ?? {},
  };
  const bytes = new TextEncoder().encode(canonicalJson(pick));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return `sha256:${[...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** JSON with every object's keys in order (RFC 8785's ordering rule, enough for hashing what Halo writes itself). */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}

// ── halo.lock `a2a`: what a project pinned of the agents it calls ──

/**
 * The agent card a project approved a `tool X : A2A(...)` against (`halo a2a lock`). A call whose
 * card no longer hashes to `digest` is refused before anything is sent.
 */
export interface A2aPin {
  /** The address the card was fetched from. */
  url: string;
  /** The JSON-RPC interface the card named, which must share the card's origin. */
  interfaceUrl: string;
  name: string;
  version?: string;
  /** `cardDigest` of the card. */
  digest: string;
  skills: Array<{ id: string; name: string }>;
  protocolVersion: string;
  /** Names of the card's security schemes, so a diff can say which changed. */
  schemes?: string[];
  capabilities?: { streaming: boolean; pushNotifications: boolean };
  lockedAt: string;
}

/** `halo.lock` → `a2a`: a pin per agent, by `a2aKey`. */
export type A2aPins = Record<string, A2aPin>;

/** The key an agent is pinned under: its address, lower-cased, without a trailing slash. */
export const a2aKey = (url: string): string => url.trim().replace(/\/+$/, "").toLowerCase();
