// Limits on what an MCP server can make Halo hold: pages of a list, the size of a response, the length of a line.
import { afterAll, describe, expect, test } from "bun:test";
import { parse } from "../src/parser/index.js";
import { validate } from "../src/parser/validate.js";
import { closeMcpClients, McpClient, mcpProvider } from "../src/runtime/mcp.js";
import type { ToolDeclaration } from "../src/parser/types.js";
import type { ToolCall, ToolServices } from "../src/runtime/tools.js";

afterAll(closeMcpClients);

const services = { fetch } as unknown as ToolServices;
const decl = (): ToolDeclaration => ({ name: "Big", provider: "MCP", args: [], namedArgs: {}, argList: [] });
const call = (config: Record<string | number, unknown>, method: string): ToolCall => ({ tool: decl(), method, positional: [], implicitInput: true, named: {}, config: (k) => config[k], viaAgent: false, signal: new AbortController().signal });

type Reply = Response | Record<string, unknown>;

/** A fake Streamable HTTP MCP server: `reply` answers each request after initialize. */
function fakeHttp(reply: (msg: { id: number; method: string; params?: any }) => Reply) {
  const calls: Array<{ method: string; params?: any }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const msg = (await req.json()) as { id?: number; method: string; params?: any };
      calls.push({ method: msg.method, params: msg.params });
      if (msg.method === "initialize") return Response.json({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: "fake" } } });
      if (msg.id === undefined) return new Response(null, { status: 202 });
      const out = reply({ ...msg, id: msg.id! });
      return out instanceof Response ? out : Response.json({ jsonrpc: "2.0", id: msg.id, result: out });
    },
  });
  return { url: `http://localhost:${server.port}/mcp`, calls, count: (method: string) => calls.filter((c) => c.method === method).length, stop: () => server.stop(true) };
}

const tool = (i: number) => ({ name: `t${i}`, inputSchema: { type: "object", properties: {} } });

describe("a list that never ends", () => {
  // The server ends the list after `pages` pages, so a client with no limit finishes (and the test fails) instead of hanging.
  const endless = (pages: number, perPage = 1) => (msg: { method: string; params?: any }) => {
    const n = Number(msg.params?.cursor ?? 0);
    const key = msg.method.split("/")[0]!;
    const items = Array.from({ length: perPage }, (_, i) => (key === "tools" ? tool(n * perPage + i) : { uri: `memo://${n * perPage + i}`, name: "r" }));
    return { [key]: items, ...(n + 1 < pages ? { nextCursor: String(n + 1) } : {}) };
  };

  test("tools/list stops after 100 pages and says which server and which setting", async () => {
    const http = fakeHttp(endless(400));
    const client = new McpClient("Big", { kind: "http", url: http.url, headers: {} });
    try {
      const err: any = await client.listTools().then(() => undefined, (e) => e);
      expect(err?.code).toBe("MCP_LIMIT");
      expect(err.message).toContain("Big");
      expect(err.message).toContain("max_pages");
      expect(http.count("tools/list")).toBeLessThanOrEqual(100);
    } finally {
      await client.close();
      http.stop();
    }
  });

  test("resources/list is held to the same limits", async () => {
    const http = fakeHttp(endless(400));
    const client = new McpClient("Big", { kind: "http", url: http.url, headers: {} });
    try {
      const err: any = await client.listResources().then(() => undefined, (e) => e);
      expect(err?.code).toBe("MCP_LIMIT");
      expect(err.message).toContain("max_pages");
      expect(http.count("resources/list")).toBeLessThanOrEqual(100);
    } finally {
      await client.close();
      http.stop();
    }
  });

  test("a list of more than 10,000 items stops, naming max_items", async () => {
    const http = fakeHttp(endless(30, 1000));
    const client = new McpClient("Big", { kind: "http", url: http.url, headers: {} });
    try {
      const err: any = await client.listTools().then(() => undefined, (e) => e);
      expect(err?.code).toBe("MCP_LIMIT");
      expect(err.message).toContain("max_items");
      expect(http.count("tools/list")).toBeLessThanOrEqual(11);
    } finally {
      await client.close();
      http.stop();
    }
  });

  test("exactly 100 pages, and exactly 10,000 items, are fine", async () => {
    const pages = fakeHttp(endless(100));
    const items = fakeHttp(endless(10, 1000));
    try {
      expect(await new McpClient("Big", { kind: "http", url: pages.url, headers: {} }).listTools()).toHaveLength(100);
      expect(await new McpClient("Big", { kind: "http", url: items.url, headers: {} }).listTools()).toHaveLength(10_000);
    } finally {
      pages.stop();
      items.stop();
    }
  });

  test("max_pages: and max_items: on the declaration raise the limits", async () => {
    const http = fakeHttp(endless(250, 100));
    try {
      const tools = (await mcpProvider(call({ 0: http.url, max_pages: 300, max_items: 30_000 }, "list_tools"), services)) as unknown[];
      expect(tools).toHaveLength(25_000);
      // Lowering max_pages applies as well (a different setting is a different connection).
      const err: any = await mcpProvider(call({ 0: http.url, max_pages: 3, max_items: 30_000 }, "list_resources"), services).then(() => undefined, (e) => e);
      expect(err?.message).toContain("max_pages: 3");
    } finally {
      await closeMcpClients();
      http.stop();
    }
  });
});

