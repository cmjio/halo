/**
 * Building an instance's manifest from the pipelines it serves (see types.ts).
 *
 * The plan is the provider's own `halo plan`, so the effects and the cost a caller pins are what
 * the instance that runs the pipeline works out, not what anyone writes in a document. Names
 * are display names (what people know), never the linker's internal ones.
 */

import { plan, type PlanOptions } from "../plan.js";
import type { ParseResult, PipelineDeclaration } from "../parser/types.js";
import { interfaceOfProgram } from "../registry/hosted.js";
import { contractDigest, effectsDigest, instanceDigest, normalizeEffects } from "./digest.js";
import { MANIFEST_PATH, MANIFEST_VERSION, type Deprecation, type Manifest, type ManifestEffect, type ManifestEndpoints, type ManifestInstance, type ManifestPipeline, type ManifestPlan, type PublicManifest, type RemoteEffect } from "./types.js";

/** What `halo plan` says one pipeline could do, in the manifest's shape. A pipeline that can't be planned says so: unknown effects, unknown cost. */
export function planOf(ast: ParseResult, pipeline: string, options: PlanOptions): ManifestPlan {
  try {
    const p = plan(ast, pipeline, options);
    const effects: ManifestEffect[] = p.steps.flatMap((s) =>
      s.effects.map((e) => ({ target: e.target, effect: e.effect as RemoteEffect, ...(e.approval ? { approval: true } : {}) })),
    );
    return {
      effects: normalizeEffects(effects),
      maxCost: p.maxCost === undefined ? null : p.maxCost,
      costBasis: "plan-worst-case",
      ...(p.maxCost === undefined && p.costNote ? { costNote: p.costNote } : {}),
      pauses: p.steps.some((s) => s.kind === "human" || s.effects.some((e) => e.approval)),
    };
  } catch (err) {
    return {
      effects: [{ target: "*", effect: "unknown" }],
      maxCost: null,
      costBasis: "plan-worst-case",
      costNote: `this pipeline couldn't be planned: ${err instanceof Error ? err.message : String(err)}`,
      pauses: true,
    };
  }
}

export interface PipelineSource {
  decl: PipelineDeclaration;
  ast: ParseResult;
  /** The text of the file that declares it, for the `//` comment above it. */
  source?: string;
}

/** One pipeline as the manifest lists it. */
export function pipelineEntry(src: PipelineSource, options: PlanOptions, rule?: { description?: string; deprecated?: Deprecation }): ManifestPipeline {
  const iface = interfaceOfProgram(src.ast, src.decl.name, src.source);
  const planned = planOf(src.ast, src.decl.name, options);
  const description = rule?.description ?? iface.description;
  const parts = { name: src.decl.name, params: iface.params, returns: iface.returns, schemas: iface.schemas };
  return {
    name: src.decl.name,
    ...(description ? { description } : {}),
    params: iface.params,
    ...(iface.returns ? { returns: iface.returns } : {}),
    ...(iface.schemas ? { schemas: iface.schemas } : {}),
    plan: planned,
    contract: contractDigest(parts),
    effectsDigest: effectsDigest(planned),
    ...(rule?.deprecated ? { deprecated: rule.deprecated } : {}),
  };
}

export function endpoints(base = "", mcp = false): ManifestEndpoints {
  return {
    run: `${base}/api/pipelines/{name}/runs`,
    plan: `${base}/api/pipelines/{name}/plan`,
    result: `${base}/api/runs/{id}/result`,
    manifest: `${base}${MANIFEST_PATH}`,
    ...(mcp ? { mcp: `${base}/mcp` } : {}),
  };
}

export function buildManifest(o: { halo: string; instance: ManifestInstance; pipelines: ManifestPipeline[]; mcp?: boolean; schemes?: string[] }): Manifest {
  const pipelines = [...o.pipelines].sort((a, b) => a.name.localeCompare(b.name));
  return {
    manifest: MANIFEST_VERSION,
    halo: o.halo,
    instance: o.instance,
    digest: instanceDigest(pipelines),
    endpoints: endpoints("", o.mcp),
    auth: { schemes: o.schemes ?? ["bearer"] },
    pipelines,
  };
}

/** The part of a manifest anyone may read: who this is, and how to ask for the rest. */
export function publicManifest(full: Pick<Manifest, "halo" | "instance" | "auth">): PublicManifest {
  return { manifest: MANIFEST_VERSION, halo: full.halo, instance: full.instance, endpoints: { manifest: MANIFEST_PATH }, auth: full.auth };
}

/** Why a document isn't a manifest this Halo can read, or undefined when it is one. */
export function manifestProblem(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return "it isn't a JSON object";
  const m = raw as Partial<Manifest>;
  if (m.manifest !== MANIFEST_VERSION) return `it is manifest version ${String(m.manifest)}; this Halo reads version ${MANIFEST_VERSION}`;
  if (!m.instance || typeof m.instance.name !== "string") return "it has no instance name";
  if (!Array.isArray(m.pipelines)) return "it lists no pipelines (is the token missing? without one, an instance shows only its public view)";
  for (const p of m.pipelines) {
    if (!p || typeof p.name !== "string" || !Array.isArray(p.params) || typeof p.contract !== "string" || typeof p.effectsDigest !== "string" || !p.plan || !Array.isArray(p.plan.effects)) {
      return `pipeline ${typeof p?.name === "string" ? p.name : "(unnamed)"} is missing its parameters, digests or plan`;
    }
  }
  return undefined;
}
