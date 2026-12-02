/**
 * What each built-in provider's methods do, for agents that choose their own tool
 * calls (the model sees these descriptions and argument schemas) and for `halo plan`
 * (which lists what a run could change, by each method's effect).
 */

import { MCP_INFO } from "./mcp.js";
import { CHROME_INFO } from "./providers/chrome.js";
import { VAULT_INFO } from "./wallet.js";
import { KEY_INFO } from "./keys.js";
import { INDEX_INFO } from "./retrieval/index-provider.js";
import { RERANK_INFO } from "./retrieval/rerank.js";
import { LOCAL_PROVIDER_INFO } from "./providers/index.js";
import type { JsonSchema, ProviderInfo, ToolMethod } from "./tools.js";

const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "object", properties, required });
const text = (description: string): JsonSchema => ({ type: "string", description });
const num = (description: string): JsonSchema => ({ type: "number", description });
const list = (description: string, items: JsonSchema = { type: "string" }): JsonSchema => ({ type: "array", description, items });

const rest: ProviderInfo = {
  description: "HTTP GET requests under the tool's base URL",
  methods: [
    {
      name: "get",
      description: "GET a path under the base URL. Other arguments become query parameters.",
      params: { type: "object", properties: { path: text("Path under the base URL, e.g. /search/issues") }, additionalProperties: true },
      effect: "read",
    },
  ],
};

const post: ProviderInfo = {
  description: "HTTP POST to the tool's URL: a JSON body, or form or multipart (body:)",
  methods: [
    {
      name: "post",
      description: "POST the arguments (except path). To send a file you were shown, pass its label, e.g. \"[image: dent.jpg #3fa2c1]\", or its id, \"#3fa2c1\".",
      params: { type: "object", properties: { path: text("Path under the base URL") }, additionalProperties: true },
      effect: "external",
    },
  ],
};

const sql: ProviderInfo = {
  description: "A PostgreSQL database",
  methods: [
    {
      name: "query",
      description: "Run a SQL statement and return its rows. Use $1, $2 placeholders with params; the tool may only allow reads.",
      params: obj({ sql: text("The SQL statement"), params: list("Values for $1, $2, ...", {}) }, ["sql"]),
      effect: "write",
    },
  ],
};

const bash: ProviderInfo = {
  description: "A bash shell",
  methods: [
    {
      name: "run",
      description: "Run a bash command and return its stdout, stderr and exit code. A non-zero exit code is not an error.",
      params: obj({ command: text("The command to run"), timeout_ms: num("Kill it after this many milliseconds") }, ["command"]),
      effect: "external",
    },
  ],
};

const browser: ProviderInfo = {
  description: "Fetches web pages as readable text (no JavaScript)",
  methods: [{ name: "fetch", description: "Fetch a page and return its title and text.", params: obj({ url: text("The page's URL") }, ["url"]), effect: "read" }],
};

const file: ProviderInfo = {
  description: "A JSON file of notes or conversation history",
  methods: [
    { name: "read", description: "Read the recent entries.", params: obj({}), effect: "read" },
    { name: "append", description: "Add an entry.", params: obj({ content: text("The entry") }, ["content"]), effect: "write" },
    { name: "clear", description: "Remove all entries.", params: obj({}), effect: "write" },
  ],
};

const vectorStore: ProviderInfo = {
  description: "Searchable memory",
  methods: [
    {
      name: "search",
      description: "Find stored entries closest to a query.",
      params: obj({ query: text("What to look for"), limit: num("How many results (default 5)"), tags: list("Only entries with these tags") }, ["query"]),
      effect: "read",
    },
    { name: "log", description: "Store an entry.", params: obj({ content: text("What to store"), tags: list("Tags for filtering later") }, ["content"]), effect: "write" },
    { name: "count", description: "Count stored entries.", params: obj({}), effect: "read" },
    { name: "delete", description: "Delete entries by id or tags.", params: obj({ id: num("Entry id"), tags: list("Delete entries with these tags") }), effect: "write" },
  ],
};

const slack: ProviderInfo = {
  description: "Slack",
  methods: [
    {
      name: "post",
      description: "Post a message to a channel.",
      params: obj({ channel: text("Channel, e.g. #alerts"), text: text("The message"), buttons: list("Optional button labels") }, ["text"]),
      effect: "external",
    },
  ],
};