test("the validator knows the limits and checks their values", () => {
  const diags = (decl: string) => validate(parse(`${decl}\npipeline P(x: String) -> Result:\n  x |> Big.list_tools()`)).map((d) => `${d.severity}: ${d.message}`);
  expect(diags(`tool Big : MCP(url: "https://x.example/mcp", max_pages: 500, max_items: 50000, max_response_bytes: 33554432)`)).toEqual([]);
  expect(diags(`tool Big : MCP("npx x", max_pages: "lots", max_items: 0, max_response_bytes: -1)`)).toEqual([
    'error: Tool "Big": max_pages: is a number of pages, e.g. max_pages: 200',
    'error: Tool "Big": max_items: must be more than 0',
    'error: Tool "Big": max_response_bytes: must be more than 0',
  ]);
  expect(diags(`tool Big : MCP("npx x", max_page: 5)`).join("\n")).toContain('no setting "max_page"; did you mean max_pages?');
});

describe("a response body that decodes to more than max_response_bytes", () => {
  const MiB = 1024 * 1024;
  const target = (url: string) => ({ kind: "http" as const, url, headers: {} });
  const answer = (id: number, bytes: number) => JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "A".repeat(bytes) }] } });
  /** The answer as a gzip body: 100 KB or so on the wire, `bytes` once decoded. */
  const gzipped = (id: number, bytes: number, type = "application/json", wrap = (s: string) => s) =>
    new Response(Bun.gzipSync(wrap(answer(id, bytes))), { headers: { "Content-Type": type, "Content-Encoding": "gzip" } });
  const callTool = (client: McpClient) => client.request("tools/call", { name: "t", arguments: {} });

  test("a gzip bomb is refused, naming the server and max_response_bytes", async () => {
    const http = fakeHttp((msg) => gzipped(msg.id, 20 * MiB));
    const client = new McpClient("Big", target(http.url), fetch, 60_000, 60_000, undefined, {}, { maxResponseBytes: MiB });
    try {
      const err: any = await callTool(client).then(() => undefined, (e) => e);
      expect(err?.code).toBe("MCP_LIMIT");
      expect(err.message).toContain("Big");
      expect(err.message).toContain("max_response_bytes");
    } finally {
      await client.close();
      http.stop();
    }
  });

  test("the default is 16 MiB: 15 MiB passes and 17 MiB doesn't", async () => {
    const http = fakeHttp((msg) => gzipped(msg.id, Number(msg.params?.arguments?.mib ?? 0) * MiB));
    const client = new McpClient("Big", target(http.url), fetch);
    try {
      const ok = await client.request("tools/call", { name: "t", arguments: { mib: 15 } });
      expect(ok.content[0].text).toHaveLength(15 * MiB);
      const err: any = await client.request("tools/call", { name: "t", arguments: { mib: 17 } }).then(() => undefined, (e) => e);
      expect(err?.code).toBe("MCP_LIMIT");
    } finally {
      await client.close();
      http.stop();
    }
  });

  test("an event stream is bounded the same way", async () => {
    const http = fakeHttp((msg) => gzipped(msg.id, 20 * MiB, "text/event-stream", (json) => `event: message\ndata: ${json}\n\n`));
    const client = new McpClient("Big", target(http.url), fetch, 60_000, 60_000, undefined, {}, { maxResponseBytes: MiB });
    try {
      const err: any = await callTool(client).then(() => undefined, (e) => e);
      expect(err?.code).toBe("MCP_LIMIT");
      expect(err.message).toContain("max_response_bytes");
    } finally {
      await client.close();
      http.stop();
    }
  });

  test("a body that never ends is cancelled as soon as it is over the limit, not read to the end", async () => {
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024).fill(65);
    const http = fakeHttp(
      () =>
        new Response(
          new ReadableStream({
            async pull(c) {
              await Bun.sleep(1);
              c.enqueue(chunk);
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
    );
    const client = new McpClient("Big", target(http.url), fetch, 3000, 3000, undefined, {}, { maxResponseBytes: MiB });
    try {
      const err: any = await callTool(client).then(() => undefined, (e) => e);
      expect(err?.code).toBe("MCP_LIMIT");
      // The client lets go of the connection; the server hears of it a moment later.
      for (let i = 0; i < 100 && !cancelled; i++) await Bun.sleep(20);
      expect(cancelled).toBe(true);
    } finally {
      await client.close();
      http.stop();
    }
  });

  test("an error page is read only as far as the message needs", async () => {
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024).fill(69);
    const http = fakeHttp(
      () =>
        new Response(
          new ReadableStream({
            async pull(c) {
              await Bun.sleep(1);
              c.enqueue(chunk);
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 500 },
        ),
    );
    const client = new McpClient("Big", target(http.url), fetch, 3000, 3000);
    try {
      const err: any = await callTool(client).then(() => undefined, (e) => e);
      expect(err.message).toContain("answered 500");
      expect(err.message.length).toBeLessThan(1000);
      // The client lets go of the connection; the server hears of it a moment later.
      for (let i = 0; i < 100 && !cancelled; i++) await Bun.sleep(20);
      expect(cancelled).toBe(true);
    } finally {
      await client.close();
      http.stop();
    }
  });

  test("max_response_bytes: on the declaration raises it", async () => {
    const http = fakeHttp((msg) => (msg.method === "tools/list" ? { tools: [tool(0)] } : gzipped(msg.id, 20 * MiB)));
    try {
      const big = (await mcpProvider(call({ 0: http.url, max_response_bytes: 30 * MiB }, "t0"), services)) as string;
      expect(big).toHaveLength(20 * MiB);
      const err: any = await mcpProvider(call({ 0: http.url }, "t0"), services).then(() => undefined, (e) => e);
      expect(err?.code).toBe("MCP_LIMIT");
    } finally {
      await closeMcpClients();
      http.stop();
    }
  });
});
