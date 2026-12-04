import { describe, expect, test } from "bun:test";
import { parse } from "../src/parser/index";
import { TOOL_PROVIDERS } from "../src/parser/builtins";
import { validate, type ValidateOptions } from "../src/parser/validate";
import type { A2aPin, A2aPins } from "../src/a2a/types";

const pin = (skills: string[] = ["benefits-faq", "leave-balance"]): A2aPin => ({
  url: "https://hr-agents.corp.example",
  interfaceUrl: "https://hr-agents.corp.example/a2a",
  name: "HR Benefits Agent",
  digest: "sha256:card",
  skills: skills.map((id) => ({ id, name: id })),
  protocolVersion: "1.0",
  lockedAt: "2026-12-03T00:00:00Z",
});

const PINS: A2aPins = { "https://hr-agents.corp.example": pin() };
const options = (a2a: A2aPins = PINS): ValidateOptions => ({ remotes: { names: [], environments: [], pins: {}, a2a } });

const check = (src: string, o: ValidateOptions = options()) => validate(parse(src), o);
const messages = (src: string, o?: ValidateOptions) => check(src, o).map((d) => `${d.severity}: ${d.message}`);
const errors = (src: string, o?: ValidateOptions) => check(src, o).filter((d) => d.severity === "error").map((d) => d.message);
const warnings = (src: string, o?: ValidateOptions) => check(src, o).filter((d) => d.severity === "warning").map((d) => d.message);

const GOOD = `url: "https://hr-agents.corp.example", skill: "benefits-faq", effects: "read", maxCost: 0.25, apiKey: Env.HR_AGENT_TOKEN`;
const program = (settings = GOOD, call = "Benefits.ask()") => `tool Benefits : A2A(${settings})

pipeline Ask(question: String) -> Result:
  question
    |> ${call}
`;

describe("A2A(...) declarations", () => {
  test("A2A is a built-in provider, and a complete declaration is clean", () => {
    expect(TOOL_PROVIDERS).toContain("A2A");
    expect(messages(program())).toEqual([]);
    // The address may be the first argument.
    expect(messages(program(`"https://hr-agents.corp.example", effects: "read", maxCost: 0`))).toEqual([]);
  });

  test("effects: is required, and one of read, write, external, wallet in quotes", () => {
    const missing = errors(program(`url: "https://hr-agents.corp.example", maxCost: 1`));
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain("effects: is required");
    expect(missing[0]).toContain("Halo can't see what a remote agent does");
    for (const effects of ["read", "write", "external", "wallet"]) expect(errors(program(`url: "https://hr-agents.corp.example", effects: "${effects}", maxCost: 1`))).toEqual([]);
    expect(errors(program(`url: "https://hr-agents.corp.example", effects: "reed", maxCost: 1`))[0]).toContain('did you mean "read"?');
    expect(errors(program(`url: "https://hr-agents.corp.example", effects: 1, maxCost: 1`))[0]).toContain("effects: is one of");
    // It decides what a policy and the plan see, so it can't come from the environment.
    expect(errors(program(`url: "https://hr-agents.corp.example", effects: Env.EFFECTS, maxCost: 1`))[0]).toContain("not read from the environment");
  });

  test("a missing url: is an error, and so is giving it twice", () => {
    expect(errors(program(`effects: "read", maxCost: 1`))[0]).toContain("A2A needs the agent's address");
    expect(errors(program(`"https://hr-agents.corp.example", url: "https://hr-agents.corp.example", effects: "read", maxCost: 1`))[0]).toContain("its address once");
    expect(errors(program(`"https://a.example", "https://b.example", effects: "read", maxCost: 1`))[0]).toContain("takes one address");
  });

  test("a literal address must be https or loopback, unless insecure: true says the network is trusted", () => {
    const bad = (url: string, extra = "") => errors(program(`url: "${url}", effects: "read", maxCost: 1${extra}`));
    expect(bad("http://hr.corp.example")[0]).toContain("plain http, which would send the token in the clear");
    expect(bad("ftp://hr.corp.example")[0]).toContain("must be an address starting with https://");
    expect(bad("hr.corp.example")[0]).toContain("must be an address starting with https://");
    expect(bad("http://hr.corp.example", ", insecure: true")).toEqual([]);
    for (const loopback of ["http://localhost:8080", "http://127.0.0.1:9000", "http://[::1]:9000"]) expect(bad(loopback)).toEqual([]);
    // An address from the environment can't be known here.
    expect(errors(program(`url: Env.HR_URL, effects: "read", maxCost: 1`))).toEqual([]);
    expect(errors(program(`url: "Env.HR_URL", effects: "read", maxCost: 1`))).toEqual([]);
  });

  test("an unknown setting is an error, with a did-you-mean", () => {
    const errs = errors(program(`${GOOD}, efects: "read", skil: "x", timeout: 5, idempotant: true`));
    expect(errs.find((e) => e.includes('"skil"'))).toContain("did you mean skill?");
    expect(errs.find((e) => e.includes('"idempotant"'))).toContain("did you mean idempotent?");
    expect(errs.find((e) => e.includes('"timeout"'))).toContain("it has url, skill, effects, maxCost, apiKey, pin, timeout_ms");
  });

  test("settings have the right types", () => {
    const bad = (settings: string) => errors(program(`url: "https://hr-agents.corp.example", effects: "read", ${settings}`));
    expect(bad(`maxCost: "cheap"`)[0]).toContain("maxCost: must be a number of US dollars");
    expect(bad(`maxCost: -1`)[0]).toContain("maxCost: must be 0 or more");
    expect(bad(`maxCost: 0`)).toEqual([]);
    expect(bad(`maxCost: 1, hold_ms: 0`)).toEqual([]);
    expect(bad(`maxCost: 1, hold_ms: -5`)[0]).toContain("hold_ms: must be 0 or more");
    expect(bad(`maxCost: 1, timeout_ms: 0`)[0]).toContain("timeout_ms: must be more than 0");
    expect(bad(`maxCost: 1, max_ms: "long"`)[0]).toContain("max_ms: must be a number of milliseconds");
    expect(bad(`maxCost: 1, poll_ms: 0`)[0]).toContain("poll_ms: must be more than 0");
    expect(bad(`maxCost: 1, pin: "yes"`)[0]).toContain("pin: must be true or false");
    expect(bad(`maxCost: 1, idempotent: 1`)[0]).toContain("idempotent: must be true or false");
    expect(bad(`maxCost: 1, insecure: "no"`)[0]).toContain("insecure: must be true or false");
    expect(bad(`maxCost: 1, skill: 5`)[0]).toContain("skill: is the id of one of the agent's skills");
    expect(bad(`maxCost: 1, apiKey: 5`)[0]).toContain("apiKey: is a token");
    // A number read from the environment is fine.
    expect(bad(`maxCost: Env.HR_BUDGET, timeout_ms: Env.T`)).toEqual([]);
  });

  test("a token written in the file is a warning, one read from the environment is not", () => {
    const literal = warnings(program(`url: "https://hr-agents.corp.example", effects: "read", maxCost: 1, apiKey: "sk-live-123"`));
    expect(literal.some((w) => w.includes("apiKey is written in the file; read it from the environment"))).toBe(true);
    expect(warnings(program())).toEqual([]);
  });

  test("a missing maxCost is a warning: the plan can't bound the call's cost", () => {
    const w = warnings(program(`url: "https://hr-agents.corp.example", effects: "read"`));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("the plan can't bound this call's cost: add maxCost:");
    expect(w[0]).toContain("Halo can't enforce it");
    expect(errors(program(`url: "https://hr-agents.corp.example", effects: "read"`))).toEqual([]);
  });
});

