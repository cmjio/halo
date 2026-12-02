import { test, expect, describe, afterAll } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CronError, checkTimeZone, cronMatches, nextRun, parseCron, slotsBetween } from "../src/serve/cron";
import { listenAddress, platformPublicUrl, startServer, ServeError, type HaloServer, type ServeOptions } from "../src/serve/server";
import type { MockRequest } from "../src/runtime/runtime";

const tmp = mkdtempSync(join(tmpdir(), "halo-serve-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const quiet = { log() {}, warn() {}, error() {} };

describe("cron", () => {
  const at = (s: string) => new Date(s);

  test("matches minutes, hours, ranges, lists, steps, and names", () => {
    const weekdays9 = parseCron("0 9 * * mon-fri");
    expect(cronMatches(weekdays9, at("2026-11-02T09:00:00"))).toBe(true); // Monday
    expect(cronMatches(weekdays9, at("2026-11-02T09:01:00"))).toBe(false);
    expect(cronMatches(weekdays9, at("2026-11-01T09:00:00"))).toBe(false); // Sunday
    const quarter = parseCron("*/15 * * * *");
    expect([0, 15, 30, 45, 7].map((m) => cronMatches(quarter, at(`2026-11-02T10:${String(m).padStart(2, "0")}:00`)))).toEqual([true, true, true, true, false]);
    expect(cronMatches(parseCron("30 8 1,15 jan *"), at("2026-01-15T08:30:00"))).toBe(true);
    expect(cronMatches(parseCron("0 0 * * 7"), at("2026-11-01T00:00:00"))).toBe(true); // 7 is Sunday
  });

  test("day-of-month and day-of-week are OR'd when both are restricted", () => {
    const cron = parseCron("0 12 13 * fri");
    expect(cronMatches(cron, at("2026-11-13T12:00:00"))).toBe(true); // the 13th (a Friday)
    expect(cronMatches(cron, at("2026-11-06T12:00:00"))).toBe(true); // a Friday
    expect(cronMatches(cron, at("2026-11-12T12:00:00"))).toBe(false);
  });

  test("nextRun finds the next firing minute", () => {
    expect(nextRun(parseCron("0 9 * * 1-5"), at("2026-11-06T10:00:00"))).toEqual(at("2026-11-09T09:00:00")); // Fri → Mon
  });

  describe("time zones and clock changes", () => {
    const LA = "America/Los_Angeles";
    const slots = (cron: string, from: string, to: string, tz = LA) =>
      slotsBetween(parseCron(cron), Date.parse(from), Date.parse(to), tz).map((t) => new Date(t).toISOString());

    test("a cron is read in its zone", () => {
      expect(nextRun(parseCron("0 9 * * *"), new Date("2026-11-11T00:00:00Z"), "Europe/London")).toEqual(new Date("2026-11-11T09:00:00Z"));
      expect(nextRun(parseCron("0 9 * * *"), new Date("2026-11-11T00:00:00Z"), "Asia/Kolkata")).toEqual(new Date("2026-11-11T03:30:00Z"));
      expect(nextRun(parseCron("0 9 * * 1-5"), new Date("2026-11-13T18:00:00Z"), LA)).toEqual(new Date("2026-11-16T17:00:00Z")); // Fri 10:00 → Mon 9:00 PST
    });

    test("a fixed time skipped by spring forward runs once, at the jump", () => {
      // 8 March 2026: 2:00 PST jumps to 3:00 PDT, so 2:30 never happens.
      expect(slots("30 2 * * *", "2026-03-07T00:00:00Z", "2026-03-10T00:00:00Z")).toEqual([
        "2026-03-07T10:30:00.000Z", // 2:30 PST
        "2026-03-08T10:00:00.000Z", // 3:00 PDT, the first minute after the jump
        "2026-03-09T09:30:00.000Z", // 2:30 PDT
      ]);
      expect(slots("0 3 * * *", "2026-03-08T00:00:00Z", "2026-03-09T00:00:00Z")).toEqual(["2026-03-08T10:00:00.000Z"]); // not twice
    });

    test("a fixed time repeated by fall back runs once, the first time", () => {
      // 1 November 2026: 2:00 PDT falls back to 1:00 PST, so 1:30 happens twice.
      expect(slots("30 1 * * *", "2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z")).toEqual(["2026-11-01T08:30:00.000Z"]);
    });

    test("wildcard jobs follow real time through a clock change", () => {
      expect(slots("*/30 * * * *", "2026-11-01T08:00:00Z", "2026-11-01T10:00:00Z")).toEqual([
        "2026-11-01T08:30:00.000Z", // 1:30 PDT
        "2026-11-01T09:00:00.000Z", // 1:00 PST
        "2026-11-01T09:30:00.000Z", // 1:30 PST
        "2026-11-01T10:00:00.000Z", // 2:00 PST
      ]);
      expect(slots("30 * * * *", "2026-03-08T09:00:00Z", "2026-03-08T11:00:00Z")).toEqual(["2026-03-08T09:30:00.000Z", "2026-03-08T10:30:00.000Z"]); // no 2:30
    });

    test("an unknown zone is an error", () => {
      expect(() => checkTimeZone("Mars/Olympus")).toThrow(CronError);
      expect(() => checkTimeZone("UTC")).not.toThrow();
    });
  });

  test("bad expressions explain what's wrong", () => {
    expect(() => parseCron("0 9 * *")).toThrow("needs 5 fields");
    expect(() => parseCron("61 * * * *")).toThrow("minute 61 is out of range 0-59");
    expect(() => parseCron("* * * * funday")).toThrow(CronError);
    expect(() => parseCron("*/0 * * * *")).toThrow("invalid step");
  });
});

const FLOW = `
agent Writer [openai/gpt-4o]
tool Store : VectorStore(namespace: "drafts")

pipeline Draft(topic: String) -> Result:
  topic
    |> Writer.draft("Draft a note about {{topic}}") as draft
    |! yield(msg: "Publish this draft?") as review
    |? (context.data.review.approved == true)
    |> Writer.publish(context.data.draft)

pipeline Echo(payload: JSON) -> Result:
  payload |> Writer.echo()

pipeline Quick(n: Number) -> Result:
  n |> Writer.count()
`;

async function serve(extra: Partial<ServeOptions> = {}): Promise<HaloServer & { calls: string[] }> {
  const dir = mkdtempSync(join(tmp, "app-"));
  await Bun.write(join(dir, "flow.halo"), FLOW);
  const calls: string[] = [];
  const server = await startServer({
    files: [join(dir, "flow.halo")],
    port: 0,
    stateDir: join(dir, ".halo"),
    scheduler: false,
    logger: quiet,
    env: {},
    onRuntime: (rt) =>
      rt.mockAll({
        "Writer.draft": (r: MockRequest) => (calls.push(`draft:${r.input}`), `Draft about ${r.input}`),
        "Writer.publish": (r: MockRequest) => (calls.push("publish"), `Published: ${r.args[0]}`),
        "Writer.echo": (r: MockRequest) => (calls.push(`echo:${JSON.stringify(r.input)}`), r.input),
        "Writer.count": (r: MockRequest) => (calls.push(`count:${r.input}`), `count ${r.input}`),
      }),
    ...extra,
  });
  return Object.assign(server, { calls });
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("halo serve", () => {
  test("lists pipelines and starts runs over the API", async () => {
    const s = await serve();
    try {
      const list = (await (await fetch(`${s.url}/api/pipelines`)).json()) as Array<{ name: string; params: unknown }>;
      expect(list.map((p) => p.name)).toEqual(["Draft", "Echo", "Quick"]);
      expect(list[2]!.params).toEqual([{ name: "n", type: "Number" }]);

      const res = await post(`${s.url}/api/pipelines/Quick/runs`, { args: { n: 3 }, wait: true });
      expect(await res.json()).toMatchObject({ status: "completed", output: "count 3" });

      const started = await post(`${s.url}/api/pipelines/Quick/runs`, { args: { n: 4 } });
      expect(started.status).toBe(202);
      const { runId } = (await started.json()) as { runId: string };
      expect((await s.settled(runId))?.output).toBe("count 4");

      expect((await post(`${s.url}/api/pipelines/Quick/runs`, {})).status).toBe(400);
      expect(await (await post(`${s.url}/api/pipelines/Quick/runs`, {})).json()).toEqual({ error: "Quick needs n" });
      expect(await (await post(`${s.url}/api/pipelines/Nope/runs`, {})).json()).toMatchObject({ error: expect.stringContaining(`Unknown pipeline "Nope"`) });
    } finally {
      await s.stop();
    }
  });

  test("a paused run gets a signed approval link; approving it resumes the run once", async () => {
    const s = await serve();
    try {
      const runId = s.start("Draft", { topic: "tides" }, "test");
      expect((await s.settled(runId))?.status).toBe("paused");

      const detail = (await (await fetch(`${s.url}/api/runs/${runId}`)).json()) as { paused: { waitingFor: string; message: string; approveUrl: string } };
      expect(detail.paused).toMatchObject({ waitingFor: "yield", message: "Publish this draft?" });
      expect(detail.paused.approveUrl).toBe((await s.approvalUrl(runId))!);

      const page = await (await fetch(detail.paused.approveUrl)).text();
      expect(page).toContain("Draft is waiting for you");
      expect(page).toContain("Publish this draft?");
      expect(page).toContain("Draft about tides");

      expect((await fetch(`${s.url}/approve/${runId}?sig=forged`)).status).toBe(403);

      const form = new FormData();
      form.set("answer", "approve");
      const done = await (await fetch(detail.paused.approveUrl, { method: "POST", body: form })).text();
      expect(done).toContain("The run continues with “approve”");
      expect((await s.settled(runId))?.output).toBe("Published: Draft about tides");
      expect(s.calls).toEqual(["draft:tides", "publish"]);

      // The link can't be used twice
      const again = await fetch(detail.paused.approveUrl, { method: "POST", body: form });
      expect(again.status).toBe(403);
      expect(await again.text()).toContain("already answered");
    } finally {
      await s.stop();
    }
  });

  test("the signal API resumes with an answer; rejecting halts at the gate", async () => {
    const s = await serve();
    try {
      const runId = s.start("Draft", { topic: "x" }, "test");
      await s.settled(runId);
      const res = await post(`${s.url}/api/runs/${runId}/signal`, { answer: "reject", wait: true });
      expect(await res.json()).toMatchObject({ status: "halted" });
      expect(s.calls).toEqual(["draft:x"]);
      expect((await post(`${s.url}/api/runs/${runId}/signal`, {})).status).toBe(409);

      const runs = (await (await fetch(`${s.url}/api/runs`)).json()) as Array<{ run_id: string; pipeline: string; status: string }>;
      expect(runs.find((r) => r.run_id === runId)).toMatchObject({ pipeline: "Draft", status: "halted" });
    } finally {
      await s.stop();
    }
  });

  test("a paused run survives a restart", async () => {
    const dir = mkdtempSync(join(tmp, "restart-"));
    const first = await serve({ stateDir: join(dir, ".halo") });
    const runId = first.start("Draft", { topic: "persist" }, "test");
    await first.settled(runId);
    const link = (await first.approvalUrl(runId))!.replace(first.url, "");
    await first.stop();

    const second = await serve({ stateDir: join(dir, ".halo") });
    try {
      const form = new FormData();
      form.set("answer", "approve");
      // The same signed link works on the new server (the signing secret is kept in .halo)
      expect(await (await fetch(second.url + link, { method: "POST", body: form })).text()).toContain("The run continues");
      expect((await second.settled(runId))?.output).toBe("Published: Draft about persist");
    } finally {
      await second.stop();
    }
  });

  test("webhooks start pipelines, checking a shared secret or a GitHub signature", async () => {
    const s = await serve({
      webhooks: [
        { path: "echo", pipeline: "Echo", secret: "Env.HOOK_SECRET" },
        { path: "/count/", pipeline: "Quick" },
      ],
      env: { HOOK_SECRET: "s3cret" },
    });
    try {
      const event = { action: "opened", issue: { number: 7 } };
      expect((await post(`${s.url}/hooks/echo`, event)).status).toBe(401);
      expect((await post(`${s.url}/hooks/echo`, event, { "x-halo-secret": "wrong" })).status).toBe(401);

      const ok = await post(`${s.url}/hooks/echo`, event, { "x-halo-secret": "s3cret" });
      expect(ok.status).toBe(202);
      // A single-parameter pipeline gets the whole body
      expect((await s.settled(((await ok.json()) as { runId: string }).runId))?.output).toEqual(event);

      const raw = JSON.stringify(event);
      const sig = `sha256=${createHmac("sha256", "s3cret").update(raw).digest("hex")}`;
      const gh = await fetch(`${s.url}/hooks/echo`, { method: "POST", headers: { "x-hub-signature-256": sig }, body: raw });
      expect(gh.status).toBe(202);
      const forged = await fetch(`${s.url}/hooks/echo`, { method: "POST", headers: { "x-hub-signature-256": "sha256=00" }, body: raw });
      expect(forged.status).toBe(401);

      // Matching fields map to parameters by name
      const counted = await post(`${s.url}/hooks/count`, { n: 9, extra: true });
      expect((await s.settled(((await counted.json()) as { runId: string }).runId))?.output).toBe("count 9");
      expect((await post(`${s.url}/hooks/missing`, {})).status).toBe(404);
    } finally {
      await s.stop();
    }
  });

  test("schedules start their pipeline once in a matching minute", async () => {
    const s = await serve({ schedules: [{ pipeline: "Quick", cron: "30 9 * * *", args: { n: 1 } }] });
    try {
      expect(s.tick(new Date("2026-11-02T09:29:00"))).toEqual([]);
      const [runId] = s.tick(new Date("2026-11-02T09:30:05"));
      expect(s.tick(new Date("2026-11-02T09:30:40"))).toEqual([]);
      expect((await s.settled(runId!))?.output).toBe("count 1");
      expect(s.tick(new Date("2026-11-03T09:30:00"))).toHaveLength(1);
      const list = (await (await fetch(`${s.url}/api/pipelines`)).json()) as Array<{ name: string; schedules: Array<{ cron: string }> }>;
      expect(list.find((p) => p.name === "Quick")!.schedules[0]!.cron).toBe("30 9 * * *");
    } finally {
      await s.stop();
    }
  });

  describe("schedules across restarts", () => {
    const at = (s: string) => new Date(s);
    const sharedState = () => join(mkdtempSync(join(tmp, "state-")), ".halo");
    const quick = (extra: Record<string, unknown> = {}) => ({ pipeline: "Quick", cron: "*/15 * * * *", args: { n: 1 }, tz: "UTC", ...extra });
    const info = (s: HaloServer) => s.schedules()[0]!;

    test("a restart in the same minute doesn't run the slot again", async () => {
      const stateDir = sharedState();
      const a = await serve({ stateDir, schedules: [quick()] });
      try {
        expect(a.tick(at("2026-11-02T09:05:00Z"))).toEqual([]);
        expect(a.tick(at("2026-11-02T09:15:02Z"))).toHaveLength(1);
      } finally {
        await a.stop();
      }
      const b = await serve({ stateDir, schedules: [quick()] });
      try {
        expect(b.tick(at("2026-11-02T09:15:40Z"))).toEqual([]);
        expect(b.tick(at("2026-11-02T09:30:00Z"))).toHaveLength(1);
      } finally {
        await b.stop();
      }
    });

    test("after an outage, the latest missed slot runs once if it's within catchup", async () => {
      const stateDir = sharedState();
      const a = await serve({ stateDir, schedules: [quick()] });
      try {
        expect(a.tick(at("2026-11-02T09:00:00Z"))).toHaveLength(1);
        await a.settled(info(a).lastRunId!);
      } finally {
        await a.stop();
      }
      // Down from 9:00 to 9:50: 9:15, 9:30 and 9:45 were due.
      const b = await serve({ stateDir, schedules: [quick()] });
      try {
        const started = b.tick(at("2026-11-02T09:50:00Z"));
        expect(started).toHaveLength(1);
        expect(info(b)).toMatchObject({ lastSlot: "2026-11-02T09:45:00.000Z", missed: 2 });
        expect(b.tick(at("2026-11-02T09:51:00Z"))).toEqual([]);
        await b.settled(started[0]!);
        expect(b.calls).toEqual(["count:1"]);
        expect(info(b).lastStatus).toBe("completed");
      } finally {
        await b.stop();
      }
      // With catchup "none", a slot that's already gone is only counted.
      const c = await serve({ stateDir, schedules: [quick({ catchup: "none" })] });
      try {
        expect(c.tick(at("2026-11-02T10:20:00Z"))).toEqual([]);
        expect(info(c)).toMatchObject({ lastSlot: "2026-11-02T10:15:00.000Z", missed: 4 });
        expect(c.tick(at("2026-11-02T10:30:01Z"))).toHaveLength(1);
      } finally {
        await c.stop();
      }
    });

    test("a new schedule doesn't catch up on slots before it existed", async () => {
      const s = await serve({ schedules: [quick({ catchup: "24h" })] });
      try {
        expect(s.tick(at("2026-11-02T09:50:00Z"))).toEqual([]);
        expect(info(s).missed).toBe(0);
      } finally {
        await s.stop();
      }
    });

    test("a schedule skips while its last run is paused, unless overlap is allow", async () => {
      const draft = (overlap: "skip" | "allow") => ({ pipeline: "Draft", cron: "0 * * * *", args: { topic: "tides" }, tz: "UTC", overlap });
      const stateDir = sharedState();
      const a = await serve({ stateDir, schedules: [draft("skip")] });
      try {
        const [first] = a.tick(at("2026-11-02T09:00:00Z"));
        expect((await a.settled(first!))?.status).toBe("paused");
        expect(a.tick(at("2026-11-02T10:00:00Z"))).toEqual([]);
        expect(info(a)).toMatchObject({ lastRunId: first, lastStatus: "paused", skipped: 1 });
      } finally {
        await a.stop();
      }
      // The paused run is still in the state folder after a restart, so it still blocks.
      const b = await serve({ stateDir, schedules: [draft("skip")] });
      try {
        expect(b.tick(at("2026-11-02T11:00:00Z"))).toEqual([]);
        expect(info(b).skipped).toBe(2);
      } finally {
        await b.stop();
      }
      const c = await serve({ stateDir, schedules: [draft("allow")] });
      try {
        expect(c.tick(at("2026-11-02T12:00:00Z"))).toHaveLength(1);
      } finally {
        await c.stop();
      }
    });

    test("only one server on a state folder runs the schedules", async () => {
      const stateDir = sharedState();
      const a = await serve({ stateDir, schedules: [quick({ overlap: "allow" })] });
      const b = await serve({ stateDir, schedules: [quick({ overlap: "allow" })] });
      try {
        a.tick(at("2026-11-02T09:00:00Z"));
        expect(b.tick(at("2026-11-02T09:15:00Z"))).toEqual([]);
        expect(a.tick(at("2026-11-02T09:15:00Z"))).toHaveLength(1);
        await a.stop();
        expect(b.tick(at("2026-11-02T09:30:00Z"))).toHaveLength(1);
      } finally {
        await a.stop().catch(() => {});
        await b.stop();
      }
    });

    test("bad schedule settings stop the server from starting", async () => {
      await expect(serve({ schedules: [quick({ tz: "Mars/Olympus" })] })).rejects.toThrow('Schedule "*/15 * * * *" for Quick: "Mars/Olympus" is not a time zone');
      await expect(serve({ schedules: [quick({ catchup: "soon" })] })).rejects.toThrow("catchup must be");
      await expect(serve({ schedules: [quick({ overlap: "queue" })] })).rejects.toThrow('overlap must be "skip" or "allow"');
      await expect(serve({ schedules: [quick(), quick()] })).rejects.toThrow("listed twice");
    });
  });

  test("a paused run is announced to Slack with its approval link", async () => {
    const sent: unknown[] = [];
    const fetchSpy = (async (input: string | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://hooks.slack.test/")) {
        sent.push(JSON.parse(String(init!.body)));
        return new Response("ok");
      }
      return fetch(input, init);
    }) as typeof fetch;
    const s = await serve({ notify: { slack: "Env.SLACK_URL" }, env: { SLACK_URL: "https://hooks.slack.test/T1" }, fetch: fetchSpy, publicUrl: "https://halo.example.com" });
    try {
      const runId = s.start("Draft", { topic: "slack" }, "test");
      await s.settled(runId);
      await Bun.sleep(20);
      expect(sent).toEqual([{ text: `‖ Draft is waiting for a human: Publish this draft?\nRespond: https://halo.example.com/approve/${runId}?sig=${(await s.approvalUrl(runId))!.split("sig=")[1]}` }]);
    } finally {
      await s.stop();
    }
  });

  test("off localhost a token is required, and then every API call needs it", async () => {
    await expect(serve({ host: "0.0.0.0" })).rejects.toThrow(ServeError);
    const s = await serve({ host: "127.0.0.1", token: "Env.T", env: { T: "tok" } });
    try {
      expect((await fetch(`${s.url}/api/pipelines`)).status).toBe(401);
      expect((await fetch(`${s.url}/api/pipelines`, { headers: { Authorization: "Bearer nope" } })).status).toBe(401);
      expect((await fetch(`${s.url}/api/pipelines`, { headers: { Authorization: "Bearer tok" } })).status).toBe(200);
      // Not in the URL: it would end up in logs and proxies
      expect((await fetch(`${s.url}/api/pipelines?token=tok`)).status).toBe(401);
      // Approval links are signed, so they work without the token
      const runId = s.start("Draft", { topic: "t" }, "test");
      await s.settled(runId);
      expect((await fetch((await s.approvalUrl(runId))!)).status).toBe(200);
    } finally {
      await s.stop();
    }
  });

  test("approving the same link three times at once resumes the run once", async () => {
    const s = await serve();
    try {
      const runId = s.start("Draft", { topic: "tides" }, "test");
      await s.settled(runId);
      const link = (await s.approvalUrl(runId))!;
      const pages = await Promise.all([1, 2, 3].map(() => fetch(link, { method: "POST", body: new URLSearchParams({ answer: "approve" }) }).then((r) => r.text())));
      expect((await s.settled(runId))?.output).toBe("Published: Draft about tides");
      expect(s.calls.filter((c) => c === "publish")).toHaveLength(1);
      expect(pages.filter((p) => p.includes("The run continues")).length).toBe(1);
    } finally {
      await s.stop();
    }
  });

  test("an approval link answers only the pause it was made for", async () => {
    const dir = mkdtempSync(join(tmp, "two-"));
    await Bun.write(
      join(dir, "two.halo"),
      `agent W [openai/gpt-4o]
       pipeline Two(x: String) -> Result:
         x
           |! yield(msg: "first?") as one
           |! yield(msg: "second?") as two
           |? (context.data.two.approved == true)
           |> W.go()`,
    );
    const s = await startServer({ files: [dir], port: 0, stateDir: join(dir, ".halo"), scheduler: false, logger: quiet, env: {}, onRuntime: (rt) => rt.mockAll({ "W.go": "went" }) });
    try {
      const runId = s.start("Two", { x: "a" }, "test");
      await s.settled(runId);
      const first = (await s.approvalUrl(runId))!;
      await fetch(first, { method: "POST", body: new URLSearchParams({ answer: "approve" }) });
      expect((await s.settled(runId))?.status).toBe("paused");
      // Replaying the first link must not answer the second question
      expect((await fetch(first, { method: "POST", body: new URLSearchParams({ answer: "approve" }) })).status).toBe(403);
      const second = (await s.approvalUrl(runId))!;
      expect(second).not.toBe(first);
      await fetch(second, { method: "POST", body: new URLSearchParams({ answer: "approve" }) });
      expect((await s.settled(runId))?.output).toBe("went");
    } finally {
      await s.stop();
    }
  });

  test("the API refuses cross-site requests, foreign Host headers, and non-object args", async () => {
    const s = await serve();
    try {
      const url = `${s.url}/api/pipelines/Quick/runs`;
      const body = JSON.stringify({ args: { n: 1 } });
      // A page on another site can send a "simple" text/plain POST without a preflight
      const plain = await fetch(url, { method: "POST", headers: { "Content-Type": "text/plain" }, body });
      expect(plain.status).toBe(403);
      expect(await plain.json()).toEqual({ error: "POST requests to /api must be Content-Type: application/json (or multipart/form-data, with an Authorization or Halo-Client header, to start a run with files)" });
      expect((await post(url, { args: { n: 1 } }, { Origin: "https://evil.example" })).status).toBe(403);
      // DNS rebinding: an attacker's name pointed at 127.0.0.1
      expect((await fetch(`${s.url}/api/runs`, { headers: { Host: "attacker.example" } })).status).toBe(403);
      expect((await post(url, { args: "n=1" })).status).toBe(400);
      expect((await post(url, { args: { n: 1 } }, { Origin: s.url })).status).toBe(202);
      expect(s.calls).toEqual(["count:1"]);
    } finally {
      await s.stop();
    }
  });

  test("a webhook with no secret still keeps other sites' pages out", async () => {
    const s = await serve({ webhooks: [{ path: "open", pipeline: "Quick" }] });
    try {
      const hook = `${s.url}/hooks/open`;
      expect((await fetch(hook, { method: "POST", headers: { Origin: "https://evil.example", "Content-Type": "text/plain" }, body: '{"n":1}' })).status).toBe(403);
      expect((await fetch(hook, { method: "POST", headers: { Host: "evil.example" }, body: '{"n":1}' })).status).toBe(403);
      expect((await fetch(hook, { method: "POST", body: '{"n":2}' })).status).toBe(202);
      // A form post to an approval link with the wrong body is refused, not a server error.
      expect((await post(`${s.url}/approve/nope?sig=x`, {})).status).toBe(403);
    } finally {
      await s.stop();
    }
  });

  test("bad config fails at startup with a clear message", async () => {
    await expect(serve({ webhooks: [{ path: "gh", pipeline: "Echo", secret: "Env.UNSET_SECRET" }] })).rejects.toThrow(`has secret "Env.UNSET_SECRET", but it is empty or not set`);
    await expect(serve({ token: "Env.HALO_TOKEN_TYPO" })).rejects.toThrow(`The API token "Env.HALO_TOKEN_TYPO" is empty or not set`);
    await expect(serve({ schedules: [{ pipeline: "Nope", cron: "* * * * *" }] })).rejects.toThrow(`Unknown pipeline "Nope"`);
    await expect(serve({ schedules: [{ pipeline: "Quick", cron: "every day" }] })).rejects.toThrow("needs 5 fields");
    const dir = mkdtempSync(join(tmp, "bad-"));
    await Bun.write(join(dir, "a.halo"), "pipeline P(x: String) -> Result:\n  x |> Ghost.run()");
    await expect(startServer({ files: [dir], port: 0, stateDir: join(dir, ".halo"), logger: quiet })).rejects.toThrow(`unknown callee "Ghost"`);
  });

  test("Halo Studio is served at / and bundled by Bun", async () => {
    const s = await serve();
    try {
      const html = await (await fetch(`${s.url}/`)).text();
      expect(html).toContain("<title>Halo Studio</title>");
      const script = html.match(/<script[^>]*src="([^"]+)"/)![1]!;
      expect((await fetch(new URL(script, s.url))).status).toBe(200);
    } finally {
      await s.stop();
    }
  });
});

test("`halo serve` starts from the CLI and stops on SIGTERM", async () => {
  const dir = mkdtempSync(join(tmp, "cli-"));
  await Bun.write(join(dir, "flow.halo"), FLOW);
  const proc = Bun.spawn(["bun", resolve(`${import.meta.dir}/../index.ts`), "serve", "flow.halo", "--port", "0"], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...Bun.env, NO_COLOR: "1" } });
  const reader = proc.stdout.getReader();
  let out = "";
  while (!/http:\/\/127\.0\.0\.1:\d+/.test(out)) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  const url = out.match(/http:\/\/127\.0\.0\.1:\d+/)![0];
  expect(out).toContain("Halo is serving 3 pipeline(s)");
  expect(await (await fetch(`${url}/api/health`)).json()).toEqual({ ok: true, pipelines: 3 });
  proc.kill("SIGTERM");
  expect(await proc.exited).toBe(0);
});

