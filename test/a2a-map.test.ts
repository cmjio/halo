import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { argumentsFor, buildTask, checkOutputModes, chooseSkill, outputArtifact, pauseKind, stageMessage, statusMessage, taskState, type RunView } from "../src/a2a/map";
import { buildCard, capabilitySentence, skillOf } from "../src/a2a/card";
import { stripMessage, TaskIndex } from "../src/a2a/tasks";
import { A2AError, type Message } from "../src/a2a/types";
import type { ManifestPipeline } from "../src/remote/types";

const tmp = mkdtempSync(join(tmpdir(), "halo-a2a-map-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const msg = (parts: unknown[], extra: Record<string, unknown> = {}) => ({ messageId: "m", role: "ROLE_USER", parts, ...extra }) as Message;
const skill = (name: string, ...params: Array<[string, string]>) => ({ name, params: params.map(([n, type]) => ({ name: n, type })) });
const fails = (fn: () => unknown): A2AError => {
  try {
    fn();
  } catch (err) {
    return err as A2AError;
  }
  throw new Error("expected it to throw");
};
const ref = (sha: string, extra: Record<string, unknown> = {}) => ({ $media: "image", sha256: sha.repeat(64).slice(0, 64), type: "image/png", size: 3, ...extra });
const blobs = (known: Record<string, string>) => async (sha: string) => (known[sha[0]!] ? new Uint8Array(Buffer.from(known[sha[0]!]!)) : undefined);

describe("chooseSkill", () => {
  const callable = ["Count", "Summarize"];
  test("params metadata, then message metadata, then the entry, then the only one", () => {
    expect(chooseSkill({ paramsMetadata: { skill: "Count" }, message: msg([{ text: "x" }], { metadata: { skill: "Summarize" } }), callable })).toBe("Count");
    expect(chooseSkill({ message: msg([{ text: "x" }], { metadata: { skill: "Summarize" } }), callable })).toBe("Summarize");
    expect(chooseSkill({ message: msg([{ text: "x" }]), entry: "Count", callable })).toBe("Count");
    expect(chooseSkill({ message: msg([{ text: "x" }]), callable: ["Only"] })).toBe("Only");
    // An entry the caller can't call is as if there were none.
    expect(chooseSkill({ message: msg([{ text: "x" }]), entry: "Hidden", callable: ["Only"] })).toBe("Only");
  });

  test("otherwise InvalidParamsError listing the callable ids, the same for a hidden skill and a missing one", () => {
    const a = fails(() => chooseSkill({ paramsMetadata: { skill: "Hidden" }, message: msg([{ text: "x" }]), callable }));
    const b = fails(() => chooseSkill({ paramsMetadata: { skill: "Nope" }, message: msg([{ text: "x" }]), callable }));
    expect(a.kind).toBe("InvalidParamsError");
    expect(a.message.replace("Hidden", "X")).toBe(b.message.replace("Nope", "X"));
    expect(a.message).toContain("This agent offers: Count, Summarize");
    expect(fails(() => chooseSkill({ message: msg([{ text: "x" }]), callable })).message).toContain("metadata.skill");
    expect(fails(() => chooseSkill({ message: msg([{ text: "x" }]), callable: [] })).message).toContain("offers no skills to you");
    expect(fails(() => chooseSkill({ paramsMetadata: { skill: ["Count"] }, message: msg([{ text: "x" }]), callable })).kind).toBe("InvalidParamsError");
  });
});

describe("argumentsFor", () => {
  test("a data object by name; extra fields ignored; an object that names none is the only parameter's value", () => {
    expect(argumentsFor(skill("S", ["a", "String"], ["b", "Number"]), [{ data: { a: "x", b: 2, c: 3 } }])).toEqual({ a: "x", b: 2 });
    expect(argumentsFor(skill("S", ["payload", "JSON"]), [{ data: { anything: [1] } }])).toEqual({ payload: { anything: [1] } });
    // Not for a scalar: that's a missing parameter, not a number.
    expect(fails(() => argumentsFor(skill("S", ["n", "Number"]), [{ data: { other: 1 } }])).message).toContain("missing n");
    expect(argumentsFor(skill("S", ["a", "String"], ["b", "String"]), [{ data: { a: "1" } }, { data: { b: "2" } }])).toEqual({ a: "1", b: "2" });
  });

  test("text fills the first parameter; JSON for a type that isn't a string", () => {
    expect(argumentsFor(skill("S", ["q", "String"]), [{ text: "a" }, { text: "b" }])).toEqual({ q: "a\nb" });
    expect(argumentsFor(skill("S", ["n", "Number"]), [{ text: "42" }])).toEqual({ n: 42 });
    expect(argumentsFor(skill("S", ["items", "Array<String>"]), [{ text: '["a","b"]' }])).toEqual({ items: ["a", "b"] });
    expect(argumentsFor(skill("S", ["mode", '"fast" | "slow"']), [{ text: "fast" }])).toEqual({ mode: "fast" });
    const e = fails(() => argumentsFor(skill("S", ["n", "Number"]), [{ text: "many" }]));
    expect(e.kind).toBe("InvalidParamsError");
    expect(e.message).toMatch(/n is Number, so a text message has to be JSON/);
    // A bare data value (not an object) is the value too.
    expect(argumentsFor(skill("S", ["n", "Number"]), [{ data: 7 }])).toEqual({ n: 7 });
    expect(argumentsFor(skill("S", ["xs", "Array<Number>"]), [{ data: [1, 2] }])).toEqual({ xs: [1, 2] });
  });

  test("text takes the first parameter data left empty; an optional one may be left out; none is fine for no parameters", () => {
    expect(argumentsFor(skill("S", ["a", "String"], ["b", "String"]), [{ data: { a: "1" } }, { text: "two" }])).toEqual({ a: "1", b: "two" });
    expect(argumentsFor(skill("S", ["a", "String"], ["b", "String?"]), [{ text: "one" }])).toEqual({ a: "one" });
    expect(argumentsFor(skill("S"), [{ text: "hello" }])).toEqual({});
    expect(argumentsFor(skill("S", ["a", "String"]), [{ data: { a: "1" } }, { text: "ignored" }])).toEqual({ a: "1" });
  });

  test("missing required parameters are named, with the signature", () => {
    const e = fails(() => argumentsFor(skill("Report", ["month", "String"], ["region", "String"], ["note", "String?"]), [{ text: "May" }]));
    expect(e.message).toBe("Report: missing region. Send a data part with it by name; its parameters are month: String, region: String, note: String?");
  });

  test("files fill media parameters in order, as data: URIs; a list parameter takes the rest", () => {
    const png = { raw: "AAAA", mediaType: "image/png" };
    const pdf = { raw: "BBBB", mediaType: "application/pdf", filename: "a.pdf" };
    expect(argumentsFor(skill("S", ["photo", "Image"], ["doc", "Document"]), [pdf, png].reverse())).toEqual({ photo: "data:image/png;base64,AAAA", doc: "data:application/pdf;base64,BBBB" });
    expect(argumentsFor(skill("S", ["photos", "Array<Image>"]), [png, png, png])).toEqual({ photos: Array(3).fill("data:image/png;base64,AAAA") });
    expect(argumentsFor(skill("S", ["photos", "Image[]"], ["note", "String"]), [png, { text: "hi" }])).toEqual({ photos: ["data:image/png;base64,AAAA"], note: "hi" });
    // A file for a parameter that data already named goes to the next one.
    expect(argumentsFor(skill("S", ["a", "Image"], ["b", "Image"]), [{ data: { a: "data:image/png;base64,ZZZZ" } }, png])).toEqual({ a: "data:image/png;base64,ZZZZ", b: "data:image/png;base64,AAAA" });
    // Whitespace in base64 is fine; a file without a type is octet-stream (the runtime reads what it is).
    expect(argumentsFor(skill("S", ["f", "Document"]), [{ raw: "AA\nAA" }])).toEqual({ f: "data:application/octet-stream;base64,AAAA" });
    expect(argumentsFor(skill("S", ["photo", "Image?"]), [])).toEqual({});
  });

  test("files that have nowhere to go, bad files, and remote files are refused", () => {
    expect(fails(() => argumentsFor(skill("S", ["q", "String"]), [{ raw: "AAAA", mediaType: "image/png" }])).message).toMatch(/no Image, Document, Audio or Video parameter left/);
    expect(fails(() => argumentsFor(skill("S", ["p", "Image"]), [{ raw: "AAAA" }, { raw: "AAAA" }])).message).toMatch(/1 too many/);
    expect(fails(() => argumentsFor(skill("S", ["p", "Image"]), [{ raw: "not base64!" }])).message).toMatch(/isn't base64/);
    expect(fails(() => argumentsFor(skill("S", ["p", "Image"]), [{ raw: "AAAA", mediaType: "image" }])).message).toMatch(/isn't a media type/);
    const url = fails(() => argumentsFor(skill("S", ["p", "Image"]), [{ url: "https://example.com/a.png" }]));
    expect(url.kind).toBe("ContentTypeNotSupportedError");
    for (const given of ["https://example.com/a.png", "/etc/passwd", ["https://example.com/a.png"]]) {
      expect(fails(() => argumentsFor(skill("S", ["p", given instanceof Array ? "Array<Image>" : "Image"]), [{ data: { p: given } }])).message).toMatch(/Halo doesn't fetch remote files/);
    }
  });
});

describe("checkOutputModes", () => {
  test("accepts what Halo produces, wildcards, parameters, and no preference", () => {
    for (const ok of [undefined, [], ["text/plain"], ["application/json"], ["image/png"], ["application/pdf"], ["*/*"], ["text/*"], ["image/*"], ["TEXT/PLAIN; charset=utf-8"], ["application/xml", "text/plain"]]) expect(() => checkOutputModes(ok)).not.toThrow();
  });
  test("refuses a list that holds none of it, or isn't a list of strings", () => {
    for (const no of [["application/xml"], ["audio/x-fancy", "video/x-fancy"], ["text/html-ish"]]) expect(fails(() => checkOutputModes(no)).kind).toBe("ContentTypeNotSupportedError");
    expect(fails(() => checkOutputModes("text/plain")).kind).toBe("InvalidParamsError");
    expect(fails(() => checkOutputModes([1])).kind).toBe("InvalidParamsError");
  });
});

describe("a run as a task", () => {
  const base: RunView = { runId: "run-1", pipeline: "Report", status: "running", updatedAt: Date.parse("2026-01-02T03:04:05.678Z") };
  const view = (v: Partial<RunView>): RunView => ({ ...base, ...v });
  const paused = (waitingFor: string, extra: Partial<NonNullable<RunView["paused"]>> = {}): RunView => view({ status: "paused", paused: { waitingFor, human: waitingFor === "yield" || waitingFor === "approval", wallet: false, ...extra } });

  test("each run state has its task state", () => {
    expect(taskState(base)).toBe("TASK_STATE_WORKING");
    expect(taskState(view({ status: "completed" }))).toBe("TASK_STATE_COMPLETED");
    expect(taskState(view({ status: "halted" }))).toBe("TASK_STATE_REJECTED");
    expect(taskState(view({ status: "error" }))).toBe("TASK_STATE_FAILED");
    expect(taskState(view({ status: "stopped" }))).toBe("TASK_STATE_CANCELED");
    expect(taskState(paused("yield"))).toBe("TASK_STATE_INPUT_REQUIRED");
    expect(taskState(paused("approval"))).toBe("TASK_STATE_INPUT_REQUIRED");
    expect(taskState(paused("Payment"))).toBe("TASK_STATE_INPUT_REQUIRED");
    expect(taskState(paused("connect:Google"))).toBe("TASK_STATE_AUTH_REQUIRED");
    // Canceled stays canceled, whatever the run says.
    expect(taskState(view({ status: "completed" }), { contextId: "c", owner: "o", pipeline: "P", at: 0, canceledAt: 1, history: [] })).toBe("TASK_STATE_CANCELED");
    expect(pauseKind(paused("yield"))).toBe("gate");
    expect(pauseKind(paused("Payment"))).toBe("listen");
    expect(pauseKind(paused("connect:G"))).toBe("connection");
    expect(pauseKind(base)).toBeUndefined();
  });

  test("status messages say what a person needs to know, and give links only to people", () => {
    const ids = { taskId: "run-1", contextId: "ctx" };
    const gate = statusMessage(paused("yield", { message: "Ship it?" }), "TASK_STATE_INPUT_REQUIRED", ids, false)!;
    expect(gate).toMatchObject({ role: "ROLE_AGENT", taskId: "run-1", contextId: "ctx", parts: [{ text: "Ship it? A person at this instance answers this, not the calling agent." }] });
    expect(statusMessage(paused("approval"), "TASK_STATE_INPUT_REQUIRED", ids, false)!.parts[0]!.text).toMatch(/^This step waits for approval\./);
    expect(statusMessage(paused("Payment"), "TASK_STATE_INPUT_REQUIRED", ids, true)!.parts[0]!.text).toContain('"Payment"');
    const conn = paused("connect:Google");
    conn.connectUrl = "https://halo.example/connect/x/Google?sig=1";
    expect(statusMessage(conn, "TASK_STATE_AUTH_REQUIRED", ids, false)!.parts[0]!.text).toContain("https://halo.example/connect/x/Google?sig=1");
    expect(statusMessage(conn, "TASK_STATE_AUTH_REQUIRED", ids, true)!.parts[0]!.text).not.toContain("https://");
    expect(statusMessage(view({ status: "halted", halted: "x > 1" }), "TASK_STATE_REJECTED", ids, false)!.parts[0]!.text).toBe('Report halted: its gate "x > 1" closed, so the work wasn\'t carried out.');
    expect(statusMessage(view({ status: "error", error: "boom" }), "TASK_STATE_FAILED", ids, false)!.parts[0]!.text).toBe("boom");
    expect(statusMessage(base, "TASK_STATE_WORKING", ids, false)).toBeUndefined();
    expect(stageMessage({ pipeline: "Report", index: 1, label: "Writer.draft" }, "Report", ids).parts[0]!.text).toBe("Running stage 2: Writer.draft");
    expect(stageMessage({ pipeline: "Helper", index: 0, label: "Tool.x" }, "Report", ids).parts[0]!.text).toBe("Running stage 1: Tool.x (in Helper)");
  });

  test("buildTask: timestamp, metadata, history length, artifacts, and no links for a peer", async () => {
    const rec = { contextId: "ctx", owner: "operator", pipeline: "Report", at: 0, history: [1, 2, 3].map((i) => msg([{ text: `m${i}` }], { messageId: `m${i}` })) };
    const done = view({ status: "completed", output: "fine", cost: 0.25 });
    const t = await buildTask({ view: done, rec, peer: false, readBlob: blobs({}) });
    expect(t).toEqual({
      id: "run-1",
      contextId: "ctx",
      status: { state: "TASK_STATE_COMPLETED", timestamp: "2026-01-02T03:04:05.678Z" },
      artifacts: [{ artifactId: "output", name: "output", parts: [{ text: "fine", mediaType: "text/plain" }] }],
      history: rec.history,
      metadata: { halo: { runId: "run-1", pipeline: "Report", cost: 0.25 } },
    });
    expect((await buildTask({ view: done, rec, peer: false, readBlob: blobs({}), historyLength: 0 })).history).toBeUndefined();
    expect((await buildTask({ view: done, rec, peer: false, readBlob: blobs({}), historyLength: 2 })).history!.map((m) => m.messageId)).toEqual(["m2", "m3"]);
    expect("artifacts" in (await buildTask({ view: done, rec, peer: false, readBlob: blobs({}), artifacts: false }))).toBe(false);
    // Without an entry: its own context, no history.
    expect(await buildTask({ view: base, peer: false, readBlob: blobs({}) })).toMatchObject({ contextId: "run-1", status: { state: "TASK_STATE_WORKING" } });

    const links = paused("yield", { message: "ok?" });
    links.approveUrl = "https://halo.example/approve/run-1?sig=abc";
    const op = await buildTask({ view: links, peer: false, readBlob: blobs({}) });
    expect(op.metadata!.halo).toEqual({ runId: "run-1", pipeline: "Report", waitingFor: "yield", approveUrl: "https://halo.example/approve/run-1?sig=abc" });
    const peer = await buildTask({ view: links, peer: true, readBlob: blobs({}) });
    expect(JSON.stringify(peer)).not.toContain("approve/");
    expect(peer.metadata!.halo).toEqual({ runId: "run-1", pipeline: "Report", waitingFor: "yield" });
  });

  test("a task just created is shown as it began, whatever the run has done since", async () => {
    const done = view({ status: "completed", output: "fine" });
    const submitted = await buildTask({ view: done, peer: false, readBlob: blobs({}), fresh: "submitted" });
    expect(submitted.status.state).toBe("TASK_STATE_SUBMITTED");
    expect(submitted.artifacts).toBeUndefined();
    const working = await buildTask({ view: done, peer: false, readBlob: blobs({}), fresh: "working" });
    expect(working.status.state).toBe("TASK_STATE_WORKING");
    expect(working.artifacts).toBeUndefined();
  });

  test("a note replaces the status message, and an output whose bytes are gone makes the task FAILED", async () => {
    const noted = await buildTask({ view: base, peer: false, readBlob: blobs({}), note: "Still working." });
    expect(noted.status.message!.parts[0]!.text).toBe("Still working.");
    const lost = await buildTask({ view: view({ status: "completed", output: ref("a") }), peer: false, readBlob: blobs({}) });
    expect(lost.status.state).toBe("TASK_STATE_FAILED");
    expect(lost.status.message!.parts[0]!.text).toMatch(/finished, but its output couldn't be sent: the bytes of \[image: #aaaaaa\] are missing/);
    expect(lost.artifacts).toBeUndefined();
  });
});

describe("outputArtifact", () => {
  const read = blobs({ a: "AAA", b: "BBB" });
  const text = (b64: string) => Buffer.from(b64, "base64").toString();

  test("nothing, text, data", async () => {
    expect(await outputArtifact(undefined, read)).toBeUndefined();
    expect(await outputArtifact(null, read)).toBeUndefined();
    expect((await outputArtifact("hello", read))!.parts).toEqual([{ text: "hello", mediaType: "text/plain" }]);
    expect((await outputArtifact("", read))!.parts).toEqual([{ text: "", mediaType: "text/plain" }]);
    expect((await outputArtifact({ a: [1, { b: 2 }] }, read))).toEqual({ artifactId: "output", name: "output", parts: [{ data: { a: [1, { b: 2 }] }, mediaType: "application/json" }] });
    expect((await outputArtifact([1, 2], read))!.parts).toEqual([{ data: [1, 2], mediaType: "application/json" }]);
    expect((await outputArtifact(7, read))!.parts).toEqual([{ data: 7, mediaType: "application/json" }]);
    expect((await outputArtifact(false, read))!.parts).toEqual([{ data: false, mediaType: "application/json" }]);
  });

  test("a file, or a list of them, is raw parts with their names and types", async () => {
    const one = await outputArtifact(ref("a", { name: "a.png" }), read);
    expect(one!.parts).toEqual([{ raw: Buffer.from("AAA").toString("base64"), filename: "a.png", mediaType: "image/png" }]);
    const two = await outputArtifact([ref("a"), ref("b", { $media: "document", type: "application/pdf", name: "b.pdf" })], read);
    expect(two!.parts.map((p) => [text(p.raw!), p.filename, p.mediaType])).toEqual([["AAA", undefined, "image/png"], ["BBB", "b.pdf", "application/pdf"]]);
    // A video held as a link is a link.
    expect((await outputArtifact(ref("c", { $media: "video", type: "video/mp4", url: "https://youtu.be/x" }), read))!.parts).toEqual([{ url: "https://youtu.be/x", mediaType: "video/mp4" }]);
  });

  test("files inside something else are inline in the data, as a peer gets them over the API", async () => {
    const a = await outputArtifact({ report: "ok", photos: [ref("a", { name: "a.png" }), ref("b")] }, read);
    expect(a!.parts).toHaveLength(1);
    const data = a!.parts[0]!.data as any;
    expect(data.report).toBe("ok");
    expect(text(data.photos[0].data)).toBe("AAA");
    expect(data.photos[0]).toMatchObject({ $media: "image", name: "a.png", type: "image/png" });
    expect(text(data.photos[1].data)).toBe("BBB");
    await expect(outputArtifact({ gone: ref("d") }, read)).rejects.toThrow(/bytes of \[image: #dddddd\] are missing/);
  });
});

describe("the agent card", () => {
  const pipeline = (name: string, extra: Partial<ManifestPipeline> = {}): ManifestPipeline => ({
    name,
    params: [{ name: "month", type: "String" }],
    plan: { effects: [], maxCost: 0.5, costBasis: "plan-worst-case", pauses: false },
    contract: "sha256:c",
    effectsDigest: "sha256:e",
    ...extra,
  });
  const o = { name: "desk", url: "https://halo.example", version: "1.2.3", streaming: true };

  test("the effect sentence: reads, writes, approvals, pauses, cost", () => {
    const plan = { costBasis: "plan-worst-case" as const, maxCost: 0.0123, pauses: false, effects: [] as ManifestPipeline["plan"]["effects"] };
    expect(capabilitySentence(plan)).toBe("It calls no tools; its worst-case cost per run is about $0.0123.");
    expect(capabilitySentence({ ...plan, maxCost: 0.5 })).toContain("about $0.50.");
    expect(capabilitySentence({ ...plan, maxCost: 2, effects: [{ target: "Files.read", effect: "read" }] })).toBe("It can read (Files.read); its worst-case cost per run is about $2.00.");
    expect(capabilitySentence({ ...plan, maxCost: null, pauses: true, effects: [{ target: "Mail.send", effect: "external", approval: true }, { target: "Db.save", effect: "write" }] })).toBe(
      "It can write, reach outside services (Mail.send, Db.save), and some of that asks a person first; its worst-case cost per run is unknown; it can pause for a person at this instance, whose answer the calling agent can't give.",
    );
    expect(capabilitySentence({ ...plan, effects: [{ target: "*", effect: "unknown" }] })).toMatch(/^What it can do isn't known in advance;/);
  });

  test("skills: modes follow the media in parameters and the return type; examples are the parameters", () => {
    const skill = skillOf(pipeline("Scan", { params: [{ name: "doc", type: "Document" }, { name: "note", type: "String" }, { name: "n", type: "Integer" }, { name: "tags", type: "Array<String>" }, { name: "opts", type: "Object?" }], returns: "Image" }), false);
    expect(skill.inputModes).toEqual(["text/plain", "application/json", "application/pdf"]);
    expect(skill.outputModes).toEqual(["text/plain", "application/json", "image/png", "image/jpeg", "image/gif", "image/webp"]);
    expect(skill.examples).toEqual(['{"note":"...","n":0,"tags":[],"opts":{}}']);
    expect(skill.description).toBe("Runs the Scan pipeline.");
    expect(skillOf(pipeline("Plain", { params: [] }), false).examples).toBeUndefined();
  });

  test("public and extended: the same envelope, the extended one with the sentence, skills sorted", () => {
    const list = [pipeline("Zed", { description: "Last one" }), pipeline("Alpha", { plan: { effects: [{ target: "Db.save", effect: "write" }], maxCost: 1, costBasis: "plan-worst-case", pauses: true } })];
    const pub = buildCard(o, list, false);
    const ext = buildCard(o, list, true);
    expect(pub.skills.map((s) => s.id)).toEqual(["Alpha", "Zed"]);
    expect(JSON.stringify(pub)).not.toMatch(/Db\.save|worst-case|human-in-the-loop/);
    expect(ext.skills[0]!.description).toContain("It can write (Db.save)");
    expect(ext.skills[0]!.tags).toEqual(["halo", "human-in-the-loop"]);
    expect({ ...ext, skills: [] }).toEqual({ ...pub, skills: [] });
    expect(pub.supportedInterfaces).toEqual([{ url: "https://halo.example/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }]);
    expect(buildCard({ ...o, streaming: false }, [], false).capabilities).toEqual({ streaming: false, pushNotifications: false, extendedAgentCard: true });
  });
});

describe("the task index", () => {
  test("history keeps text and says what it dropped; files and large data aren't kept", () => {
    const m = stripMessage(msg([{ text: "hi" }, { raw: "A".repeat(400), filename: "x.png", mediaType: "image/png" }, { data: { big: "x".repeat(9000) } }, { data: { small: 1 } }, { url: "https://example.com/z" }], { metadata: { secret: 1 }, taskId: "t", contextId: "c" }));
    expect(m).toEqual({
      messageId: "m",
      role: "ROLE_USER",
      parts: [
        { text: "hi", mediaType: "text/plain" },
        { text: "[file x.png, image/png, about 300 bytes: not kept]", mediaType: "text/plain" },
        { text: expect.stringMatching(/^\[structured data, \d+ characters: not kept\]$/), mediaType: "text/plain" },
        { data: { small: 1 }, mediaType: "application/json" },
        { text: "[link: not kept]", mediaType: "text/plain" },
      ],
      contextId: "c",
      taskId: "t",
    });
    expect(stripMessage(msg([{ text: "x".repeat(9000) }])).parts[0]!.text).toHaveLength(8003);
  });

  test("written a moment after a change, atomically, capped, and read back; a broken file starts fresh with a warning", async () => {
    const file = join(tmp, "idx.json");
    const warned: string[] = [];
    let saved = 0;
    const idx = new TaskIndex(file, { delayMs: 20, max: 3, warn: (w) => warned.push(w), saved: () => saved++ });
    const rec = (n: number) => ({ contextId: `c${n}`, owner: "operator", pipeline: "P", at: n, history: [] });
    for (const n of [1, 2, 3, 4]) idx.set(`t${n}`, rec(n));
    expect(idx.get("t1")).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    await Bun.sleep(80);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toEqual(["t2", "t3", "t4"]);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    expect(saved).toBe(1);

    idx.remember("t4", msg([{ text: "again" }]));
    idx.remember("missing", msg([{ text: "ignored" }]));
    const canceled = idx.cancel("t3", { owner: "x", pipeline: "Y" });
    expect(canceled.canceledAt).toBeGreaterThan(0);
    const made = idx.cancel("new", { owner: "alice", pipeline: "Y" });
    expect(made).toMatchObject({ contextId: "new", owner: "alice", pipeline: "Y", history: [] });
    idx.flush();
    const again = new TaskIndex(file);
    expect(again.get("t4")!.history.map((m) => m.parts[0]!.text)).toEqual(["again"]);
    expect(again.get("t3")!.canceledAt).toBeDefined();
    expect(again.get("t3")!.owner).toBe("operator");
    // Flushing with nothing changed writes nothing.
    const before = readFileSync(file, "utf8");
    idx.flush();
    expect(readFileSync(file, "utf8")).toBe(before);

    writeFileSync(file, "{not json");
    const broken = new TaskIndex(file, { warn: (w) => warned.push(w) });
    expect(broken.get("t4")).toBeUndefined();
    expect(warned.at(-1)).toMatch(/could not be read/);
  });
});
