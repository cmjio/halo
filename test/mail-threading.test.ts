/** A reply sets In-Reply-To and References, whichever service sends it, so mail clients keep it in the thread. */

import { describe, expect, test } from "bun:test";
import { parse } from "../src/parser/index";
import { validate } from "../src/parser/validate";
import { HaloRuntime } from "../src/runtime/runtime";
import { buildMessage, messageIds, parseMessage, threadHeaders } from "../src/runtime/mail/mime";

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: any;
}

function rt(src: string, answer: (s: Sent) => Response = () => Response.json({ id: "msg_1" })) {
  const ast = parse(src);
  expect(ast.errors).toEqual([]);
  expect(validate(ast).filter((d) => d.severity === "error")).toEqual([]);
  const sent: Sent[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const raw = init?.body instanceof FormData ? JSON.stringify([...init.body.entries()]) : String(init?.body ?? "");
    let body: unknown = raw;
    try {
      body = JSON.parse(raw);
    } catch {}
    sent.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()), body });
    return answer(sent.at(-1)!);
  }) as typeof globalThis.fetch;
  const env = { KEY: "k_123", ACCOUNT: "acc_9", CLIENT: "client-1", TENANT: "contoso.example" };
  return { runtime: new HaloRuntime({ env, fetch, logger: { log() {}, warn() {} } }).load(ast), sent };
}

const REPLY = `pipeline Reply(to: String) -> Result:
  to |> Mail.send(to: to, subject: "Re: Invite", body: "Done.", in_reply_to: "<orig-3@mail.example.com>", references: "<orig-1@mail.example.com> <orig-2@mail.example.com>")`;
const PLAIN = `pipeline Reply(to: String) -> Result:
  to |> Mail.send(to: to, subject: "Re: Invite", body: "Done.")`;
const IN_REPLY_ONLY = `pipeline Reply(to: String) -> Result:
  to |> Mail.send(to: to, subject: "Re: Invite", body: "Done.", in_reply_to: "orig-3@mail.example.com")`;

const THREAD = { "In-Reply-To": "<orig-3@mail.example.com>", References: "<orig-1@mail.example.com> <orig-2@mail.example.com> <orig-3@mail.example.com>" };

describe("threadHeaders", () => {
  test("ids come out in brackets, and the one answered is last in References", () => {
    expect(threadHeaders("a@x.com")).toEqual({ inReplyTo: "<a@x.com>", references: "<a@x.com>" });
    expect(threadHeaders("<c@x>", "<a@x> <b@x>")).toEqual({ inReplyTo: "<c@x>", references: "<a@x> <b@x> <c@x>" });
    expect(threadHeaders("<c@x>", ["a@x", "<b@x>", "<c@x>"])).toEqual({ inReplyTo: "<c@x>", references: "<a@x> <b@x> <c@x>" });
    // Repeats are dropped, keeping the last place.
    expect(threadHeaders("<b@x>", "<b@x> <a@x> <b@x>")).toEqual({ inReplyTo: "<b@x>", references: "<a@x> <b@x>" });
  });

  test("nothing without an id", () => {
    expect(threadHeaders(undefined)).toEqual({});
    expect(threadHeaders("")).toEqual({});
    expect(threadHeaders("  ", "")).toEqual({});
    expect(threadHeaders(undefined, "<a@x>")).toEqual({ references: "<a@x>" });
    expect(threadHeaders(42, { a: 1 })).toEqual({});
  });

  test("a line break or a stray bracket can't start another header", () => {
    for (const t of [threadHeaders("a@x.com\r\nBcc: spy@evil.example"), threadHeaders("<a@x.com>\r\nBcc: spy@evil.example", "<b@x>\nX: y")]) {
      expect(t.inReplyTo).not.toMatch(/[\r\n]|Bcc/);
      expect(t.references).not.toMatch(/[\r\n]|Bcc/);
    }
    // "Bcc:" is no id (no @); a bare address-like word is only an id in the header's one line.
    expect(messageIds("<a@x>\r\nBcc: spy@evil.example")).toEqual(["a@x", "spy@evil.example"]);
    const raw = buildMessage({ from: "a@example.com", to: ["b@example.com"], subject: "s", text: "t", inReplyTo: "a@x\r\nBcc: spy@evil.example", references: "<b@x>\r\nBcc: spy@evil.example" });
    expect(parseMessage(raw).headers.bcc).toBeUndefined();
    expect(raw.split("\r\n\r\n")[0]).not.toMatch(/^Bcc:/m);
    // An id with a space in it isn't one; what is left of it is read as a bare id.
    expect(messageIds("<a b@x> <ok@x>")).toEqual(["b@x", "ok@x"]);
    expect(messageIds("<é@x> <ok@x>")).toEqual(["ok@x"]);
    expect(messageIds(`<${"a".repeat(300)}> <ok@x>`)).toEqual(["ok@x"]);
  });

  test("a long thread keeps its newest ids, within one line", () => {
    const refs = Array.from({ length: 60 }, (_, i) => `<m${i}@mail.example.com>`).join(" ");
    const t = threadHeaders("<m59@mail.example.com>", refs);
    const ids = t.references!.split(" ");
    expect(ids.length).toBeLessThanOrEqual(20);
    expect(ids.at(-1)).toBe("<m59@mail.example.com>");
    expect(t.references!.length).toBeLessThanOrEqual(900);
    const wide = Array.from({ length: 20 }, (_, i) => `<${"x".repeat(100)}${i}@mail.example.com>`).join(" ");
    const w = threadHeaders(`<${"y".repeat(100)}@mail.example.com>`, wide);
    expect(w.references!.length).toBeLessThanOrEqual(900);
    expect(w.references!.endsWith(`<${"y".repeat(100)}@mail.example.com>`)).toBe(true);
  });
});

