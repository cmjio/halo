/**
 * `halo mcp lock [Tool ...]` and `halo mcp diff [Tool ...]`: pin what a project's MCP servers offer
 * in halo.lock, and show what changed since. See docs/guide/integrations/mcp.md.
 */

import { lockEntry, readMcpLock, writeMcpLock, type McpToolDefinition } from "./runtime/mcp-lock.js";
import { driftReport, entryFor, isLocalServer, writtenSetting, type DriftReport, type McpDeclaration } from "./runtime/mcp-pin.js";

export interface McpCommandIO {
  log(line: string): void;
  error(line: string): void;
  /** Ask a yes/no question; undefined when there is no one to ask (no terminal). */
  confirm?(question: string): Promise<boolean>;
  dim?(s: string): string;
  red?(s: string): string;
  yellow?(s: string): string;
  green?(s: string): string;
}

const plain = (s: string) => s;

/** The declarations `only` names (by name, or by `<file>#<name>`), or all of them. */
function pick(decls: McpDeclaration[], only: string[]): McpDeclaration[] {
  if (!only.length) return decls;
  const unknown = only.filter((n) => !decls.some((d) => d.name === n || d.key === n));
  if (unknown.length) throw new Error(`No MCP tool ${unknown.join(", ")} in this project (it has ${decls.map((d) => d.name).join(", ") || "none"})`);
  return decls.filter((d) => only.includes(d.name) || only.includes(d.key));
}

/** A tool's definition, as a person reviewing it should read it. */
function describe(t: McpToolDefinition, indent: string): string[] {
  const lines: string[] = [];
  if (t.title) lines.push(`title: ${t.title}`);
  lines.push(`description: ${JSON.stringify(t.description ?? "")}`);
  if (t.inputSchema) lines.push(`inputSchema: ${JSON.stringify(t.inputSchema)}`);
  if (t.outputSchema) lines.push(`outputSchema: ${JSON.stringify(t.outputSchema)}`);
  if (t.annotations) lines.push(`annotations: ${JSON.stringify(t.annotations)}`);
  return lines.map((l) => indent + l);
}

/** Record what each server offers now in halo.lock. Returns the exit code. */
export async function mcpLock(root: string, decls: McpDeclaration[], options: { only: string[]; yes: boolean }, io: McpCommandIO): Promise<number> {
  const chosen = pick(decls, options.only);
  if (!chosen.length) {
    io.log("No MCP tools in this project: nothing to lock.");
    return 0;
  }
  // Locking starts local servers: the same trust as running them.
  const local = chosen.filter((d) => isLocalServer(d.tool));
  if (local.length && !options.yes) {
    const list = local.map((d) => `  ${d.key}: ${String(writtenSetting(d.tool, 0) ?? writtenSetting(d.tool, "command"))}`).join("\n");
    if (!io.confirm) {
      io.error(`halo mcp lock starts these servers to read their tools:\n${list}\nRun it in a terminal to confirm, or pass --yes.`);
      return 1;
    }
    io.log(`To read their tools, halo mcp lock starts:\n${list}`);
    if (!(await io.confirm("Start them? [y/N] "))) {
      io.error("Nothing locked.");
      return 1;
    }
  }
  const lock = readMcpLock(root);
  const dim = io.dim ?? plain;
  let failed = 0;
  for (const d of chosen) {
    let r: DriftReport;
    try {
      r = await driftReport(d, lock);
    } catch (err) {
      failed++;
      io.error(`${(io.red ?? plain)("✗")} ${d.key}: ${err instanceof Error ? err.message : String(err)}${entryFor(lock, d) ? " (its old entry is kept)" : ""}`);
      continue;
    }
    const entry = lockEntry((k) => writtenSetting(d.tool, k), r.tools, r.server);
    const before = entryFor(lock, d);
    // A parsed (not linked) program has no file: its entry is still keyed `#<name>`.
    lock[d.key] = entry;
    const what = r.drift ? [r.drift.changed.length && `${r.drift.changed.length} changed`, r.drift.added.length && `${r.drift.added.length} new`, r.drift.removed.length && `${r.drift.removed.length} removed`].filter(Boolean).join(", ") || "unchanged" : "new";
    io.log(`${(io.green ?? plain)("✓")} ${d.key}: ${Object.keys(entry.tools).length} tool(s)${before ? ` (${what})` : ""}`);
    for (const u of r.unmatched) io.log(dim(`  ${u} matches no tool this server offers; it may have renamed one`));
  }
  // Locking everything drops entries for declarations that are gone.
  if (!options.only.length) {
    const keys = new Set(decls.map((d) => d.key));
    for (const k of Object.keys(lock)) {
      if (keys.has(k)) continue;
      delete lock[k];
      io.log(dim(`  removed ${k}: no such MCP tool any more`));
    }
  }
  writeMcpLock(root, lock);
  return failed ? 1 : 0;
}

/** Show how each server's tools differ from halo.lock, without changing it. Exit code 1 when anything drifted. */
export async function mcpDiff(root: string, decls: McpDeclaration[], options: { only: string[] }, io: McpCommandIO): Promise<number> {
  const chosen = pick(decls, options.only);
  const lock = readMcpLock(root);
  const dim = io.dim ?? plain;
  const red = io.red ?? plain;
  const yellow = io.yellow ?? plain;
  let drifted = false;
  let failed = false;
  for (const d of chosen) {
    let r: DriftReport;
    try {
      r = await driftReport(d, lock);
    } catch (err) {
      failed = true;
      io.error(`${red("✗")} ${d.key}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (!r.entry) {
      io.log(`${d.key}: ${yellow("not locked")} (${r.tools.length} tool(s) now; halo mcp lock ${d.name} pins them)`);
      continue;
    }
    const byName = new Map(r.tools.map((t) => [t.name, t]));
    const { changed, added, removed } = r.drift!;
    const any = changed.length || added.length || removed.length || r.serverChanged;
    io.log(`${d.key}: ${any ? (changed.length || added.length ? red("drifted") : yellow("differs")) : "same as halo.lock"} ${dim(`(locked ${r.entry.lockedAt})`)}`);
    if (r.serverChanged) io.log(`  ${yellow("server")}   the command or URL is not the one locked`);
    for (const name of changed) {
      io.log(`  ${red("changed")}  ${name}  ${dim("(definition now:)")}`);
      for (const l of describe(byName.get(name)!, "             ")) io.log(dim(l));
    }
    for (const name of added) {
      io.log(`  ${red("new")}      ${name}`);
      for (const l of describe(byName.get(name)!, "             ")) io.log(dim(l));
    }
    for (const name of removed) io.log(`  ${yellow("removed")}  ${name}`);
    for (const u of r.unmatched) io.log(`  ${yellow("pattern")}  ${u} matches no tool this server offers; it may have renamed one`);
    if (changed.length || added.length) drifted = true;
  }
  if (drifted) io.log(dim("\nRead the definitions above. If they are what you expect, accept them with halo mcp lock."));
  return drifted || failed ? 1 : 0;
}
