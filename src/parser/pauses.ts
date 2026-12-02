/**
 * Where a pipeline can stop for a person. Pure (no node:*), so the validator can use it in the
 * browser playground as well as hosted exports and `halo serve --package`.
 */

import type { CallStage, ParseResult, PipelineDeclaration } from "./types.js";

/**
 * How `pipeline` can pause, as a chain of names (`DraftReply → Review → |! yield`), or
 * undefined when it can't. Follows calls into other pipelines; an agent whose policies
 * ask for approval counts as a pause. With `approvalsOnly`, only those count (not yield or listen).
 */
export function pausePath(program: ParseResult, pipeline: string, options: { approvalsOnly?: boolean } = {}): string | undefined {
  const pipelines = new Map(program.pipelines.map((p) => [p.name, p]));
  const agents = new Map(program.agents.map((a) => [a.name, a]));
  const policies = new Map(program.policies.map((p) => [p.name, p]));
  const show = (n: string) => program.names?.[n] ?? n;
  const approves = (agent: string) =>
    (agents.get(agent)?.requires ?? []).find((p) => (policies.get(p)?.rules ?? []).some((r) => r.name === "ApproveTools" || r.name === "ApproveEffects"));
  const visit = (p: PipelineDeclaration, chain: string[], seen: Set<string>): string | undefined => {
    const call = (c: CallStage): string | undefined => {
      const isPipeline = !c.method || (c.implicit && !agents.has(c.callee) && pipelines.has(c.callee));
      if (isPipeline) {
        const next = pipelines.get(c.callee);
        if (!next || seen.has(next.name)) return undefined;
        seen.add(next.name);
        return visit(next, [...chain, show(next.name)], seen);
      }
      const policy = agents.has(c.callee) ? approves(c.callee) : undefined;
      return policy ? [...chain, `${show(c.callee)}.${c.method} (policy ${show(policy)} asks for approval)`].join(" → ") : undefined;
    };
    for (const s of p.pipeline) {
      let hit: string | undefined;
      if (s.kind === "interrupt") hit = options.approvalsOnly ? undefined : [...chain, "|! yield"].join(" → ");
      else if (s.kind === "listen") hit = options.approvalsOnly ? undefined : [...chain, `~> listen(${show(s.target)})`].join(" → ");
      else if (s.kind === "call") hit = call(s);
      else if (s.kind === "fanout") for (const c of s.stages) hit ??= call(c);
      else if (s.kind === "branch") for (const a of s.arms) hit ??= call(a.call);
      else if (s.kind === "each") hit = call(s.call);
      if (hit) return hit;
    }
    return undefined;
  };
  const root = pipelines.get(pipeline);
  return root ? visit(root, [show(pipeline)], new Set([pipeline])) : undefined;
}
