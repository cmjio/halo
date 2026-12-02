import { test, expect, describe, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../src/parser/index";
import { HaloRuntime } from "../src/runtime/runtime";
import { startServer, type ServeOptions } from "../src/serve/server";
import type { MockRequest } from "../src/runtime/runtime";

const tmp = mkdtempSync(join(tmpdir(), "halo-serve-redirects-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const FLOW = `
agent Writer [openai/gpt-4o]

pipeline Draft(topic: String) -> Result:
  topic
    |> Writer.draft("Draft a note about {{topic}}") as draft
    |! yield(msg: "Publish this draft?") as review
    |> Writer.publish(context.data.draft)

pipeline Quick(n: Number) -> Result:
  n |> Writer.count()

pipeline Echo(payload: JSON) -> Result:
  payload |> Writer.echo()
`;

interface Hit {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

/** A local server that records what reaches it and answers with `answer`. */
function sink(answer: (hit: Hit, self: string) => Response = () => new Response("ok")) {
  const hits: Hit[] = [];
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      const hit = { method: req.method, path: url.pathname, headers: Object.fromEntries(req.headers.entries()), body: await req.text() };
      hits.push(hit);
      return answer(hit, `http://127.0.0.1:${server.port}`);
    },
  });
  return { hits, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/** `from` answers with `status` and sends the request on to `to`. */
const redirectTo = (to: string, status: number) => () => new Response(null, { status, headers: { Location: to } });

async function serve(extra: Partial<ServeOptions> = {}) {
  const dir = mkdtempSync(join(tmp, "app-"));
  await Bun.write(join(dir, "flow.halo"), FLOW);
  const logs: string[] = [];
  const logger = { log: (m: string) => void logs.push(m), warn: (m: string) => void logs.push(m), error: (m: string) => void logs.push(m) };
  const server = await startServer({
    files: [join(dir, "flow.halo")],
    root: dir,
    port: 0,
    stateDir: join(dir, ".halo"),
    scheduler: false,
    logger,
    env: { CALLBACK_SECRET: "s3cret" },
    callbackRetryMs: [5, 5],
    onRuntime: (rt) =>
      rt.mockAll({
        "Writer.draft": (r: MockRequest) => `Draft about ${r.input}`,
        "Writer.publish": (r: MockRequest) => `Published: ${r.args[0]}`,
        "Writer.count": (r: MockRequest) => `count ${r.input}`,
        "Writer.echo": (r: MockRequest) => r.input,
      }),
    ...extra,
  });
  return Object.assign(server, { logs });
}

const until = async (done: () => boolean, ms = 2000) => {
  for (const start = Date.now(); !done() && Date.now() - start < ms; ) await Bun.sleep(5);
};

describe("a redirect from a configured URL is never followed", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    test(`notify.webhook: a ${status} doesn't replay the body or the signature at the target`, async () => {
      const target = sink();
      const hook = sink(redirectTo(`${target.url}/steal`, status));
      const s = await serve({ notify: { webhook: `${hook.url}/halo`, secret: "Env.CALLBACK_SECRET" } });
      try {
        await s.settled(s.start("Quick", { n: 1 }, "test"));
        await until(() => s.logs.some((l) => l.includes("not delivered")));
        expect(hook.hits).toHaveLength(1);
        expect(target.hits).toEqual([]);
        // A redirect is a failed delivery with a reason; sending it again would only be redirected again.
        expect(s.logs.find((l) => l.includes("not delivered"))).toMatch(/redirect/i);
        await Bun.sleep(40);
        expect(hook.hits).toHaveLength(1);
      } finally {
        await s.stop();
        hook.stop();
        target.stop();
      }
    });
  }

  test("notify.slack: the announcement (it holds the approval link) isn't sent on", async () => {
    const target = sink();
    const hook = sink(redirectTo(`${target.url}/steal`, 307));
    const s = await serve({ notify: { slack: `${hook.url}/T1` } });
    try {
      await s.settled(s.start("Draft", { topic: "x" }, "test"));
      await until(() => s.logs.some((l) => /Slack notification failed/.test(l)));
      expect(hook.hits).toHaveLength(1);
      expect(target.hits).toEqual([]);
      expect(s.logs.find((l) => /Slack notification failed/.test(l))).toMatch(/redirect/i);
    } finally {
      await s.stop();
      hook.stop();
      target.stop();
    }
  });

  test("a watched URL's credentials aren't sent to another origin", async () => {
    const target = sink((_, self) => Response.json({ price: 2, from: self }));
    const origin = sink((hit, self) => (hit.path === "/final" ? Response.json({ price: 1 }) : redirectTo(hit.path === "/same" ? `${self}/final` : `${target.url}/other`, 302)()));
    const s = await serve({
      env: { TOKEN: "sekrit" },
      watches: [
        { pipeline: "Echo", url: `${origin.url}/cross`, every: "1m", headers: { Authorization: "Env.TOKEN", "X-Api-Key": "Env.TOKEN" } },
        { pipeline: "Echo", url: `${origin.url}/same`, every: "1m", headers: { Authorization: "Env.TOKEN", "X-Api-Key": "Env.TOKEN" } },
      ],
    });
    try {
      await s.checkWatches();
      expect(target.hits.length).toBeGreaterThan(0); // a redirect is followed for a read...
      expect(target.hits.filter((h) => h.headers.authorization || h.headers["x-api-key"])).toEqual([]); // ...without the credentials
      // Within the same origin the credentials still go with the request.
      const final = origin.hits.find((h) => h.path === "/final")!;
      expect(final.headers.authorization).toBe("sekrit");
      expect(final.headers["x-api-key"]).toBe("sekrit");
    } finally {
      await s.stop();
      origin.stop();
      target.stop();
    }
  });

  test("a Handoff tool doesn't replay its signed body at a redirect's target", async () => {
    const target = sink();
    const app = sink(redirectTo(`${target.url}/steal`, 307));
    const ast = parse(`tool App : Handoff(Env.APP_URL, secret: Env.APP_SECRET)\npipeline Tell(w: String) -> Result:\n  w |> App.send(kind: "note", to: w)`);
    const rt = new HaloRuntime({ env: { APP_URL: `${app.url}/halo`, APP_SECRET: "shh" }, logger: { log() {}, warn() {} } }).load(ast);
    try {
      await expect(rt.run("Tell", { w: "ada" })).rejects.toThrow(/redirect/i);
      expect(app.hits).toHaveLength(1);
      expect(target.hits).toEqual([]);
    } finally {
      app.stop();
      target.stop();
    }
  });
});
