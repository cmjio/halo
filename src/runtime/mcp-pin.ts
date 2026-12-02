/**
 * The MCP declarations of a project, and how their servers compare with halo.lock: what
 * `halo mcp lock` records, what `halo mcp diff` shows, and what `halo serve` and `halo mcp`
 * check before they start.
 */

import { relative } from "node:path";
import { bareName } from "../linker/names.js";
import type { ParseResult, ToolDeclaration, Value } from "../parser/types.js";
import { declaredEffects, findLockEntry, lockKey, patternMatches, type McpLock, type McpLockEntry } from "./mcp-effects.js";
import { compareTools, serverHash, type Drift, type McpToolDefinition } from "./mcp-lock.js";
import { driftMode } from "./mcp.js";
import type { HaloRuntime } from "./runtime.js";

/** One MCP declaration, found in a linked program. */
export interface McpDeclaration {
  /** Its halo.lock key: `<file>#<name>`. */
  key: string;
  /** Its file, relative to the project (the folder halo.lock is in). */
  file?: string;
  /** Its name as written. */
  name: string;
  tool: ToolDeclaration;
  /** A runtime with its program loaded, to connect with its settings. */
  rt: HaloRuntime;
}

/** A declaration's setting as written (a name as its text), for hashing the server and reading patterns. */
export function writtenSetting(tool: ToolDeclaration, name: string | number): unknown {
  const lit = (v: Value): unknown => (v.kind === "string" || v.kind === "number" || v.kind === "bool" ? v.value : v.kind === "list" ? v.items.map(lit) : v.kind === "ref" ? v.path.join(".") : undefined);
  const v = typeof name === "number" ? tool.argList.filter((a) => !a.name)[name]?.value : tool.argList.find((a) => a.name === name)?.value;
  return v === undefined ? undefined : lit(v);
}

/** Every MCP declaration in these programs (each once, from the first program that has it). */
export function mcpDeclarations(programs: Array<{ ast: ParseResult; rt: HaloRuntime }>, root: string): McpDeclaration[] {
  const out = new Map<string, McpDeclaration>();
  for (const { ast, rt } of programs) {
    for (const tool of ast.tools) {
      if (tool.provider !== "MCP") continue;
      const file = tool.loc?.file !== undefined ? relative(root, tool.loc.file).replace(/\\/g, "/") : undefined;
      const name = bareName(tool.name);
      const key = lockKey(file ?? "", name);
      if (!out.has(key)) out.set(key, { key, ...(file !== undefined ? { file } : {}), name, tool, rt });
    }
  }
  return [...out.values()];
}

export const entryFor = (lock: McpLock, d: McpDeclaration): McpLockEntry | undefined => findLockEntry(lock, d.file, d.name);

/** A declaration's lock entry by its file (relative to `root`, where halo.lock is) and name: for `halo plan`. */
export const pinnedEntry = (lock: McpLock, root: string) => (tool: ToolDeclaration): McpLockEntry | undefined =>
  findLockEntry(lock, tool.loc?.file !== undefined ? relative(root, tool.loc.file).replace(/\\/g, "/") : undefined, bareName(tool.name));

/** Whether the declaration runs a local command (so locking it starts a program). */
export const isLocalServer = (tool: ToolDeclaration) => {
  const first = writtenSetting(tool, 0);
  return writtenSetting(tool, "url") === undefined && !(typeof first === "string" && /^https?:\/\//i.test(first.trim()));
};

export interface DriftReport {
  decl: McpDeclaration;
  entry?: McpLockEntry;
  tools: McpToolDefinition[];
  server?: { serverInfo?: { name: string; version?: string }; protocolVersion?: string };
  /** Against the lock, when there is an entry. */
  drift?: Drift;
  /** The command or URL is not the one locked. */
  serverChanged?: boolean;
  /** Declared patterns no tool the server offers matches (the server may have renamed one). */
  unmatched: string[];
}

/** Connect to a declaration's server and compare what it offers with its lock entry. */
export async function driftReport(decl: McpDeclaration, lock: McpLock, signal?: AbortSignal): Promise<DriftReport> {
  const { tools, server } = await decl.rt.mcpTools(decl.tool.name, signal);
  const entry = entryFor(lock, decl);
  const declared = declaredEffects((k) => writtenSetting(decl.tool, k));
  const unmatched = (declared?.patterns ?? []).filter((p) => !tools.some((t) => patternMatches(p.pattern, t.name))).map((p) => `${p.effect}: "${p.pattern}"`);
  return {
    decl,
    tools,
    ...(server ? { server: { serverInfo: server.serverInfo, protocolVersion: server.protocolVersion } } : {}),
    ...(entry ? { entry, drift: compareTools(entry, tools), serverChanged: entry.server !== serverHash((k) => writtenSetting(decl.tool, k)) } : {}),
    unmatched,
  };
}

/**
 * Before `halo serve` or `halo mcp` starts: every locked declaration whose tools drifted, where its
 * drift: setting refuses them (one line each), so drift shows at deploy time, not mid-run. A server
 * that can't be reached isn't drift: it is listed in `unreadable`, and its calls are still checked.
 */
export async function startupDrift(decls: McpDeclaration[], lock: McpLock): Promise<{ drifted: string[]; unreadable: string[] }> {
  const drifted: string[] = [];
  const unreadable: string[] = [];
  for (const d of decls) {
    if (!entryFor(lock, d) || driftMode((k) => writtenSetting(d.tool, k)) !== "refuse") continue;
    try {
      const r = await driftReport(d, lock);
      const parts = [r.drift!.changed.length ? `changed: ${r.drift!.changed.join(", ")}` : "", r.drift!.added.length ? `new: ${r.drift!.added.join(", ")}` : ""].filter(Boolean);
      if (parts.length) drifted.push(`${d.key}: ${parts.join("; ")}`);
    } catch (err) {
      unreadable.push(`${d.key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { drifted, unreadable };
}
