/**
 * Agent parameters. A pipeline can take an agent as an argument:
 *
 *   pipeline Review(findings: Findings, who: Agent) -> Verdict:
 *     findings |> who.review("Approve or reject these.")
 *
 *   pipeline Weekly(topic: String):
 *     topic |> Research(topic) as found
 *           |* { Review(found, who: Skeptic) as a, Review(found, who: Lawyer) as b }
 *
 * The argument must be a declared agent's name (or an `Agent` parameter of the pipeline making the
 * call), so it is known before anything runs. This makes one copy of the pipeline for each distinct
 * agent, named `Review[who=Skeptic]`, with the agent written in place of `who`, and points each
 * call at its copy. Everything after this (the validator, `halo plan`, the fence, policies, mocks:
 * `Skeptic.review`) sees ordinary pipelines and ordinary agents. A pipeline with an `Agent` parameter
 * is only a template: it can't be run itself, and is only checked through its copies.
 *
 * Idempotent: a program whose calls are already rewritten comes back unchanged.
 */

import type { Arg, CallStage, CondExpr, Loc, ParseResult, PipelineDeclaration, PipelineStage, Value } from "./types.js";
import { render } from "./index.js";

/** The type name of a parameter that takes an agent. */
export const AGENT_TYPE = "Agent";

export interface SpecializeProblem {
  message: string;
  loc?: Loc;
}

/** The parameters of a pipeline that take an agent. */
export const agentParams = (p: PipelineDeclaration): string[] => p.params.filter((x) => x.type.trim() === AGENT_TYPE).map((x) => x.name);

/** Whether a pipeline is a template (it takes an agent), not something that can run. */
export const isTemplate = (p: PipelineDeclaration): boolean => p.params.some((x) => x.type.trim() === AGENT_TYPE);

/** Replaces each agent parameter by the agent it stands for. */
type Bindings = ReadonlyMap<string, string>;

export function specialize(ast: ParseResult): { program: ParseResult; problems: SpecializeProblem[] } {
  // A program's own schema called Agent takes the name over, as it does for the built-in file types.
  if (ast.schemas.some((s) => s.name === AGENT_TYPE)) return { program: ast, problems: [] };
  const templates = new Map(ast.pipelines.filter(isTemplate).map((p) => [p.name, p]));
  if (!templates.size) return { program: ast, problems: [] };
  return new Specializer(ast, templates).run();
}

class Specializer {
  private agents: Set<string>;
  private problems: SpecializeProblem[] = [];
  /** Copies made, by name. A copy is entered before its body is rewritten, so a template that calls itself stops. */
  private copies = new Map<string, PipelineDeclaration>();
  private names: Record<string, string> = {};

  constructor(private ast: ParseResult, private templates: Map<string, PipelineDeclaration>) {
    this.agents = new Set(ast.agents.map((a) => a.name));
  }

  run(): { program: ParseResult; problems: SpecializeProblem[] } {
    const none: Bindings = new Map();
    const pipelines = this.ast.pipelines.map((p) => (this.templates.has(p.name) ? p : { ...p, pipeline: p.pipeline.map((s) => this.stage(s, none)) }));
    if (!this.copies.size) return { program: this.ast, problems: this.problems };
    const names = { ...this.ast.names, ...this.names };
    return { program: { ...this.ast, pipelines: [...pipelines, ...this.copies.values()], names }, problems: this.problems };
  }

  private shown(name: string): string {
    return this.ast.names?.[name] ?? name;
  }

  // ── Copies ──

  private instance(template: PipelineDeclaration, agents: Map<string, string>): string {
    const name = `${template.name}[${[...agents].map(([param, agent]) => `${param}=${agent}`).join(", ")}]`;
    if (this.copies.has(name)) return name;
    const copy: PipelineDeclaration = { ...template, name, params: template.params.filter((p) => !agents.has(p.name)), pipeline: [] };
    // Only its other pipelines call a copy: it is not something to run, serve or list.
    if (!template.directives.some((d) => d.name === "private")) copy.directives = [...template.directives, { name: "private", value: "" }];
    this.copies.set(name, copy);
    copy.pipeline = template.pipeline.map((s) => this.stage(s, agents));
    const shown = `${this.shown(template.name)}[${[...agents].map(([param, agent]) => `${param}=${this.shown(agent)}`).join(", ")}]`;
    if (shown !== name) this.names[name] = shown;
    return name;
  }

  /** A call to a template: the agent it was given for each agent parameter, or why it wasn't given one. */
  private agentArgs(call: CallStage, template: PipelineDeclaration): { agents: Map<string, string>; rest: Arg[] } | undefined {
    const agents = new Map<string, string>();
    const dropped = new Set<Arg>();
    const positional = call.argList.filter((a) => !a.name);
    const shown = this.shown(template.name);
    let ok = true;
    template.params.forEach((p, i) => {
      if (p.type.trim() !== AGENT_TYPE) return;
      const arg = call.argList.find((a) => a.name === p.name) ?? positional[i];
      if (!arg) {
        this.problems.push({ message: `${shown}(...) needs an agent for "${p.name}": ${shown}(..., ${p.name}: SomeAgent)`, ...(call.loc ? { loc: call.loc } : {}) });
        ok = false;
        return;
      }
      dropped.add(arg);
      const v = arg.value;
      const name = v.kind === "ref" && v.path.length === 1 ? v.path[0]! : undefined;
      if (!name || !this.agents.has(name)) {
        this.problems.push({ message: `${shown}(...): "${p.name}" takes an agent, but got ${render(v)}; name one of the declared agents`, ...(call.loc ? { loc: call.loc } : {}) });
        ok = false;
        return;
      }
      agents.set(p.name, name);
    });
    return ok ? { agents, rest: call.argList.filter((a) => !dropped.has(a)) } : undefined;
  }

