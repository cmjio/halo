/**
 * Digests and change rules for Halo to Halo calls (see types.ts).
 *
 * `contract` is what a caller's code is written against. `effectsDigest` is what a pipeline can
 * do. A prompt, a model or a tool's internals change neither, so a team can improve a pipeline
 * without breaking the people who call it. Cost is checked on its own (a caller states the
 * most it accepts), because a model swap that makes a run cheaper shouldn't need a new pin.
 */

import { createHash } from "node:crypto";
import { EFFECT_RANK, MAX_CALL_DEPTH, type ManifestEffect, type ManifestParam, type ManifestPlan, type PinnedPipeline } from "./types.js";

/** JSON with every object's keys in order, so equal values always give equal text. */
export function canonical(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(",")}}`;
}

export const digestOf = (value: unknown): string => `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`;

/** The part of a pipeline a caller's code depends on. */
export interface ContractParts {
  name: string;
  params: ManifestParam[];
  returns?: string;
  schemas?: Record<string, Record<string, string>>;
}

export const contractDigest = (p: ContractParts): string => digestOf({ name: p.name, params: p.params, returns: p.returns ?? null, schemas: p.schemas ?? {} });

/** Effects as a set, so the order a plan walks its stages in doesn't change the digest. */
export function normalizeEffects(effects: ManifestEffect[]): ManifestEffect[] {
  const byKey = new Map<string, ManifestEffect>();
  for (const e of effects) {
    const key = `${e.target}\u0000${e.effect}`;
    const have = byKey.get(key);
    // A call counts as asked-about only when every way it is reached is.
    if (have) have.approval = have.approval && e.approval ? true : undefined;
    else byKey.set(key, { target: e.target, effect: e.effect, ...(e.approval ? { approval: true } : {}) });
  }
  return [...byKey.values()].sort((a, b) => a.target.localeCompare(b.target) || a.effect.localeCompare(b.effect));
}

export const effectsDigest = (plan: Pick<ManifestPlan, "effects" | "pauses">): string => digestOf({ effects: normalizeEffects(plan.effects), pauses: !!plan.pauses });

/** One digest over every pipeline's two, in name order. */
export const instanceDigest = (pipelines: Array<{ name: string; contract: string; effectsDigest: string }>): string =>
  digestOf([...pipelines].sort((a, b) => a.name.localeCompare(b.name)).map((p) => [p.name, p.contract, p.effectsDigest]));

// ── What changed between a pin and the live instance ──

export type ContractChange = "same" | "additive" | "breaking";
export type EffectsChange = "same" | "narrowed" | "widened";
export type CostChange = "same" | "up" | "down" | "unknown";

const optional = (type: string) => /\?\s*$/.test(type);

/**
 * How a pipeline's contract changed. Additive: a new optional parameter, or a new optional field in
 * a schema. Anything else (a parameter or field removed, retyped or made required, a new required
 * one, another return type) is breaking. The rule is cautious on purpose: a new field in an
 * answer is harmless to a caller, but telling that from a new field in a request needs the
 * direction of every schema, and a wrong "additive" costs more than a re-pin.
 */
export function contractChange(before: ContractParts, after: ContractParts): ContractChange {
  if (contractDigest(before) === contractDigest(after)) return "same";
  if ((before.returns ?? "") !== (after.returns ?? "")) return "breaking";
  const old = new Map(before.params.map((p) => [p.name, p.type]));
  const next = new Map(after.params.map((p) => [p.name, p.type]));
  for (const [name, type] of old) if (next.get(name) !== type) return "breaking";
  for (const [name, type] of next) if (!old.has(name) && !optional(type)) return "breaking";
  // Order matters to a caller that passes arguments by position.
  const kept = after.params.filter((p) => old.has(p.name)).map((p) => p.name);
  if (kept.join("\u0000") !== before.params.map((p) => p.name).join("\u0000")) return "breaking";
  const oldSchemas = before.schemas ?? {};
  const newSchemas = after.schemas ?? {};
  for (const [schema, fields] of Object.entries(oldSchemas)) {
    const now = newSchemas[schema];
    if (!now) return "breaking";
    for (const [field, type] of Object.entries(fields)) if (now[field] !== type) return "breaking";
    for (const [field, type] of Object.entries(now)) if (!(field in fields) && !optional(type)) return "breaking";
  }
  return "additive";
}

/** Whether what a pipeline can do grew (widened) or shrank (narrowed). A mix of both is widened. */
export function effectsChange(before: Pick<ManifestPlan, "effects" | "pauses">, after: Pick<ManifestPlan, "effects" | "pauses">): EffectsChange {
  if (effectsDigest(before) === effectsDigest(after)) return "same";
  const old = normalizeEffects(before.effects);
  const next = normalizeEffects(after.effects);
  // The reach of each target: its highest effect, and whether a person is asked first.
  const reach = (list: ManifestEffect[]) => {
    const m = new Map<string, { rank: number; asked: boolean }>();
    for (const e of list) {
      const have = m.get(e.target);
      m.set(e.target, { rank: Math.max(have?.rank ?? -1, EFFECT_RANK[e.effect]), asked: (have?.asked ?? true) && !!e.approval });
    }
    return m;
  };
  const was = reach(old);
  const is = reach(next);
  // A pipeline that can now stop for a person behaves differently for its caller, so that counts as growth.
  let widened = !!after.pauses && !before.pauses;
  for (const [target, now] of is) {
    const then = was.get(target);
    if (!then || now.rank > then.rank || (then.asked && !now.asked)) widened = true;
  }
  return widened ? "widened" : "narrowed";
}

/**
 * A worst case is an estimate from a price table and the length of a prompt, so a small move isn't a
 * change: it takes more than 10% (and more than a tenth of a cent) to count.
 */
export function costChange(before: number | null, after: number | null): CostChange {
  if (before === null || after === null) return before === after ? "same" : "unknown";
  if (Math.abs(after - before) <= Math.max(0.001, before * 0.1)) return "same";
  return after > before ? "up" : "down";
}

export type PipelineDiff =
  | { name: string; kind: "added"; contract: string; effectsDigest: string }
  | { name: string; kind: "removed" }
  | { name: string; kind: "same" }
  | { name: string; kind: "changed"; contract: ContractChange; effects: EffectsChange; cost: CostChange; deprecated?: boolean };

/** Compare what a caller pinned with what an instance offers now. */
export function diffPipelines(pinned: Record<string, PinnedPipeline>, live: Array<ContractParts & { plan: ManifestPlan; contract: string; effectsDigest: string; deprecated?: unknown }>): PipelineDiff[] {
  const out: PipelineDiff[] = [];
  const now = new Map(live.map((p) => [p.name, p]));
  for (const [name, pin] of Object.entries(pinned)) {
    const p = now.get(name);
    if (!p) {
      out.push({ name, kind: "removed" });
      continue;
    }
    if (p.contract === pin.contract && p.effectsDigest === pin.effectsDigest && costChange(pin.plan.maxCost, p.plan.maxCost) === "same") {
      out.push({ name, kind: "same" });
      continue;
    }
    out.push({
      name,
      kind: "changed",
      contract: contractChange({ name, params: pin.params, returns: pin.returns, schemas: pin.schemas }, p),
      effects: effectsChange(pin.plan, p.plan),
      cost: costChange(pin.plan.maxCost, p.plan.maxCost),
      ...(p.deprecated ? { deprecated: true } : {}),
    });
  }
  for (const p of live) if (!(p.name in pinned)) out.push({ name: p.name, kind: "added", contract: p.contract, effectsDigest: p.effectsDigest });
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// ── Call chains ──

export function parseChain(header: string | null | undefined): string[] {
  return (header ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter((h) => /^[\w.@#:-]+\/[\w.@#:-]+$/.test(h))
    .slice(0, 32);
}

export const formatChain = (chain: string[]): string => chain.join(",");

export const hop = (instance: string, pipeline: string): string => `${instance}/${pipeline}`;

/**
 * Why a call may not start: the same pipeline on the same instance already appears in the chain
 * (a loop), or the chain is already as deep as it may be.
 */
export function chainProblem(chain: string[], here: string, maxDepth = MAX_CALL_DEPTH): { code: "loop" | "too_deep"; message: string } | undefined {
  if (chain.includes(here)) return { code: "loop", message: `${here} is already in this chain of calls (${chain.join(" > ")}): a loop` };
  if (chain.length >= maxDepth) return { code: "too_deep", message: `This chain of calls is ${chain.length} instances deep (${chain.join(" > ")}), and the most allowed is ${maxDepth}` };
  return undefined;
}