describe("a message built for SMTP or the Gmail API", () => {
  test("carries both headers, and a long References is folded and reads back whole", () => {
    const refs = Array.from({ length: 12 }, (_, i) => `<message-number-${i}@mail.example.com>`).join(" ");
    const raw = buildMessage({ from: "a@example.com", to: ["b@example.com"], subject: "Re: x", text: "hi", inReplyTo: "<last@mail.example.com>", references: refs });
    for (const line of raw.split("\r\n")) expect(line.length).toBeLessThan(998);
    const m = parseMessage(raw);
    expect(m.inReplyTo).toBe("last@mail.example.com");
    expect(m.references).toEqual([...Array.from({ length: 12 }, (_, i) => `message-number-${i}@mail.example.com`), "last@mail.example.com"]);
  });

  test("an in_reply_to alone sets both, as before; none sets neither", () => {
    const one = parseMessage(buildMessage({ from: "a@example.com", to: ["b@example.com"], subject: "s", text: "t", inReplyTo: "prev@example.com" }));
    expect([one.inReplyTo, one.references]).toEqual(["prev@example.com", ["prev@example.com"]]);
    const none = buildMessage({ from: "a@example.com", to: ["b@example.com"], subject: "s", text: "t" });
    expect(none).not.toMatch(/In-Reply-To|References/);
  });
});

