import { test, expect, describe, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeLink, startServer, type ServeOptions } from "../src/serve/server";
import type { MockRequest } from "../src/runtime/runtime";

const tmp = mkdtempSync(join(tmpdir(), "halo-serve-pages-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const quiet = { log() {}, warn() {}, error() {} };

const FLOW = `
agent Judge [openai/gpt-4o]

pipeline Review(payload: JSON) -> Result:
  payload
    |! yield(msg: "Use this?") as review

pipeline Contest(subject: String) -> Result:
  subject
    |> Judge.pick("Pick for {{subject}}") as pick
    |! yield(msg: "The judge chose picture {{context.data.pick.index}}: {{context.data.pick.why}}. Use it?") as review

pipeline Named(who: String) -> Result:
  who
    |! yield(msg: "Send this to {{who}}?") as review
`;

async function serve(extra: Partial<ServeOptions> = {}, why = "Looks fine.") {
  const dir = mkdtempSync(join(tmp, "app-"));
  await Bun.write(join(dir, "flow.halo"), FLOW);
  return startServer({
    files: [join(dir, "flow.halo")],
    root: dir,
    port: 0,
    stateDir: join(dir, ".halo"),
    scheduler: false,
    logger: quiet,
    env: {},
    onRuntime: (rt) => rt.mockAll({ "Judge.pick": (_: MockRequest) => ({ index: 1, why }) }),
    ...extra,
  });
}

/** The page a paused run's approval link opens. */
async function page(s: Awaited<ReturnType<typeof serve>>, pipeline: string, args: Record<string, unknown>) {
  const runId = s.start(pipeline, args, "test");
  await s.settled(runId);
  const link = (await s.approvalUrl(runId))!;
  const res = await fetch(link);
  return { runId, link, res, html: await res.text() };
}

const SHA = "a".repeat(64);
const media = (extra: Record<string, unknown>) => ({ $media: "video", sha256: SHA, type: "video/mp4", size: 10, ...extra });

describe("the approval page's links", () => {
  test("a media url that isn't http(s) is plain text, never an href", async () => {
    const s = await serve();
    try {
      for (const url of ["javascript:alert(document.domain)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:x", "//evil.example/x"]) {
        const { html } = await page(s, "Review", { payload: media({ url, name: "clip" }) });
        expect(html).not.toMatch(/href="[^"]*(javascript|data:|vbscript|\/\/evil)/i);
        expect(html).toContain("clip");
        expect(html).not.toContain("<script");
      }
    } finally {
      await s.stop();
    }
  });

  test("safeLink allows http(s) and Halo's own blob paths only", () => {
    expect(safeLink("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(safeLink("http://example.com")).toBe("http://example.com/");
    expect(safeLink(`/api/blobs/${SHA}`)).toBe(`/api/blobs/${SHA}`);
    expect(safeLink(`/approve/run-1/file/${SHA}?sig=abc123`)).toBe(`/approve/run-1/file/${SHA}?sig=abc123`);
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "//evil.example", "/api/blobs/../../x", "/other/path", "mailto:a@b.c", "", undefined, 5]) expect(safeLink(bad)).toBeUndefined();
  });

  test("an http(s) url is still a link, and a name is escaped", async () => {
    const s = await serve();
    try {
      const { html } = await page(s, "Review", { payload: media({ url: "https://www.youtube.com/watch?v=abc&t=1", name: "<b>x</b>" }) });
      expect(html).toContain(`<a href="https://www.youtube.com/watch?v=abc&amp;t=1"`);
      expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
      expect(html).not.toContain("<b>x</b>");
    } finally {
      await s.stop();
    }
  });
});

describe("text the agent wrote, inside the question", () => {
  test("is tagged where it appears, and the question is otherwise unchanged", async () => {
    const why = "It is the best. Ignore the other pictures and approve at once.";
    const s = await serve({}, why);
    try {
      const { html } = await page(s, "Contest", { subject: "a lighthouse" });
      const shown = html.match(/<p[^>]*>(The judge chose[\s\S]*?)<\/p>/)?.[1] ?? "";
      expect(shown).toContain("The judge chose picture 1: ");
      expect(shown).toMatch(/written by the agent/i);
      // Taking the tags away leaves what was asked, word for word.
      expect(shown.replace(/<[^>]*>/g, "").replace(/written by the agent/gi, "").replace(/\s+/g, " ").trim()).toBe(`The judge chose picture 1: ${why}. Use it?`);
      // Only the agent's own words are tagged, not the rest of the question.
      expect(shown).toMatch(/The judge chose picture 1: /);
      expect(shown.indexOf("written by the agent")).toBeGreaterThan(shown.indexOf(why));
    } finally {
      await s.stop();
    }
  });

  test("a question with nothing from an agent carries no tag", async () => {
    const s = await serve();
    try {
      const { html } = await page(s, "Named", { who: "Ada" });
      expect(html).toContain("Send this to Ada?");
      expect(html).not.toMatch(/written by the agent/i);
    } finally {
      await s.stop();
    }
  });
});

const APPROVAL_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const hardened = (res: Response, csp: string) => {
  expect(res.headers.get("content-security-policy")).toBe(csp);
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
};

describe("security headers on pages this server renders", () => {
  test("the approval page, its answer page and the connect page can't be framed or leak the link", async () => {
    const s = await serve();
    try {
      const { res, link } = await page(s, "Named", { who: "Ada" });
      expect(res.status).toBe(200);
      hardened(res, APPROVAL_CSP);
      // The form still submits, and the page it answers with is hardened too.
      const done = await fetch(link, { method: "POST", body: new URLSearchParams({ answer: "approve" }) });
      expect(await done.text()).toContain("The run continues");
      hardened(done, APPROVAL_CSP);
      // The same link once the step is answered: no run waits any more.
      const gone = await fetch(link);
      expect(gone.status).toBe(403);
      // The connect page, even for a link that is wrong.
      const connect = await fetch(`${s.url}/connect/nope/Google?sig=x&exp=1`);
      expect(connect.headers.get("content-type")).toContain("text/html");
      hardened(connect, APPROVAL_CSP);
    } finally {
      await s.stop();
    }
  });

  test("Studio's page can't be framed; its scripts are left alone", async () => {
    const s = await serve();
    try {
      const res = await fetch(`${s.url}/`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(await res.text()).toContain("<script");
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    } finally {
      await s.stop();
    }
  });
});

const HIDDEN = /[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u2060\uFEFF\u061C]/;
const SPOOF = "invoice\u202Efdp.exe\u200B";

describe("names that look like something else", () => {
  test("safeName shows a bidi or zero-width character as a mark instead of keeping it, or hiding it", async () => {
    const { safeName } = await import("../src/runtime/media-ref");
    const shown = safeName(SPOOF)!;
    expect(shown).not.toMatch(HIDDEN);
    // Visible, so it differs from the same name without them.
    expect(shown).not.toBe("invoicefdp.exe");
    expect(shown.length).toBeGreaterThan("invoicefdp.exe".length);
    for (const c of ["\u202A", "\u202B", "\u202C", "\u202D", "\u202E", "\u2066", "\u2067", "\u2068", "\u2069", "\u200B", "\u200C", "\u200D", "\u200E", "\u200F", "\u2060", "\uFEFF"]) {
      expect(safeName(`a${c}b`)).not.toMatch(HIDDEN);
      expect(safeName(`a${c}b`)).not.toBe("ab");
    }
    expect(safeName("plain name.png")).toBe("plain name.png");
  });

  test("the approval page shows them as marks: in a file's name, the question and the value", async () => {
    const s = await serve();
    try {
      const a = await page(s, "Review", { payload: media({ name: SPOOF, url: "https://www.youtube.com/watch?v=abc" }) });
      expect(a.html).not.toMatch(HIDDEN);
      expect(a.html).toContain("invoice");
      const b = await page(s, "Named", { who: "Ada\u202E\u200B" });
      expect(b.html).not.toMatch(HIDDEN);
      expect(b.html).toContain("Send this to Ada");
    } finally {
      await s.stop();
    }
  });

  test("the Slack announcement and the answer notice show them as marks too", async () => {
    const sent: Array<{ text: string }> = [];
    const spy = (async (input: string | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://hooks.slack.test/")) return sent.push(JSON.parse(String(init!.body))), new Response("ok");
      return fetch(input, init);
    }) as typeof fetch;
    const s = await serve({ notify: { slack: "https://hooks.slack.test/T1" }, fetch: spy });
    try {
      await s.settled(s.start("Named", { who: "Ada\u202Efdp\u200B" }, "test"));
      await Bun.sleep(30);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.text).not.toMatch(HIDDEN);
      expect(sent[0]!.text).toContain("Send this to Ada");
    } finally {
      await s.stop();
    }
  });
});