describe("watches, Slack buttons, and MCP", () => {
  test("a watched file starts a pipeline only when it changes, with what changed", async () => {
    const dir = mkdtempSync(join(tmp, "watch-"));
    const file = join(dir, "prices.json");
    await Bun.write(file, JSON.stringify({ apple: 1, pear: 2 }));
    const s = await serve({ watches: [{ pipeline: "Echo", file, every: "1m" }] });
    try {
      expect(await s.checkWatches()).toEqual([]); // the first reading is only remembered
      expect(await s.checkWatches()).toEqual([]); // nothing changed: no run, no model call
      await Bun.write(file, JSON.stringify({ apple: 1, pear: 3 }));
      const [runId] = await s.checkWatches();
      const result = await s.settled(runId!);
      expect(result?.output).toMatchObject({ source: file, changes: [{ path: "pear", before: 2, after: 3 }] });
      expect(s.calls.filter((c) => c.startsWith("echo")).length).toBe(1);
    } finally {
      await s.stop();
    }
  });

  test("text sources report lines added and removed; bad watch configs are refused", async () => {
    const { diff } = await import("../src/serve/watch");
    expect(diff("a\nb\n", "a\nc\n")).toEqual([{ added: "c" }, { removed: "b" }]);
    await expect(serve({ watches: [{ pipeline: "Echo", every: "1m" }] })).rejects.toThrow(/exactly one of url, file, or command/);
    await expect(serve({ watches: [{ pipeline: "Nope", file: "x" }] })).rejects.toThrow(/Unknown pipeline/);
  });

  test("Slack buttons on a pause notice answer it, and only with Slack's signature", async () => {
    const sent: any[] = [];
    const fetchSpy = (async (input: string | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://hooks.slack")) return (sent.push(JSON.parse(String(init!.body))), new Response("ok"));
      return fetch(input, init);
    }) as typeof fetch;
    const secret = "shh";
    const s = await serve({ notify: { slack: "https://hooks.slack.test/T1" }, slack: { signingSecret: secret }, fetch: fetchSpy });
    try {
      const runId = s.start("Draft", { topic: "buttons" }, "test");
      await s.settled(runId);
      await Bun.sleep(20);
      const approve = sent[0].blocks[1].elements[0];
      expect(approve.text.text).toBe("Approve");
      const click = (value: string, sign = secret, ts = Math.floor(Date.now() / 1000)) => {
        const body = new URLSearchParams({ payload: JSON.stringify({ actions: [{ value }], user: { username: "ana" }, response_url: "https://hooks.slack.com/actions/x" }) }).toString();
        const sig = `v0=${createHmac("sha256", sign).update(`v0:${ts}:${body}`).digest("hex")}`;
        return fetch(`${s.url}/slack/actions`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": String(ts), "X-Slack-Signature": sig }, body });
      };
      expect((await click(approve.value, "wrong")).status).toBe(401);
      expect((await click(approve.value, secret, Math.floor(Date.now() / 1000) - 3600)).status).toBe(401);
      const forged = JSON.stringify({ ...JSON.parse(approve.value), sig: "0".repeat(32) });
      expect((await click(forged)).status).toBe(403);
      expect((await click(approve.value)).status).toBe(200);
      const result = await s.settled(runId);
      expect(result?.status).toBe("completed");
      expect(s.calls).toContain("publish");
      expect(sent.at(-1)).toEqual({ replace_original: true, text: "✓ Answered by ana: approve" });
    } finally {
      await s.stop();
    }
  });

  test("Slack buttons never answer a wallet pause: only Studio, with the token, can", async () => {
    const sent: any[] = [];
    const fetchSpy = (async (input: string | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://hooks.slack")) return (sent.push(JSON.parse(String(init!.body))), new Response("ok"));
      return fetch(input, init);
    }) as typeof fetch;
    const secret = "shh";
    const dir = mkdtempSync(join(tmp, "walletslack-"));
    const stateDir = join(dir, ".halo");
    const s = await serve({ stateDir, notify: { slack: "https://hooks.slack.test/T1" }, slack: { signingSecret: secret }, fetch: fetchSpy });
    try {
      const runId = s.start("Draft", { topic: "card" }, "test");
      await s.settled(runId);
      await Bun.sleep(20);
      // Make the saved pause look like a wallet question, as a Chrome tool with wallet: leaves it.
      const file = join(stateDir, "runs", `${runId}.json`);
      const snap = JSON.parse(await Bun.file(file).text());
      snap.meta.paused.key = `wallet:${"a".repeat(32)}`;
      await Bun.write(file, JSON.stringify(snap));
      const approve = sent[0].blocks[1].elements[0];
      const body = new URLSearchParams({ payload: JSON.stringify({ actions: [{ value: approve.value }], user: { username: "ana" }, response_url: "https://hooks.slack.com/actions/x" }) }).toString();
      const ts = Math.floor(Date.now() / 1000);
      const sig = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
      const res = await fetch(`${s.url}/slack/actions`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": String(ts), "X-Slack-Signature": sig }, body });
      expect(res.status).toBe(200);
      await Bun.sleep(50);
      // Still waiting: nothing resumed it, and nothing was published.
      expect(await Bun.file(file).exists()).toBe(true);
      const after = JSON.parse(await Bun.file(file).text());
      expect(after.waitingFor).toBeDefined();
      expect(s.calls).not.toContain("publish");
      expect(sent.at(-1)?.text ?? "").toContain("Halo Studio");
    } finally {
      await s.stop();
    }
  });

  test("/mcp refuses other sites' pages, like /api does", async () => {
    const s = await serve();
    try {
      const res = await fetch(`${s.url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Host: "evil.example:80" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      expect(res.status).toBe(403);
      const form = await fetch(`${s.url}/mcp`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      expect(form.status).toBe(403);
    } finally {
      await s.stop();
    }
  });

  test("a Slack tool's button answers only the run's next pause, never an approval", async () => {
    const secret = "shh";
    const s = await serve({ slack: { signingSecret: secret } });
    try {
      const runId = s.start("Draft", { topic: "t" }, "test");
      await s.settled(runId);
      const click = (value: object) => {
        const ts = Math.floor(Date.now() / 1000);
        const body = new URLSearchParams({ payload: JSON.stringify({ actions: [{ value: JSON.stringify(value) }], user: { username: "ana" } }) }).toString();
        const sig = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
        return fetch(`${s.url}/slack/actions`, { method: "POST", headers: { "X-Slack-Request-Timestamp": String(ts), "X-Slack-Signature": sig }, body });
      };
      // Posted after an earlier pause: stale, so ignored.
      await click({ runId, after: 1, answer: "approve" });
      await Bun.sleep(30);
      expect(s.calls).not.toContain("publish");
      // Posted before this pause (the run had paused 0 times): answers it.
      await click({ runId, after: 0, answer: "approve" });
      await s.settled(runId);
      await Bun.sleep(30);
      expect(s.calls).toContain("publish");
    } finally {
      await s.stop();
    }
  });

  test("pipelines are MCP tools at /mcp, behind the token", async () => {
    const s = await serve({ token: "Env.T", env: { T: "tok" } });
    const rpc = (body: unknown, token = "tok") =>
      fetch(`${s.url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    try {
      expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "nope")).status).toBe(401);
      const list = (await (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any;
      expect(list.result.tools.map((t: any) => t.name)).toEqual(["Draft", "Echo", "Quick"]);
      expect(list.result.tools[2].inputSchema).toMatchObject({ type: "object", properties: { n: { type: "number" } }, required: ["n"] });
      const call = (await (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "Quick", arguments: { n: 5 } } })).json()) as any;
      expect(JSON.stringify(call.result.content)).toContain("count 5");
      // Descriptions and annotations come from each pipeline's plan: these call no tools.
      const [draft, , quick] = list.result.tools;
      expect(quick.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
      expect(quick.description).toBe("Runs the Halo pipeline Quick(n: Number) -> Result from flow.halo and returns its output. It calls no tools.");
      expect(draft.description).toContain("It can pause for a person's approval");
      // A paused run says so as data too: its id, what it waits for, and the link for a person.
      const paused = (await (await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "Draft", arguments: { topic: "owls" } } })).json()) as any;
      expect(paused.result.isError).toBeUndefined();
      const { status, runId, waitingFor, approveUrl } = paused.result.structuredContent;
      expect([status, waitingFor]).toEqual(["paused", "yield"]);
      expect(approveUrl).toBe(`${s.url}/approve/${runId}?sig=${new URL(approveUrl).searchParams.get("sig")}`);
      expect(paused.result.content[0].text).toContain(approveUrl);
    } finally {
      await s.stop();
    }
  });
});