describe("Email replies in a thread", () => {
  test("Resend sends them as headers", async () => {
    const { runtime, sent } = rt(`tool Mail : Email(Env.KEY, from: "help@example.com")\n${REPLY}`);
    await runtime.run("Reply", { to: "ada@example.com" });
    expect(sent[0]!.body.headers).toEqual(THREAD);
  });

  test("Postmark sends them as Headers", async () => {
    const { runtime, sent } = rt(`tool Mail : Email(Env.KEY, via: "postmark", from: "help@example.com")\n${REPLY}`, () => Response.json({ MessageID: "pm_1" }));
    await runtime.run("Reply", { to: "ada@example.com" });
    expect(sent[0]!.body.Headers).toEqual([{ Name: "In-Reply-To", Value: THREAD["In-Reply-To"] }, { Name: "References", Value: THREAD.References }]);
  });

  test("SendGrid sends them as headers", async () => {
    const { runtime, sent } = rt(`tool Mail : Email(Env.KEY, via: "sendgrid", from: "help@example.com")\n${REPLY}`, () => new Response(null, { status: 202 }));
    await runtime.run("Reply", { to: "ada@example.com" });
    expect(sent[0]!.body.headers).toEqual(THREAD);
  });

  test("Mailgun sends them as h: fields", async () => {
    const { runtime, sent } = rt(`tool Mail : Email(Env.KEY, via: "mailgun", domain: "mg.example.com", from: "help@example.com")\n${REPLY}`);
    await runtime.run("Reply", { to: "ada@example.com" });
    expect(sent[0]!.body).toEqual(expect.arrayContaining([["h:In-Reply-To", THREAD["In-Reply-To"]], ["h:References", THREAD.References]]));
  });

  test("Cloudflare sends them as headers", async () => {
    const { runtime, sent } = rt(`tool Mail : Email(Env.KEY, via: "cloudflare", account: Env.ACCOUNT, from: "help@example.com")\n${REPLY}`, () => Response.json({ success: true, result: { delivered: ["ada@example.com"] } }));
    await runtime.run("Reply", { to: "ada@example.com" });
    expect(sent[0]!.body.headers).toEqual(THREAD);
  });

  test("the Gmail API sends them in the message", async () => {
    const { runtime, sent } = rt(`tool Mail : Email(Env.KEY, via: "gmail", clientId: Env.CLIENT, clientSecret: "shh", user: "help@example.com")\n${REPLY}`, (s) =>
      s.url.includes("oauth2") ? Response.json({ access_token: "t", expires_in: 3600 }) : Response.json({ id: "g1" }),
    );
    await runtime.run("Reply", { to: "ada@example.com" });
    const mime = parseMessage(Buffer.from(sent.find((s) => s.url.endsWith("/messages/send"))!.body.raw, "base64url"));
    expect(mime.inReplyTo).toBe("orig-3@mail.example.com");
    expect(mime.references).toEqual(["orig-1@mail.example.com", "orig-2@mail.example.com", "orig-3@mail.example.com"]);
  });

  test("an in_reply_to alone starts References with it", async () => {
    const { runtime, sent } = rt(`tool Mail : Email(Env.KEY, from: "help@example.com")\n${IN_REPLY_ONLY}`);
    await runtime.run("Reply", { to: "ada@example.com" });
    expect(sent[0]!.body.headers).toEqual({ "In-Reply-To": "<orig-3@mail.example.com>", References: "<orig-3@mail.example.com>" });
  });

  test("a mail without them sets no headers, and an empty id counts as none", async () => {
    const a = rt(`tool Mail : Email(Env.KEY, from: "help@example.com")\n${PLAIN}`);
    await a.runtime.run("Reply", { to: "ada@example.com" });
    expect(a.sent[0]!.body.headers).toBeUndefined();
    const b = rt(`tool Mail : Email(Env.KEY, via: "postmark", from: "help@example.com")
pipeline Reply(to: String) -> Result:
  to |> Mail.send(to: to, subject: "Re: x", body: "y", in_reply_to: "", references: "")`, () => Response.json({ MessageID: "pm_1" }));
    await b.runtime.run("Reply", { to: "ada@example.com" });
    expect(b.sent[0]!.body.Headers).toBeUndefined();
  });

  test("references can be a list", async () => {
    const { runtime, sent } = rt(`tool Mail : Email(Env.KEY, from: "help@example.com")
pipeline Reply(to: String, refs: Array<String>) -> Result:
  to |> Mail.send(to: to, subject: "Re: x", body: "y", in_reply_to: "c@x.com", references: refs)`);
    await runtime.run("Reply", { to: "ada@example.com", refs: ["a@x.com", "b@x.com"] });
    expect(sent[0]!.body.headers).toEqual({ "In-Reply-To": "<c@x.com>", References: "<a@x.com> <b@x.com> <c@x.com>" });
  });

  test("Outlook can't, and says so instead of sending the reply unthreaded", async () => {
    const outlook = `tool Mail : Email(Env.KEY, via: "outlook", tenant: Env.TENANT, clientId: Env.CLIENT, user: "support@contoso.example")`;
    const threaded = rt(`${outlook}\n${REPLY}`);
    await expect(threaded.runtime.run("Reply", { to: "ada@example.com" })).rejects.toThrow(/Outlook can't set In-Reply-To or References/);
    expect(threaded.sent).toEqual([]);
    // A message that isn't a reply is sent as before.
    const plain = rt(`${outlook}\n${PLAIN}`, (s) => (s.url.includes("login.microsoftonline") ? Response.json({ access_token: "t", expires_in: 3600 }) : new Response(null, { status: 202 })));
    await plain.runtime.run("Reply", { to: "ada@example.com" });
    expect(plain.sent.some((s) => s.url.endsWith("/sendMail"))).toBe(true);
  });

  test("a message read gives its references, to pass on when replying", async () => {
    const raw = ["From: Ada <ada@example.com>", "To: help@example.com", "Subject: Invite", "Message-ID: <orig-3@mail.example.com>", "References: <orig-1@mail.example.com> <orig-2@mail.example.com>", "", "Hi"].join("\r\n");
    const { mailFromRaw } = await import("../src/runtime/mail/provider");
    expect(mailFromRaw(Buffer.from(raw))).toMatchObject({ messageId: "orig-3@mail.example.com", references: ["orig-1@mail.example.com", "orig-2@mail.example.com"] });
  });
});