const email: ProviderInfo = {
  description: "Email: sends mail, and reads a mailbox when the tool is set up for one",
  methods: [
    {
      name: "send",
      description: "Send an email.",
      params: obj(
        {
          to: { type: ["string", "array"], description: "Recipient address(es)" },
          subject: text("Subject line"),
          body: text("Plain-text body"),
          html: text("HTML body, as well as or instead of the plain-text one"),
          cc: { type: ["string", "array"], description: "Copy to" },
          bcc: { type: ["string", "array"], description: "Blind copy to" },
          reply_to: text("Where replies go"),
          in_reply_to: text("The messageId of the message this answers, to keep the thread (sets In-Reply-To and References; not available with via: outlook)"),
          references: { type: ["string", "array"], description: "The thread so far: the answered message's references (its own References, or a list of ids). The answered message is added at the end" },
        },
        ["subject", "body"],
      ),
      effect: "external",
    },
    {
      name: "list",
      description: "List messages in the mailbox, newest first, without their bodies. Works with imap, gmail and outlook tools.",
      params: obj({
        unread: { type: "boolean", description: "Only unread messages" },
        from: text("Only from this sender"),
        subject: text("Only with this in the subject"),
        text: text("Only containing this"),
        since: text('Only since a date ("2026-11-01") or this far back ("24h", "7d")'),
        limit: num("Most to return (default 10, at most 50)"),
        folder: text("Folder (default the inbox)"),
        full: { type: "boolean", description: "Include each message's body" },
      }),
      effect: "read",
    },
    { name: "read", description: "Read one message: its text, HTML and attachments (an image or PDF attachment's file is sent to a model the message reaches).", params: obj({ id: text("The message's id, from list"), folder: text("Folder it is in (default the inbox)") }, ["id"]), effect: "read" },
    { name: "mark", description: "Mark a message read (or unread, with read: false).", params: obj({ id: text("The message's id, from list"), read: { type: "boolean", description: "false marks it unread" } }, ["id"]), effect: "external" },
  ],
};

const handoff: ProviderInfo = {
  description: "Hands something to the app that hosts this pipeline, to act on",
  methods: [
    {
      name: "send",
      description: "Hand an item to the app. The other arguments are the item's data.",
      params: { type: "object", properties: { kind: text("What this is, e.g. winner_note") }, required: ["kind"], additionalProperties: true },
      effect: "external",
    },
  ],
};

const github: ProviderInfo = {
  description: "A GitHub repository",
  methods: [
    { name: "get_issue", description: "Get an issue or pull request by number.", params: obj({ number: num("Issue number") }, ["number"]), effect: "read" },
    { name: "list_issues", description: "List issues.", params: obj({ state: { type: "string", enum: ["open", "closed", "all"] }, limit: num("Most to return (default 30)") }), effect: "read" },
    { name: "list_comments", description: "List an issue's or pull request's comments, oldest first.", params: obj({ number: num("Issue number"), limit: num("Most to return (default 30, at most 100)") }, ["number"]), effect: "read" },
    { name: "create_issue", description: "Open an issue.", params: obj({ title: text("Title"), body: text("Body (Markdown)"), labels: list("Labels") }, ["title"]), effect: "external" },
    { name: "comment", description: "Comment on an issue or pull request.", params: obj({ number: num("Issue number"), body: text("Comment (Markdown)") }, ["number", "body"]), effect: "external" },
    { name: "add_labels", description: "Add labels to an issue.", params: obj({ number: num("Issue number"), labels: list("Labels") }, ["number", "labels"]), effect: "external" },
    {
      name: "create_pr",
      description: "Open a pull request from an existing branch.",
      params: obj({ title: text("Title"), head: text("Branch with the changes"), base: text("Branch to merge into (default main)"), body: text("Description") }, ["title", "head"]),
      effect: "external",
    },
  ],
};

const linear: ProviderInfo = {
  description: "Linear issues",
  methods: [
    { name: "create_issue", description: "Create an issue.", params: obj({ team: text("Team key"), title: text("Title"), description: text("Description (Markdown)") }, ["title"]), effect: "external" },
  ],
};

const figma: ProviderInfo = {
  description: "Figma files",
  methods: [
    { name: "get_file", description: "Get a file's document tree.", params: obj({ file: text("File key"), depth: num("How deep to go") }), effect: "read" },
    { name: "get_node", description: "Get one node of a file.", params: obj({ file: text("File key"), node: text("Node id, e.g. 1:2") }, ["node"]), effect: "read" },
  ],
};

export const BUILTIN_PROVIDER_INFO: Record<string, ProviderInfo> = {
  REST: rest,
  GET: rest,
  POST: post,
  PostgreSQL: sql,
  SQL: sql,
  Bash: bash,
  Browser: browser,
  File: file,
  VectorStore: vectorStore,
  Index: INDEX_INFO,
  Rerank: RERANK_INFO,
  Slack: slack,
  Email: email,
  Handoff: handoff,
  GitHub: github,
  Linear: linear,
  Figma: figma,
  MCP: MCP_INFO,
  Chrome: CHROME_INFO,
  Vault: VAULT_INFO,
  Key: KEY_INFO,
  // A connection other tools name with auth:; nothing to call.
  OAuth: { description: "An OAuth connection: tools take it with auth:", methods: [] },
  ...LOCAL_PROVIDER_INFO,
};

/** A method's static description, when the provider lists its methods up front. */
export function staticMethod(info: ProviderInfo | undefined, method: string): ToolMethod | undefined {
  return Array.isArray(info?.methods) ? info.methods.find((m) => m.name === method) : undefined;
}
