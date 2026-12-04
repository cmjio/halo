import { describe, expect, test } from "bun:test";
import { parse } from "../src/parser/index";
import { TOOL_PROVIDERS } from "../src/parser/builtins";
import { validate, type ValidateOptions } from "../src/parser/validate";
import type { PinnedPipeline, RemotePin, RemotesLock } from "../src/remote/types";

const plan = { effects: [], maxCost: 0, costBasis: "plan-worst-case" as const, pauses: false };
const pipeline = (params: Array<[string, string]>): PinnedPipeline => ({ params: params.map(([name, type]) => ({ name, type })), plan, contract: "sha256:c", effectsDigest: "sha256:e" });
const pin = (pipelines: Record<string, PinnedPipeline>, instance = "finance"): RemotePin => ({ url: "https://finance.example", instance, digest: "sha256:m", pipelines, lockedAt: "2026-12-03T00:00:00Z" });

const PINNED = pin({
  ReconcileLedger: pipeline([["month", "String"], ["strict", "Boolean?"]]),
  Lookup: pipeline([["id", "String"]]),
  Ping: pipeline([]),
  Transfer: pipeline([["from", "String"], ["to", "String"]]),
});

const remotes = (pins: RemotesLock = { finance: PINNED }, names = ["finance", "legal"]): ValidateOptions => ({ remotes: { names, environments: ["prod", "staging"], pins } });

const check = (src: string, options: ValidateOptions = remotes()) => validate(parse(src), options);
const messages = (src: string, options?: ValidateOptions) => check(src, options).map((d) => `${d.severity}: ${d.message}`);
const errors = (src: string, options?: ValidateOptions) => check(src, options).filter((d) => d.severity === "error").map((d) => d.message);

const program = (call: string, tool = `tool Finance : Halo(remote: "finance")`) => `${tool}

pipeline Close(month: String) -> Result:
  month
    |> ${call}
`;

describe("Halo(...) settings", () => {
  test("Halo is a built-in provider", () => {
    expect(TOOL_PROVIDERS).toContain("Halo");
    expect(messages(program("Finance.Lookup(id: month)"))).toEqual([]);
  });

  test("exactly one of url: and remote:", () => {
    expect(errors(program("Finance.Ping()", `tool Finance : Halo()`))[0]).toContain("Halo needs an instance");
    expect(errors(program("Finance.Ping()", `tool Finance : Halo(remote: "finance", url: "https://finance.example")`))[0]).toContain("url: or remote:, not both");
    expect(errors(program("Finance.Ping()", `tool Finance : Halo("https://finance.example", url: "https://finance.example")`))[0]).toContain("its address once");
    // A first positional string is the address.
    expect(errors(program("Finance.Ping()", `tool Finance : Halo("https://finance.example")`))).toEqual([]);
  });

  test("an unknown setting is an error, with a did-you-mean", () => {
    const errs = errors(program("Finance.Ping()", `tool Finance : Halo(remote: "finance", pipelnes: ["Ping"], mxCost: 1, timeout: 5)`));
    expect(errs.find((e) => e.includes("pipelnes"))).toContain("did you mean pipelines?");
    expect(errs.find((e) => e.includes("mxCost"))).toContain("did you mean maxCost?");
    expect(errs.find((e) => e.includes('"timeout"'))).toContain("it has url, remote, apiKey, pipelines, maxCost, timeout_ms");
  });

  test("settings have the right types", () => {
    const bad = (settings: string) => errors(program("Finance.Ping()", `tool Finance : Halo(remote: "finance", ${settings})`));
    expect(bad(`pipelines: [1]`)[0]).toContain("pipelines: lists pipeline names in quotes");
    expect(bad(`pipelines: "Ping"`)).toEqual([]);
    expect(bad(`maxCost: "cheap"`)[0]).toContain("maxCost: must be a number of US dollars");
    // Zero is meaningful for these two: accept only free pipelines, and pause this run at once.
    expect(bad(`maxCost: 0`)).toEqual([]);
    expect(bad(`hold_ms: 0`)).toEqual([]);
    expect(bad(`timeout_ms: 0`)[0]).toContain("timeout_ms: must be more than 0");
    expect(bad(`timeout_ms: -5`)[0]).toContain("timeout_ms: must be more than 0");
    expect(bad(`max_ms: "soon"`)[0]).toContain("max_ms: must be a number of milliseconds");

    expect(bad(`poll_ms: 250, hold_ms: 1000, max_ms: 60000, timeout_ms: 5000, maxCost: 0.5`)).toEqual([]);
    expect(bad(`pin: "yes"`)[0]).toContain("pin: must be true or false");
    expect(bad(`insecure: 1`)[0]).toContain("insecure: must be true or false");
    expect(bad(`apiKey: 5`)[0]).toContain("apiKey: is a token");
    expect(bad(`apiKey: Env.FINANCE_TOKEN`)).toEqual([]);
  });

  test("a literal url must be https (or this machine), and Env.NAME is fine", () => {
    const url = (u: string) => errors(program("Finance.Ping()", `tool Finance : Halo(url: ${u})`, ));
    expect(url(`"ftp://finance.example"`)[0]).toContain("must be an address starting with https://");
    expect(url(`"finance.example"`)[0]).toContain("must be an address starting with https://");
    expect(url(`"http://finance.example"`)[0]).toContain("plain http");
    expect(url(`"https://finance.example"`)).toEqual([]);
    expect(url(`"http://127.0.0.1:8080"`)).toEqual([]);
    expect(url(`"http://localhost:8080"`)).toEqual([]);
    expect(url(`Env.FINANCE_URL`)).toEqual([]);
    expect(errors(program("Finance.Ping()", `tool Finance : Halo(url: "http://finance.example", insecure: true)`))).toEqual([]);
  });
});