describe("the pin", () => {
  test("an agent with no pin is a warning that says to run halo a2a lock", () => {
    const w = warnings(program(), options({}));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("https://hr-agents.corp.example isn't pinned: run `halo a2a lock`");
    // The key is the address as the pin has it: lower-cased, without a trailing slash.
    expect(warnings(program(`url: "https://HR-Agents.corp.example/", effects: "read", maxCost: 1`), options({}))[0]).toContain("https://hr-agents.corp.example isn't pinned");
    expect(warnings(program(`url: "https://HR-Agents.corp.example/", effects: "read", maxCost: 1`))).toEqual([]);
  });

  test("pin: false has nothing to pin, and an address from the environment can't be known here", () => {
    expect(warnings(program(`${GOOD}, pin: false`), options({}))).toEqual([]);
    expect(warnings(program(`url: Env.HR_URL, effects: "read", maxCost: 1`), options({}))).toEqual([]);
  });

  test("a validator that wasn't told about A2A pins says nothing about them", () => {
    expect(warnings(program(), { remotes: { names: [], pins: {} } })).toEqual([]);
    expect(warnings(program(), {})).toEqual([]);
  });

  test("a skill the pin doesn't list is a warning naming the pinned ones", () => {
    const w = warnings(program(GOOD.replace("benefits-faq", "payroll")));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("skill: names payroll, which HR Benefits Agent doesn't list (pinned: benefits-faq, leave-balance)");
    // A pin that lists no skills (a public card may leave them out) can't say.
    expect(warnings(program(GOOD.replace("benefits-faq", "payroll")), options({ "https://hr-agents.corp.example": pin([]) }))).toEqual([]);
  });
});

describe("calls", () => {
  test("ask and send are the methods", () => {
    expect(errors(program(GOOD, "Benefits.ask()"))).toEqual([]);
    expect(errors(program(GOOD, "Benefits.send()"))).toEqual([]);
    expect(errors(program(GOOD, `Benefits.ask("What is the deductible?", skill: "benefits-faq", context: "c1", data: { a: 1 })`))).toEqual([]);
    const e = errors(program(GOOD, "Benefits.asc()"));
    expect(e[0]).toContain("Benefits is an A2A agent, which has ask and send (the same method), not asc; did you mean ask?");
    expect(errors(program(GOOD, "Benefits.Lookup(id: 1)"))[0]).toContain("not Lookup");
  });

  test("arguments the method doesn't take are errors", () => {
    expect(errors(program(GOOD, `Benefits.ask(question: "x")`))[0]).toContain('Benefits.ask has no argument "question" (it takes message, data, skill, context)');
    expect(errors(program(GOOD, `Benefits.ask("a", "b")`))[0]).toContain("takes the message as its one positional argument");
  });
});