describe("where halo serve listens", () => {
  test("defaults: halo.json, else nothing (127.0.0.1:8080 in startServer)", () => {
    expect(listenAddress({}, {}, {})).toEqual({ port: undefined, host: undefined, from: undefined });
    expect(listenAddress({}, { port: 9000, host: "127.0.0.1" }, {})).toEqual({ port: 9000, host: "127.0.0.1", from: undefined });
  });

  test("PORT, as hosting platforms set it, wins over halo.json and means every interface", () => {
    expect(listenAddress({}, { port: 9000 }, { PORT: "10000" })).toEqual({ port: 10000, host: "0.0.0.0", from: "PORT" });
  });

  test("an explicit host wins over the PORT default: flag, then HALO_HOST, then halo.json", () => {
    expect(listenAddress({ host: "::1" }, { host: "127.0.0.1" }, { PORT: "10000", HALO_HOST: "10.0.0.2" }).host).toBe("::1");
    expect(listenAddress({}, { host: "127.0.0.1" }, { PORT: "10000", HALO_HOST: "10.0.0.2" }).host).toBe("10.0.0.2");
    expect(listenAddress({}, { host: "127.0.0.1" }, { PORT: "10000" })).toEqual({ port: 10000, host: "127.0.0.1", from: undefined });
  });

  test("--port wins over PORT, and then the host stays local", () => {
    expect(listenAddress({ port: "3000" }, {}, { PORT: "10000" })).toEqual({ port: 3000, host: undefined, from: undefined });
  });

  test("a bad port says where it came from", () => {
    expect(() => listenAddress({}, {}, { PORT: "eighty" })).toThrow(`PORT must be a port number from 0 to 65535, not "eighty"`);
    expect(() => listenAddress({ port: "70000" }, {}, {})).toThrow(`--port must be`);
    expect(() => listenAddress({}, { port: -1 }, {})).toThrow(`halo.json port must be`);
    expect(listenAddress({}, {}, { PORT: "  " }).port).toBeUndefined();
  });

  test("off localhost because of PORT, the refusal says how to stay local", async () => {
    const dir = mkdtempSync(join(tmp, "port-"));
    await Bun.write(join(dir, "flow.halo"), FLOW);
    const err = await startServer({ files: [dir], port: 0, host: "0.0.0.0", hostFrom: "PORT", stateDir: join(dir, ".halo"), scheduler: false, logger: quiet, env: {} }).catch((e) => e);
    expect(err).toBeInstanceOf(ServeError);
    expect(err.message).toContain("set HALO_HOST=127.0.0.1");
  });
});