describe("names and pins", () => {
  test("remote: names a halo.json remote, with a did-you-mean", () => {
    const typo = errors(program("Finance.Ping()", `tool Finance : Halo(remote: "finace")`));
    expect(typo[0]).toContain(`remote "finace" isn't in halo.json remotes; did you mean finance?`);
    const other = errors(program("Finance.Ping()", `tool Finance : Halo(remote: "treasury")`));
    expect(other[0]).toContain("(it has finance, legal)");
    const none = errors(program("Finance.Ping()", `tool Finance : Halo(remote: "treasury")`), remotes({}, []));
    expect(none[0]).toContain("halo remote add treasury");
    expect(errors(program("Finance.Ping()", `tool Finance : Halo(remote: finance)`))[0]).toContain("remote: is a name in quotes");
  });

  test("a remote with no pin is a warning that says to run halo remote lock", () => {
    const unpinned = check(program("Finance.Ping()", `tool Finance : Halo(remote: "legal")`));
    expect(unpinned.map((d) => d.severity)).toEqual(["warning"]);
    expect(unpinned[0]!.message).toContain("legal isn't pinned: run `halo remote lock`");
    // Also for an address written in the file.
    const byUrl = check(program("Finance.Ping()", `tool Finance : Halo(url: "https://Legal.example/")`));
    expect(byUrl[0]!.message).toContain("https://legal.example isn't pinned");
    // pin: false has nothing to pin; an address from the environment can't be known here.
    expect(check(program("Finance.Ping()", `tool Finance : Halo(remote: "legal", pin: false)`))).toEqual([]);
    expect(check(program("Finance.Ping()", `tool Finance : Halo(url: Env.LEGAL_URL)`))).toEqual([]);
  });

  test("without the project's remotes (an editor, a playground) nothing is checked against them", () => {
    expect(check(program("Finance.Nothing(x: 1)", `tool Finance : Halo(remote: "legal")`), {})).toEqual([]);
  });

  test("a pipelines: name the pin doesn't have is a warning", () => {
    const d = check(program("Finance.Ping()", `tool Finance : Halo(remote: "finance", pipelines: ["Ping", "Gone"])`));
    expect(d.map((x) => [x.severity, x.message])).toEqual([["warning", expect.stringContaining("pipelines: names Gone, which finance doesn't offer (pinned: ReconcileLedger, Lookup, Ping, Transfer)")]]);
  });
});

describe("calls to a remote pipeline", () => {
  test("a method the pin doesn't list is an error that lists the pipelines", () => {
    const [e] = errors(program("Finance.ReconcilLedger(month: month)"));
    expect(e).toContain("Finance.ReconcilLedger isn't a pipeline Finance can call");
    expect(e).toContain("did you mean ReconcileLedger?");
    const [far] = errors(program("Finance.Approve()"));
    expect(far).toContain("ReconcileLedger, Lookup, Ping, Transfer");
  });

  test("the pipelines: filter narrows what can be called, and the error says so", () => {
    const tool = `tool Finance : Halo(remote: "finance", pipelines: ["Lookup"])`;
    expect(errors(program("Finance.Lookup(id: month)", tool))).toEqual([]);
    const [e] = errors(program("Finance.ReconcileLedger(month: month)", tool));
    expect(e).toContain("Finance.ReconcileLedger isn't a pipeline Finance can call");
    expect(e).toContain("from pipelines: Lookup");
  });

  test("arguments are checked against the pin: unknown name, too many, missing", () => {
    expect(errors(program("Finance.Lookup(ident: month)"))).toEqual([expect.stringContaining(`Finance.Lookup has no parameter "ident": Finance.Lookup(id: String)`)]);
    expect(errors(program("Finance.Lookup(month, month)"))[0]).toContain("Finance.Lookup takes 1 argument, but 2 are given");
    expect(errors(program("Finance.Transfer(from: month)"))[0]).toContain(`Finance.Transfer(...) needs "to": Finance.Transfer(from: String, to: String)`);
    expect(errors(program("Finance.Transfer(month)"))[0]).toContain(`needs "to"`);
    expect(errors(program("Finance.Ping(x: 1)"))[0]).toContain(`Finance.Ping has no parameter "x"`);
  });

  test("the first parameter may be left to the value flowing in, and a T? parameter may be left out", () => {
    expect(errors(program("Finance.Lookup()"))).toEqual([]);
    expect(errors(program("Finance.ReconcileLedger()"))).toEqual([]);
    expect(errors(program("Finance.ReconcileLedger(strict: true)"))).toEqual([]);
    expect(errors(program("Finance.ReconcileLedger(month)"))).toEqual([]);
    expect(errors(program("Finance.Transfer(to: month)"))).toEqual([]);
    expect(errors(program("Finance.ReconcileLedger(month: month, strict: false)"))).toEqual([]);
    expect(errors(program("Finance.Ping()"))).toEqual([]);
  });

  test("a call to a remote with no pin, or with pin: false, has nothing to be checked against", () => {
    expect(errors(program("Finance.Anything(x: 1)", `tool Finance : Halo(remote: "legal")`))).toEqual([]);
    expect(errors(program("Finance.Anything(x: 1)", `tool Finance : Halo(remote: "finance", pin: false)`))).toEqual([]);
  });
});
