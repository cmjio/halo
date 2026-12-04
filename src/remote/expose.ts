/**
 * Which pipelines an instance exposes to its peers (halo.json `discovery.expose`).
 *
 * `expose` limits *peers*. The operator and users hold tokens for the whole instance and are not
 * limited by it. Without a `discovery` block, nothing here applies and a server behaves as before.
 */

import type { Deprecation, DiscoveryConfig, ExposeRule } from "./types.js";

export interface ExposeEntry {
  pipeline: string;
  /** Peer names that may call it; "*" means every peer. */
  to: "*" | Set<string>;
  description?: string;
  deprecated?: Deprecation;
}

/** A peer's name without the `peer:` prefix an owner string carries. */
export const peerName = (name: string): string => name.replace(/^peer:/, "");

/** The rules as a lookup, or "all" (every pipeline, every peer), or undefined when nothing is exposed. */
export function exposeRules(expose: DiscoveryConfig["expose"]): Map<string, ExposeEntry> | "all" | undefined {
  if (expose === "all") return "all";
  if (!Array.isArray(expose)) return undefined;
  const out = new Map<string, ExposeEntry>();
  for (const item of expose) {
    const rule: ExposeRule = typeof item === "string" ? { pipeline: item } : item;
    if (!rule?.pipeline) continue;
    const to = rule.to === undefined || rule.to === "*" ? "*" : new Set((Array.isArray(rule.to) ? rule.to : [rule.to]).map(peerName));
    out.set(rule.pipeline, { pipeline: rule.pipeline, to: to instanceof Set && to.has("*") ? "*" : to, ...(rule.description ? { description: rule.description } : {}), ...(rule.deprecated ? { deprecated: rule.deprecated } : {}) });
  }
  return out;
}

/** Whether a peer may see and call a pipeline. */
export function mayCall(rules: ReturnType<typeof exposeRules>, pipeline: string, peer: string): boolean {
  if (rules === "all") return true;
  const e = rules?.get(pipeline);
  if (!e) return false;
  return e.to === "*" || e.to.has(peerName(peer));
}

/** Problems with a `discovery` block, given the pipelines the instance serves and the peers it knows. */
export function discoveryProblems(discovery: DiscoveryConfig | undefined, pipelines: string[], peers: string[]): string[] {
  const out: string[] = [];
  if (!discovery) return out;
  const known = new Set(pipelines);
  const knownPeers = new Set(peers);
  if (discovery.expose !== undefined && discovery.expose !== "all" && !Array.isArray(discovery.expose)) out.push('discovery.expose is "all" or a list of pipelines');
  if (Array.isArray(discovery.expose)) {
    const seen = new Set<string>();
    for (const item of discovery.expose) {
      const rule: ExposeRule | undefined = typeof item === "string" ? { pipeline: item } : item;
      if (!rule || typeof rule.pipeline !== "string" || !rule.pipeline) {
        out.push("discovery.expose: every entry names a pipeline");
        continue;
      }
      if (seen.has(rule.pipeline)) out.push(`discovery.expose lists ${rule.pipeline} twice`);
      seen.add(rule.pipeline);
      if (!known.has(rule.pipeline)) out.push(`discovery.expose names ${rule.pipeline}, which this instance doesn't serve (it serves ${pipelines.join(", ") || "nothing"})`);
      const to = rule.to === undefined || rule.to === "*" ? [] : Array.isArray(rule.to) ? rule.to : [rule.to];
      for (const p of to) {
        if (typeof p !== "string") out.push(`discovery.expose: ${rule.pipeline}: "to" names peers by name`);
        else if (p !== "*" && !knownPeers.has(peerName(p))) out.push(`discovery.expose: ${rule.pipeline} is exposed to "${p}", which isn't in "peers" (peers: ${peers.join(", ") || "none"})`);
      }
    }
  }
  const depth = discovery.maxDepth;
  if (depth !== undefined && (!Number.isInteger(depth) || depth < 1 || depth > 16)) out.push("discovery.maxDepth is a whole number from 1 to 16");
  if (discovery.instance?.name !== undefined && !/^[\w.@:-]+$/.test(discovery.instance.name)) out.push("discovery.instance.name uses letters, digits and . _ - @ : only");
  if (!discovery.instance?.name) out.push("discovery.instance.name is missing: peers see this instance by its name, and a call chain names each hop by it");
  return out;
}