describe("approval links on a hosting platform", () => {
  test("the public address comes from the platform's own variables", () => {
    expect(platformPublicUrl({ RENDER_EXTERNAL_URL: "https://inbox.onrender.com" })).toBe("https://inbox.onrender.com");
    expect(platformPublicUrl({ RAILWAY_PUBLIC_DOMAIN: "inbox.up.railway.app" })).toBe("https://inbox.up.railway.app");
    expect(platformPublicUrl({ FLY_APP_NAME: "inbox" })).toBe("https://inbox.fly.dev");
    expect(platformPublicUrl({})).toBeUndefined();
  });

  test("HALO_PUBLIC_URL wins over the platform's address, and links use it", async () => {
    const s = await serve({ env: { HALO_PUBLIC_URL: "https://halo.example.com", FLY_APP_NAME: "inbox" } });
    try {
      const runId = s.start("Draft", { topic: "x" }, "test");
      await s.settled(runId);
      expect(await s.approvalUrl(runId)).toStartWith("https://halo.example.com/approve/");
    } finally {
      await s.stop();
    }
    const f = await serve({ env: { FLY_APP_NAME: "inbox" } });
    try {
      const runId = f.start("Draft", { topic: "x" }, "test");
      await f.settled(runId);
      expect(await f.approvalUrl(runId)).toStartWith("https://inbox.fly.dev/approve/");
    } finally {
      await f.stop();
    }
  });

  test("listening everywhere with no public address warns that links won't open", async () => {
    const warnings: string[] = [];
    const dir = mkdtempSync(join(tmp, "warn-"));
    await Bun.write(join(dir, "flow.halo"), FLOW);
    const s = await startServer({ files: [dir], port: 0, host: "0.0.0.0", token: "t", stateDir: join(dir, ".halo"), scheduler: false, env: {}, logger: { ...quiet, warn: (m: string) => warnings.push(m) } });
    await s.stop();
    expect(warnings.join("\n")).toContain("Set HALO_PUBLIC_URL");
  });
});