  // ── Walking a pipeline ──

  private call(call: CallStage, b: Bindings): CallStage {
    let c = this.subCall(call, b);
    const template = !c.method ? this.templates.get(c.callee) : undefined;
    if (!template) return c;
    const given = this.agentArgs(c, template);
    if (!given) return c;
    const name = this.instance(template, given.agents);
    const argList = given.rest;
    c = {
      ...c,
      callee: name,
      // Results of a call are stored under the name it was written with.
      alias: c.alias ?? c.callee,
      argList,
      args: argList.filter((a) => !a.name).map((a) => render(a.value)),
      namedArgs: Object.fromEntries(argList.filter((a) => a.name).map((a) => [a.name!, render(a.value)])),
    };
    return c;
  }

  private stage(s: PipelineStage, b: Bindings): PipelineStage {
    switch (s.kind) {
      case "expression": {
        const expr = this.value(s.expr, b);
        return { ...s, expr, value: render(expr) };
      }
      case "call":
        return this.call(s, b);
      case "fanout":
        return { ...s, stages: s.stages.map((c) => this.call(c, b)) };
      case "branch":
        return { ...s, arms: s.arms.map((a) => ({ ...a, ...(a.expr ? { expr: this.cond(a.expr, b) } : {}), ...(a.condition ? { condition: this.text(a.condition, b) } : {}), call: this.call(a.call, b) })) };
      case "each":
        return { ...s, list: this.value(s.list, b), options: this.args(s.options, b), call: this.call(s.call, b) };
      case "gate":
        return { ...s, expr: this.cond(s.expr, b), condition: this.text(s.condition, b) };
      case "interrupt":
        return { ...s, argList: this.args(s.argList, b), args: this.args(s.argList, b).filter((a) => !a.name).map((a) => render(a.value)) };
      case "listen":
        return b.size ? { ...s, targetValue: this.value(s.targetValue, b) } : s;
      case "loop": {
        const target = b.get(s.target);
        return {
          ...s,
          ...(target ? { target } : {}),
          ...(s.expr ? { expr: this.cond(s.expr, b) } : {}),
          condition: this.text(s.condition, b),
          options: this.args(s.options, b),
        };
      }
    }
  }

  // ── Putting agents in ──

  /** The calls of an agent parameter (`who.review(...)`) go to the agent. */
  private subCall(call: CallStage, b: Bindings): CallStage {
    if (!b.size) return call;
    const callee = b.get(call.callee) ?? call.callee;
    const argList = this.args(call.argList, b);
    return { ...call, callee, argList, args: argList.filter((a) => !a.name).map((a) => render(a.value)), namedArgs: Object.fromEntries(argList.filter((a) => a.name).map((a) => [a.name!, render(a.value)])) };
  }

  private args(list: Arg[], b: Bindings): Arg[] {
    return b.size ? list.map((a) => ({ ...a, value: this.value(a.value, b) })) : list;
  }

  private value(v: Value, b: Bindings): Value {
    if (!b.size) return v;
    switch (v.kind) {
      case "ref": {
        const agent = b.get(v.path[0]!);
        return agent ? { ...v, path: [agent, ...v.path.slice(1)] } : v;
      }
      // Results are stored under the agent's name: `context.data.who.review` is `context.data.Skeptic.review`.
      case "context": {
        const agent = v.path[0] === "data" ? b.get(v.path[1] ?? "") : undefined;
        return agent ? { ...v, path: ["data", agent, ...v.path.slice(2)] } : v;
      }
      case "list":
        return { ...v, items: v.items.map((i) => this.value(i, b)) };
      case "string":
        return { ...v, value: this.text(v.value, b, true) };
      default:
        return v;
    }
  }

  /** `{{context.data.who.review}}` in a string, or a condition's text. */
  private text(text: string, b: Bindings, templated = false): string {
    if (!b.size || ![...b.keys()].some((k) => text.includes(k))) return text;
    let out = text;
    for (const [param, agent] of b) {
      const name = param.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = templated
        ? out.replace(new RegExp(`(\\{\\{\\s*(?:context\\.data\\.)?)${name}(?=[.}\\s])`, "g"), `$1${agent}`)
        : out.replace(new RegExp(`(context\\.data\\.)${name}(?![\\w])`, "g"), `$1${agent}`);
    }
    return out;
  }

  private cond(e: CondExpr, b: Bindings): CondExpr {
    if (!b.size) return e;
    switch (e.kind) {
      case "or":
      case "and":
        return { ...e, terms: e.terms.map((t) => this.cond(t, b)) };
      case "not":
        return { ...e, expr: this.cond(e.expr, b) };
      case "compare":
        return { ...e, left: this.cond(e.left, b), right: this.cond(e.right, b) };
      case "value":
        return { ...e, value: this.value(e.value, b) };
    }
  }
}
