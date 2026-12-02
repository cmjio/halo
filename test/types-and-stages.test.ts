import { test, expect, describe, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, validate } from "../src/parser/index";
import { specialize } from "../src/parser/specialize";
import { parseTypeExpr, formatTypeExpr } from "../src/parser/type-expr";
import { checkLinked, entryPipelines, link } from "../src/linker/index";
import { HaloError, HaloRuntime, SchemaValidationError, useTool, type MockRequest, type RuntimeConfig, type RuntimeEvent } from "../src/runtime/runtime";
import { plan } from "../src/plan";
import { checkFence } from "../src/fence";
import { haloTypeToJsonSchema } from "../src/serve/mcp-server";

const tmp = mkdtempSync(join(tmpdir(), "halo-types-stages-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function rt(src: string, mocks: Record<string, unknown> = {}, config: RuntimeConfig = {}) {
  const ast = parse(src);
  expect(ast.errors).toEqual([]);
  return new HaloRuntime({ env: {}, vectorPath: ":memory:", checkpointDir: tmp, logger: { log() {}, warn() {} }, ...config }).load(ast).mockAll(mocks);
}

const diags = (src: string) => validate(parse(src)).map((d) => `${d.severity}: ${d.message}`);
const errorsOf = (src: string) => diags(src).filter((m) => m.startsWith("error"));
const warningsOf = (src: string) => diags(src).filter((m) => m.startsWith("warning"));

/** A pipeline whose agent answers `answer`, checked against `type`. */
const returns = (type: string, answer: unknown, schemas = "") =>
  rt(`${schemas}\nagent A [openai/gpt-4o]\npipeline P(x: String) -> ${type}:\n  x |> A.go()`, { "A.go": answer });

const problem = async (type: string, answer: unknown, schemas = "") => {
  try {
    await returns(type, answer, schemas).run("P", { x: "t" });
  } catch (err) {
    expect(err).toBeInstanceOf(SchemaValidationError);
    return (err as SchemaValidationError).detail;
  }
  throw new Error("expected the answer to be refused");
};

describe("written types", () => {
  test("read back as written: optional, literals, unions, generics", () => {
    expect(formatTypeExpr(parseTypeExpr('"low" | "high"?'))).toBe('"low" | "high"?');
    expect(parseTypeExpr("Array<String?>").terms[0]).toMatchObject({ kind: "named", name: "Array", args: [{ optional: true }] });
    expect(parseTypeExpr('Map<String, "a" | "b">').terms[0]).toMatchObject({ name: "Map", args: [{ terms: [{ name: "String" }] }, { terms: [{ value: "a" }, { value: "b" }] }] });
    // Text it can't read is one name, which the validator reports.
    expect(parseTypeExpr("Array<").terms).toEqual([{ kind: "named", name: "Array<", args: [] }]);
  });

  test("the parser keeps them in schemas, parameters and return types, and `schema X = type` names one", () => {
    const ast = parse(`
      schema Severity = "low" | "high"
      schema F { id: String, note: String?, sev: Severity, tags: Array<"a" | "b">? }
      agent A [openai/gpt-4o]
      policy P : MaxSpend(1)
      pipeline Q(a: String, b: Image?) -> Severity? requires P:
        a |> A.go()`);
    expect(ast.errors).toEqual([]);
    expect(ast.schemas[0]).toMatchObject({ name: "Severity", fields: [], alias: '"low" | "high"' });
    expect(ast.schemas[1]!.fields.map((f) => f.type)).toEqual(["String", "String?", "Severity", 'Array<"a" | "b">?']);
    expect(ast.pipelines[0]).toMatchObject({ returnType: "Severity?", requires: ["P"] });
    expect(ast.pipelines[0]!.params.map((p) => p.type)).toEqual(["String", "Image?"]);
  });

  test("a | needs a space after it, and a bare | in a pipeline is still explained", () => {
    expect(parse(`schema S { a: "x" | "y" }`).errors).toEqual([]);
    expect(parse(`schema S { a: "x"|"y" }`).errors[0]).toContain("put a space after the |");
  });
});

describe("optional fields", () => {
  const schemas = `schema Finding { id: String, file: String?, line: Integer? }`;

  test("may be missing or null; a present one still has to fit", async () => {
    expect((await returns("Finding", { id: "a" }, schemas).run("P", { x: "t" })).output).toEqual({ id: "a" });
    expect((await returns("Finding", { id: "a", file: null, line: null }, schemas).run("P", { x: "t" })).output).toEqual({ id: "a", file: null, line: null });
    expect(await problem("Finding", { id: "a", line: "ten" }, schemas)).toBe("line should be an Integer, got a string (\"ten\")");
  });

  test("a required field is still required", async () => {
    expect(await problem("Finding", { file: "a.ts" }, schemas)).toBe('missing field "id"');
  });

  test("a return type that is optional lets the pipeline return nothing", async () => {
    expect((await returns("Finding?", null, schemas).run("P", { x: "t" })).output).toBeNull();
    expect(await problem("Finding?", { file: "x" }, schemas)).toBe('missing field "id"');
  });

  test("a parameter written T? may be left out: it reads as null, not as its own name", async () => {
    const r = rt(`pipeline P(a: String, b: String?) -> Result:\n  a |> System.Value(b)`);
    expect((await r.run("P", { a: "x" })).output).toBeNull();
    expect((await r.run("P", { a: "x", b: "given" })).output).toBe("given");
  });

  test("calling a pipeline without an optional parameter is not a warning; without a required one is", () => {
    const src = (p: string) => `agent A [openai/gpt-4o]\npipeline Q(a: String, b: ${p}):\n  a |> A.go()\npipeline P(x: String):\n  x |> Q(x)`;
    expect(warningsOf(src("String?"))).toEqual([]);
    expect(warningsOf(src("String"))[0]).toContain('is called without "b"');
  });

  test("the MCP input schema leaves an optional parameter out of required", () => {
    expect(haloTypeToJsonSchema("String?")).toEqual({ type: "string" });
  });
});

describe("enums", () => {
  const sev = `schema Severity = "low" | "medium" | "high"\nschema Finding { id: String, severity: Severity, kind: "bug" | "risk" }`;

  test("a field takes one of its strings, and the message lists them", async () => {
    expect((await returns("Finding", { id: "a", severity: "low", kind: "bug" }, sev).run("P", { x: "t" })).status).toBe("completed");
    expect(await problem("Finding", { id: "a", severity: "urgent", kind: "bug" }, sev)).toBe('severity should be one of "low", "medium", "high", got "urgent"');
    expect(await problem("Finding", { id: "a", severity: "low", kind: "nit" }, sev)).toBe('kind should be one of "bug", "risk", got "nit"');
  });

  test("a near miss in case or spacing is named", async () => {
    expect(await problem("Finding", { id: "a", severity: "High", kind: "bug" }, sev)).toContain('(did you mean "high"?)');
  });

  test("a name for an enum can be the return type, and a plain-text answer is read as it", async () => {
    for (const answer of ["high", '"high"', "  high\n"]) {
      expect((await returns("Severity", answer, sev).run("P", { x: "t" })).output).toBe("high");
    }
    expect(await problem("Severity", "High", sev)).toContain('should be one of "low", "medium", "high"');
  });

  test("inside a list", async () => {
    expect((await returns('Array<"a" | "b">', ["a", "b"]).run("P", { x: "t" })).status).toBe("completed");
    expect(await problem('Array<"a" | "b">', ["a", "c"])).toContain('output[1] should be one of "a", "b"');
  });

  test("the validator checks a string passed to a parameter that takes one", () => {
    const src = (arg: string) => `${sev}\nagent A [openai/gpt-4o]\npipeline Q(s: Severity):\n  s |> A.go()\npipeline P(x: String):\n  x |> Q(${arg})`;
    expect(errorsOf(src('"low"'))).toEqual([]);
    expect(errorsOf(src('"urgent"'))[0]).toContain('passes "urgent" to "s", which takes one of "low", "medium", "high"');
  });

  test("the MCP schema is an enum", () => {
    expect(haloTypeToJsonSchema('"a" | "b"')).toEqual({ type: "string", enum: ["a", "b"] });
    expect(haloTypeToJsonSchema('Array<"a" | "b">')).toEqual({ type: "array", items: { type: "string", enum: ["a", "b"] } });
  });
});

describe("unions", () => {
  const verdict = `
    schema Approved { kind: "approved", notes: String? }
    schema Rejected { kind: "rejected", reason: String }
    schema Verdict = Approved | Rejected`;

  test("the tag says which member a value is, so the error is about that member", async () => {
    expect((await returns("Verdict", { kind: "approved" }, verdict).run("P", { x: "t" })).output).toEqual({ kind: "approved" });
    expect((await returns("Verdict", { kind: "rejected", reason: "no" }, verdict).run("P", { x: "t" })).status).toBe("completed");
    expect(await problem("Verdict", { kind: "rejected" }, verdict)).toBe('missing field "reason"');
    expect(await problem("Verdict", { kind: "maybe" }, verdict)).toBe('output should be Approved or Rejected (kind: "approved" | "rejected"), got kind "maybe"');
    expect(await problem("Verdict", { reason: "x" }, verdict)).toContain("got kind missing");
  });

  test("a union can be written where a type goes, and as a field, a list item, or optional", async () => {
    expect((await returns("Approved | Rejected", '{"kind":"approved"}', verdict).run("P", { x: "t" })).output).toEqual({ kind: "approved" });
    const inList = `${verdict}\nschema Batch { items: Array<Verdict>, one: Verdict? }`;
    expect((await returns("Batch", { items: [{ kind: "approved" }, { kind: "rejected", reason: "x" }] }, inList).run("P", { x: "t" })).status).toBe("completed");
    expect(await problem("Batch", { items: [{ kind: "approved" }, { kind: "rejected" }] }, inList)).toBe('missing field "items[1].reason"');
  });

  test("unions of plain types read the answer as each", async () => {
    expect((await returns("Integer | String", "42").run("P", { x: "t" })).output).toBe(42);
    expect((await returns("Integer | String", "forty-two").run("P", { x: "t" })).output).toBe("forty-two");
    expect(await problem("Integer | Boolean", "maybe")).toBe('output should be Integer or Boolean, got a string ("maybe")');
  });

  test("schemas that can't be told apart are an error that says how to fix it", () => {
    const src = `schema A { x: String }\nschema B { y: String }\nschema U = A | B`;
    expect(errorsOf(src)[0]).toContain("A | B can't be told apart. Give each a field of the same name that holds a different fixed string");
    expect(errorsOf(verdict)).toEqual([]);
    // Two members with the same tag can't be told apart either.
    expect(errorsOf(`schema A { k: "x" }\nschema B { k: "x" }\nschema U = A | B`)[0]).toContain("can't be told apart");
  });

  test("a name defined in terms of itself is an error", () => {
    expect(errorsOf(`schema A = B | String\nschema B = A | Integer`)[0]).toContain("defined in terms of itself (A -> B -> A)");
  });

  test("the MCP schema is anyOf", () => {
    expect(haloTypeToJsonSchema("String | Integer")).toEqual({ anyOf: [{ type: "string" }, { type: "integer" }] });
  });

  test("a quoted string in a type isn't a name: linking leaves it alone", () => {
    const l = link("/p/main.halo", {
      readFile: (p) => ({ "/p/main.halo": `use "./lib.halo" { Triage, Kind }`, "/p/lib.halo": `agent Triage [openai/gpt-4o]\nschema Kind = "Triage" | "other"` })[p],
    });
    expect(l.program.schemas.find((s) => s.name.endsWith("Kind"))!.alias).toBe('"Triage" | "other"');
  });
});

describe("@correct on a schema miss", () => {
  const src = (n: number) => `
    schema Severity = "low" | "high"
    @correct(${n})
    agent A [openai/gpt-4o]
    pipeline P(x: String) -> Severity:
      x |> A.go()`;

  test("shows the agent how its answer missed the type and asks again", async () => {
    const prompts: string[] = [];
    const events: RuntimeEvent[] = [];
    const answers = ["urgent", "high"];
    const r = rt(src(1), { "A.go": (req: MockRequest) => (prompts.push(req.prompt!), answers.shift()) }, { onEvent: (e) => e.type === "correction" && events.push(e) });
    const result = await r.run("P", { x: "t" });
    expect(result.output).toBe("high");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('should be one of "low", "high", got "urgent"');
    expect(prompts[1]).toContain("Previous answer:\nurgent");
    expect(events).toHaveLength(1);
  });

  test("gives up after n tries with the usual error", async () => {
    let calls = 0;
    const r = rt(src(1), { "A.go": () => (calls++, "urgent") });
    await expect(r.run("P", { x: "t" })).rejects.toBeInstanceOf(SchemaValidationError);
    expect(calls).toBe(2);
  });

  test("without @correct nothing changes: one call, the pipeline's error", async () => {
    let calls = 0;
    const r = rt(src(0).replace("@correct(0)", ""), { "A.go": () => (calls++, "urgent") });
    await expect(r.run("P", { x: "t" })).rejects.toBeInstanceOf(SchemaValidationError);
    expect(calls).toBe(1);
  });
});

describe("agent parameters", () => {
  const program = `
    schema Verdict { ok: Boolean }
    agent Skeptic [openai/gpt-4o]
    agent Lawyer [anthropic/claude-haiku-4-5]
    pipeline Review(text: String, who: Agent) -> Verdict:
      text
        |> who.review("Is this fine?") as v
        |? (context.data.who.review != null)
    pipeline Weekly(text: String):
      text
        |* { Review(text, who: Skeptic) as a, Review(text, who: Lawyer) as b } as both`;

  test("one copy per agent it is called with, with the agent written in", () => {
    const { program: p, problems } = specialize(parse(program));
    expect(problems).toEqual([]);
    expect(p.pipelines.map((x) => x.name)).toEqual(["Review", "Weekly", "Review[who=Skeptic]", "Review[who=Lawyer]"]);
    const copy = p.pipelines.find((x) => x.name === "Review[who=Skeptic]")!;
    expect(copy.params.map((x) => x.name)).toEqual(["text"]);
    expect(copy.pipeline.map((s) => (s.kind === "call" ? s.callee : s.kind === "gate" ? s.condition : s.kind))).toEqual(["expression", "Skeptic", "context.data.Skeptic.review != null"]);
    // Results of the call are still stored where it was written.
    const weekly = p.pipelines.find((x) => x.name === "Weekly")!.pipeline[1]!;
    expect(weekly.kind === "fanout" && weekly.stages.map((c) => [c.callee, c.alias, c.args])).toEqual([["Review[who=Skeptic]", "Review", ["text"]], ["Review[who=Lawyer]", "Review", ["text"]]]);
  });

  test("it is idempotent, and a program with no templates comes back as it was", () => {
    const once = specialize(parse(program)).program;
    expect(specialize(once).program).toBe(once);
    const plain = parse(`agent A [openai/gpt-4o]\npipeline P(x: String):\n  x |> A.go()`);
    expect(specialize(plain).program).toBe(plain);
  });

  test("the validator checks each copy, and nothing is reported for a good program", () => {
    expect(diags(program)).toEqual([]);
  });

  test("runs each copy with its own agent: mocks use the agent's name", async () => {
    const seen: string[] = [];
    const r = rt(program, {
      "Skeptic.review": (req: MockRequest) => (seen.push(`Skeptic:${req.model}`), { ok: false }),
      "Lawyer.review": (req: MockRequest) => (seen.push(`Lawyer:${req.model}`), { ok: true }),
    });
    const result = await r.run("Weekly", { text: "t" });
    expect(result.status).toBe("completed");
    expect(result.output).toEqual([{ ok: false }, { ok: true }]);
    expect(seen.sort()).toEqual(["Lawyer:anthropic/claude-haiku-4-5", "Skeptic:openai/gpt-4o"]);
    expect(result.context.data.both).toEqual([{ ok: false }, { ok: true }]);
  });

  test("a template passes its agent on to a template it calls", async () => {
    const src = `
      agent Skeptic [openai/gpt-4o]
      pipeline Inner(t: String, a: Agent) -> Result:
        t |> a.look()
      pipeline Outer(t: String, who: Agent) -> Result:
        t |> Inner(t, a: who)
      pipeline Top(t: String):
        t |> Outer(t, who: Skeptic)`;
    expect(diags(src)).toEqual([]);
    const r = rt(src, { "Skeptic.look": "seen" });
    expect((await r.run("Top", { t: "x" })).output).toBe("seen");
  });

  test("positional arguments work, and the copy's other parameters keep their order", async () => {
    const src = `
      agent A [openai/gpt-4o]
      pipeline Q(first: String, who: Agent, second: String) -> Result:
        first |> who.say("{{first}} and {{second}}")
      pipeline Top(t: String):
        t |> Q(t, A, "two")`;
    expect(diags(src)).toEqual([]);
    const prompts: string[] = [];
    const r = rt(src, { "A.say": (req: MockRequest) => (prompts.push(req.prompt!), "ok") });
    await r.run("Top", { t: "one" });
    expect(prompts[0]).toContain("one and two");
  });

  test("a template can't be run itself, and isn't an entry point", async () => {
    const r = rt(program, { "Skeptic.review": { ok: true } });
    await expect(r.run("Review", { text: "x" })).rejects.toThrow("takes an agent (who)");
    const names = entryPipelines(specialize(parse(program)).program).map((p) => p.name);
    expect(names).toEqual(["Weekly"]);
  });

  test("a call with something other than an agent, or no agent, is an error that says so", () => {
    const base = `agent A [openai/gpt-4o]\npipeline Q(t: String, who: Agent) -> Result:\n  t |> who.go()\n`;
    expect(errorsOf(`${base}pipeline P(t: String):\n  t |> Q(t, who: "A")`)[0]).toContain('"who" takes an agent, but got A; name one of the declared agents');
    expect(errorsOf(`${base}pipeline P(t: String):\n  t |> Q(t, who: Nobody)`)[0]).toContain('"who" takes an agent');
    expect(errorsOf(`${base}pipeline P(t: String):\n  t |> Q(t)`)[0]).toContain('needs an agent for "who": Q(..., who: SomeAgent)');
  });

  test("a template nothing calls is a warning: its steps aren't checked", () => {
    expect(warningsOf(`agent A [openai/gpt-4o]\npipeline Q(t: String, who: Agent) -> Result:\n  t |> who.go()`)[0]).toContain("takes an agent (who) and nothing calls it with one");
  });

  test("Agent is only the whole type of a parameter", () => {
    const head = `agent A [openai/gpt-4o]\n`;
    expect(errorsOf(`${head}schema S { a: Agent }`)[0]).toContain("Agent is only the type of a pipeline's parameter");
    expect(errorsOf(`${head}pipeline Q(t: String) -> Agent:\n  t |> A.go()`)[0]).toContain("Agent is only the type of a pipeline's parameter");
    expect(errorsOf(`${head}pipeline Q(t: Array<Agent>):\n  t |> A.go()`)[0]).toContain("Agent can only be a parameter's whole type");
  });

  test("a program's own schema called Agent takes the name over", () => {
    const src = `schema Agent { name: String }\nagent A [openai/gpt-4o]\npipeline Q(t: String, who: Agent):\n  t |> A.go()`;
    expect(errorsOf(src)).toEqual([]);
    expect(specialize(parse(src)).problems).toEqual([]);
  });

  test("linking makes the copies too, with display names", () => {
    const l = link("/p/main.halo", {
      readFile: (p) => ({ "/p/main.halo": `use "./lib.halo" { Review, Skeptic }\npipeline Top(t: String):\n  t |> Review(t, who: Skeptic)`, "/p/lib.halo": `agent Skeptic [openai/gpt-4o]\npipeline Review(t: String, who: Agent) -> Result:\n  t |> who.go()` })[p],
    });
    expect(checkLinked(l)).toEqual([]);
    const copy = l.program.pipelines.find((p) => p.name.includes("[who="))!;
    expect(copy.name).toBe("lib#Review[who=lib#Skeptic]");
    expect(l.names[copy.name]).toBe("Review[who=Skeptic]");
    expect(entryPipelines(l.program).map((p) => p.name)).toEqual(["Top"]);
  });
});

describe("examples/patterns/typed-stages.halo", () => {
  const source = readFileSync(join(import.meta.dir, "../examples/patterns/typed-stages.halo"), "utf8");

  test("runs through every stage: a wrong severity is corrected, both reviewers run, and only Publish writes", async () => {
    const prompts: string[] = [];
    const answers = [{ items: [{ id: "1", severity: "urgent", summary: "s" }] }, { items: [{ id: "1", severity: "high", summary: "s" }] }];
    const posted: unknown[] = [];
    const r = rt(source, {
      "Analyst.investigate": (req: MockRequest) => (prompts.push(req.prompt!), answers.shift()),
      "Skeptic.review": { kind: "approved" },
      "Lawyer.review": { kind: "rejected", reason: "unsourced" },
      "Clerk.file": (req: MockRequest) => (req.step === 1 ? [useTool("Tracker.post", { title: "s" })] : { issues: ["1"] }),
      Tracker: (req: MockRequest) => (posted.push(req.named), { ok: true }),
      Web: { ok: true },
    }, { onInterrupt: () => ({ approved: true }) });
    const result = await r.run("Weekly", { topic: "tide pools" });
    expect(result.status).toBe("completed");
    expect(result.output).toEqual({ issues: ["1"] });
    expect(prompts[1]).toContain('severity should be one of "low", "medium", "high", got "urgent"');
    expect(result.context.data.verdicts).toEqual([{ kind: "approved" }, { kind: "rejected", reason: "unsourced" }]);
    expect(posted).toHaveLength(1);
  });

  test("a reviewer that answers off the Verdict shape is refused, naming the member", async () => {
    const r = rt(source, {
      "Analyst.investigate": { items: [] },
      "Skeptic.review": { kind: "rejected" },
      "Lawyer.review": { kind: "approved" },
    });
    await expect(r.run("Weekly", { topic: "t" })).rejects.toThrow('missing field "reason"');
  });

  test("the plan: research can only read, publish has the one write", () => {
    const r = rt(source);
    const p = plan(parse(source), "Weekly", { providerInfo: (n: string) => r.toolProviderInfo(n) });
    const by = (agent: string) => p.steps.find((s) => s.agent === agent)!.effects.map((e) => `${e.target}:${e.effect}`);
    expect(by("Analyst")).toEqual(["Web.fetch:read"]);
    expect(by("Clerk")).toEqual(["Tracker.post:external"]);
  });
});

describe("requires on a pipeline", () => {
  const workspace = () => {
    const dir = mkdtempSync(join(tmp, "ws-"));
    writeFileSync(join(dir, "notes.md"), "alpha");
    return dir;
  };
  const program = (dir: string, extra = "") => `
    policy ReadOnly : AllowEffects(read)
    tool Files : Workspace("${dir}", write: true)
    agent Clerk [openai/gpt-4o] equips Files
    pipeline Careful(x: String) -> Result requires ReadOnly:
      x |> Clerk.work(tools: [Files])
    pipeline Free(x: String) -> Result:
      x |> Clerk.work(tools: [Files])
    pipeline Wraps(x: String) -> Result requires ReadOnly:
      x |> Free(x)
    ${extra}`;
  const writes = () => {
    const seen: MockRequest[] = [];
    const mock = (req: MockRequest) => {
      seen.push(structuredClone(req));
      return (req.step ?? 1) === 1 ? [useTool("Files.write", { path: "out.md", content: "done" })] : "finished";
    };
    return { seen, mock };
  };

  test("an agent in the pipeline can't use what the policies hide, and an unfenced pipeline still can", async () => {
    const dir = workspace();
    const { seen, mock } = writes();
    const r = rt(program(dir), { "Clerk.work": mock });
    await r.run("Careful", { x: "go" });
    expect(seen[0]!.tools).toContain("Files.read");
    expect(seen[0]!.tools).not.toContain("Files.write");
    expect(existsSync(join(dir, "out.md"))).toBe(false);
    await r.run("Free", { x: "go" });
    expect(existsSync(join(dir, "out.md"))).toBe(true);
  });

  test("it covers the pipelines it calls", async () => {
    const dir = workspace();
    const { seen, mock } = writes();
    await rt(program(dir), { "Clerk.work": mock }).run("Wraps", { x: "go" });
    expect(seen[0]!.tools).not.toContain("Files.write");
    expect(existsSync(join(dir, "out.md"))).toBe(false);
  });

  test("its policies can only add to the agent's own", async () => {
    const dir = workspace();
    const { seen, mock } = writes();
    const src = program(dir).replace("agent Clerk [openai/gpt-4o] equips Files", "policy NoRead : DenyTools(\"Files.read\")\n    agent Clerk [openai/gpt-4o] equips Files requires NoRead");
    await rt(src, { "Clerk.work": mock }).run("Careful", { x: "go" });
    // The agent's own DenyTools hides read, the pipeline's AllowEffects hides write: both hold.
    expect(seen[0]!.tools).not.toContain("Files.read");
    expect(seen[0]!.tools).not.toContain("Files.write");
    expect(seen[0]!.tools).toContain("Files.list");
  });

  test("halo plan shows what the fence leaves: no write in the fenced pipeline, a note saying why", () => {
    const dir = workspace();
    const r = rt(program(dir));
    const ast = parse(program(dir));
    const options = { providerInfo: (p: string) => r.toolProviderInfo(p) };
    const careful = plan(ast, "Careful", options);
    expect(careful.steps[0]!.effects.map((e) => e.effect)).not.toContain("write");
    expect(careful.steps[0]!.notes.join(" ")).toContain("also under ReadOnly");
    expect(plan(ast, "Free", options).steps[0]!.effects.map((e) => e.effect)).toContain("write");
    expect(plan(ast, "Wraps", options).steps.flatMap((s) => s.effects.map((e) => e.effect))).not.toContain("write");
  });

  test("the plan's spend cap counts a fence's MaxSpend", () => {
    const src = `
      policy Cap : MaxSpend(0.5)
      agent A [openai/gpt-4o]
      pipeline P(x: String) -> Result requires Cap:
        x |> A.go()`;
    const p = plan(parse(src), "P", { providerInfo: () => undefined });
    expect(p.cappedAt).toBe(0.5);
    expect(p.spendLimits).toEqual([{ agent: "A", policy: "Cap", limit: 0.5 }]);
  });

  test("the policies have to exist", () => {
    expect(errorsOf(`agent A [openai/gpt-4o]\npipeline P(x: String) requires Nope:\n  x |> A.go()`)[0]).toContain('Pipeline "P" requires undefined policy "Nope"');
  });

  test("what a fenced pipeline returns must be something the runtime checks, once another pipeline calls it", () => {
    const src = (ret: string, schemas = "") => `${schemas}\npolicy G : MaxSpend(1)\nagent A [openai/gpt-4o]\npipeline In(x: String)${ret} requires G:\n  x |> A.go()\npipeline Out(x: String):\n  x |> In(x)`;
    expect(errorsOf(src(""))[0]).toContain("Pipeline \"In\" requires G and is called by another pipeline, so its return type must be one the runtime checks");
    expect(errorsOf(src(" -> Any"))).toHaveLength(1);
    expect(errorsOf(src(" -> Result"))).toHaveLength(1);
    expect(errorsOf(src(" -> Report"))).toHaveLength(1);
    expect(errorsOf(src(" -> Report", "schema Report { a: String }"))).toEqual([]);
    expect(errorsOf(src(' -> "a" | "b"'))).toEqual([]);
    // An entry point that nothing calls is free to say less.
    expect(errorsOf(`policy G : MaxSpend(1)\nagent A [openai/gpt-4o]\npipeline In(x: String) requires G:\n  x |> A.go()`)).toEqual([]);
  });

  test("halo compare's fence notices a variant that drops a pipeline's requires", () => {
    const base = (req: string) => parse(`policy G : Redact(Email)\nagent A [openai/gpt-4o]\npipeline P(x: String) -> Result${req}:\n  x |> A.go()`);
    const options = { providerInfo: () => undefined };
    const r = checkFence(base(" requires G"), base(""), "P", options);
    expect(r.inside).toBe(false);
    expect(r.checks.find((c) => c.rule === "policies")!.detail).toContain("pipeline P no longer requires G");
    expect(checkFence(base(" requires G"), base(" requires G"), "P", options).inside).toBe(true);
  });
});
