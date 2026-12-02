/**
 * What an MCP server's tools do, as the declaration's author says, and what `halo.lock` pinned.
 *
 *   tool Git : MCP("npx -y @modelcontextprotocol/server-github",
 *     read: ["list_*", "get_*"], write: ["create_*"], external: ["merge_pull_request"],
 *     other: "hide")
 *
 * A declared effect wins over the server's annotations. A name matched under two effects gets
 * the more severe one. `other:` says what happens to tools no pattern names: "annotations" (the
 * default) believes the server, "unknown" treats them as external, "hide" doesn't offer them.
 *
 * Pure (no node:*): `halo plan`, the validator and the site use it as well as the runtime.
 */

import type { ToolEffect } from "./tools.js";

export const MCP_EFFECT_SETTINGS = ["read", "write", "external"] as const;
export type McpDeclaredEffect = (typeof MCP_EFFECT_SETTINGS)[number];
export const MCP_OTHER = ["annotations", "unknown", "hide"] as const;
export type McpOther = (typeof MCP_OTHER)[number];
export const MCP_DRIFT = ["refuse", "warn", "off"] as const;
export type McpDrift = (typeof MCP_DRIFT)[number];

/** A tool-name pattern: letters, digits, `_`, `-`, `.` and `*` (any run of characters). */
export const MCP_PATTERN = /^[A-Za-z0-9_.*-]+$/;

const SEVERITY: Record<McpDeclaredEffect, number> = { read: 0, write: 1, external: 2 };

export interface DeclaredEffects {
  patterns: Array<{ effect: McpDeclaredEffect; pattern: string }>;
  other: McpOther;
}

/** The server's annotations, as MCP defines them. */
export interface McpAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : []);

/** The declaration's read:/write:/external:/other:, or undefined when it has none of them. */
export function declaredEffects(config: (name: string) => unknown): DeclaredEffects | undefined {
  const patterns: DeclaredEffects["patterns"] = [];
  for (const effect of MCP_EFFECT_SETTINGS) for (const pattern of asList(config(effect))) patterns.push({ effect, pattern });
  const o = config("other");
  if (!patterns.length && o === undefined) return undefined;
  return { patterns, other: (MCP_OTHER as readonly unknown[]).includes(o) ? (o as McpOther) : "annotations" };
}

/** Whether a pattern (`*` any run of characters) names a tool. */
export function patternMatches(pattern: string, name: string): boolean {
  if (!pattern.includes("*")) return pattern === name;
  const re = new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\-]/g, "\\$&")).join("[^]*")}$`);
  return re.test(name);
}

/** The most severe effect a declaration gives a name, if any pattern matches it. */
export function declaredEffectOf(d: DeclaredEffects | undefined, name: string): McpDeclaredEffect | undefined {
  let best: McpDeclaredEffect | undefined;
  for (const p of d?.patterns ?? []) if (patternMatches(p.pattern, name) && (best === undefined || SEVERITY[p.effect] > SEVERITY[best])) best = p.effect;
  return best;
}

/** What the server's annotations claim: readOnlyHint is read, destructive or open-world is external, anything else write. */
export function annotationEffect(a: McpAnnotations | undefined): ToolEffect {
  if (a?.readOnlyHint === true) return "read";
  if (a?.destructiveHint === true || a?.openWorldHint === true) return "external";
  return "write";
}

/**
 * A server tool's effect under a declaration. `effect` is what policies use; `how` says where it
 * came from ("unknown" is an undeclared tool under other: "unknown", which policies treat as external).
 */
export type McpEffect = { hidden: true } | { hidden?: false; effect: ToolEffect; how: "declared" | "annotations" | "unknown" };

export function mcpEffect(d: DeclaredEffects | undefined, name: string, fromServer: () => ToolEffect): McpEffect {
  const declared = declaredEffectOf(d, name);
  if (declared) return { effect: declared, how: "declared" };
  switch (d?.other ?? "annotations") {
    case "hide":
      return { hidden: true };
    case "unknown":
      return { effect: "external", how: "unknown" };
    default:
      return { effect: fromServer(), how: "annotations" };
  }
}

/** Overlaps `halo validate` can see without the server: the same pattern twice, or a name another effect's pattern also matches. */
export function effectOverlaps(d: DeclaredEffects): string[] {
  const out: string[] = [];
  for (let i = 0; i < d.patterns.length; i++) {
    for (let j = 0; j < d.patterns.length; j++) {
      const a = d.patterns[i]!;
      const b = d.patterns[j]!;
      if (a.effect === b.effect || SEVERITY[a.effect] >= SEVERITY[b.effect]) continue;
      // a is the milder effect: a tool both name gets b's.
      if (a.pattern === b.pattern || (!a.pattern.includes("*") && patternMatches(b.pattern, a.pattern)) || (!b.pattern.includes("*") && patternMatches(a.pattern, b.pattern))) {
        out.push(`"${a.pattern}" is under ${a.effect}: and "${b.pattern}" under ${b.effect}:; a tool both name is ${b.effect}`);
      }
    }
  }
  return out;
}

// ── halo.lock ──

/** One MCP declaration's pinned tool list, in halo.lock's `mcp` section. */
export interface McpLockEntry {
  /** "sha256:<hex>" of the command or URL as written (never env:, apiKey: or headers: values). */
  server: string;
  serverInfo?: { name: string; version?: string };
  protocolVersion?: string;
  /** By tool name: the hash of its definition, and the effect its annotations claimed when locked. */
  tools: Record<string, { sha256: string; effect: ToolEffect }>;
  lockedAt: string;
}

/** halo.lock's `mcp` section: by `<file relative to the lock's folder>#<tool name>`. */
export type McpLock = Record<string, McpLockEntry>;

export const lockKey = (file: string, name: string) => `${file.replace(/\\/g, "/")}#${name}`;

/**
 * A declaration's entry: by its file and name. Without a file (a program that was parsed, not
 * linked from disk), the one entry for that name, if exactly one has it.
 */
export function findLockEntry(lock: McpLock | undefined, file: string | undefined, name: string): McpLockEntry | undefined {
  if (!lock) return undefined;
  if (file !== undefined) return Object.hasOwn(lock, lockKey(file, name)) ? lock[lockKey(file, name)] : undefined;
  const found = Object.keys(lock).filter((k) => k.slice(k.lastIndexOf("#") + 1) === name);
  return found.length === 1 ? lock[found[0]!] : undefined;
}
