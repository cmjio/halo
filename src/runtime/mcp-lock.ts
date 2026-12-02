/**
 * Pinning MCP tool definitions in halo.lock (`halo mcp lock`, `halo mcp diff`, and the run-time
 * drift check). The lock's `mcp` section holds, for each declaration, a hash of every tool the
 * server offered when it was locked. A tool whose definition changed since, or that is new, is
 * "drift": refused by default, because a server can change a description to steer the model.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { annotationEffect, type McpAnnotations, type McpLock, type McpLockEntry } from "./mcp-effects.js";
import type { JsonSchema } from "./tools.js";
import { LOCK_FILE } from "../registry/contract.js";

/** A tool as a server describes it in tools/list. */
export interface McpToolDefinition {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: McpAnnotations;
}

/** JSON with every object's keys sorted, so the same definition always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).filter((k) => (value as Record<string, unknown>)[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const hashes = new WeakMap<object, string>();

/** The hash of what the model reads and what Halo relies on: name, title, description, schemas, annotations. */
export function toolHash(t: McpToolDefinition): string {
  const known = hashes.get(t);
  if (known) return known;
  const h = sha256(canonicalJson({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, outputSchema: t.outputSchema, annotations: t.annotations }));
  hashes.set(t, h);
  return h;
}

/** The server as written in the declaration (its command or URL), never the values of env:, apiKey: or headers:. */
export function serverHash(config: (name: string | number) => unknown): string {
  const first = config(0);
  const url = config("url");
  const written = typeof url === "string" ? { url } : { command: typeof first === "string" ? first : config("command") };
  return `sha256:${sha256(canonicalJson(written))}`;
}

export interface Drift {
  /** Locked, and the same now. */
  same: string[];
  /** Locked, and different now. */
  changed: string[];
  /** Offered now, not locked. */
  added: string[];
  /** Locked, not offered now. */
  removed: string[];
}

/** How a server's tools now compare with its lock entry. */
export function compareTools(entry: McpLockEntry, tools: McpToolDefinition[]): Drift {
  const out: Drift = { same: [], changed: [], added: [], removed: [] };
  const now = new Set<string>();
  for (const t of tools) {
    now.add(t.name);
    const locked = Object.hasOwn(entry.tools, t.name) ? entry.tools[t.name] : undefined;
    if (!locked) out.added.push(t.name);
    else if (locked.sha256 === toolHash(t)) out.same.push(t.name);
    else out.changed.push(t.name);
  }
  for (const name of Object.keys(entry.tools)) if (!now.has(name)) out.removed.push(name);
  return out;
}

/** A lock entry for what a server offers now. */
export function lockEntry(config: (name: string | number) => unknown, tools: McpToolDefinition[], server?: { serverInfo?: { name: string; version?: string }; protocolVersion?: string }, now = new Date()): McpLockEntry {
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  return {
    server: serverHash(config),
    ...(server?.serverInfo ? { serverInfo: { name: String(server.serverInfo.name), ...(server.serverInfo.version !== undefined ? { version: String(server.serverInfo.version) } : {}) } } : {}),
    ...(server?.protocolVersion ? { protocolVersion: server.protocolVersion } : {}),
    tools: Object.fromEntries(sorted.map((t) => [t.name, { sha256: toolHash(t), effect: annotationEffect(t.annotations) }])),
    lockedAt: now.toISOString(),
  };
}

function readRaw(root: string): Record<string, unknown> | undefined {
  const path = join(root, LOCK_FILE);
  if (!existsSync(path)) return undefined;
  const raw = JSON.parse(readFileSync(path, "utf8"));
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : undefined;
}

/** halo.lock's `mcp` section (empty when there is no lock or no section). Throws when halo.lock isn't JSON. */
export function readMcpLock(root: string): McpLock {
  let raw: Record<string, unknown> | undefined;
  try {
    raw = readRaw(root);
  } catch (err) {
    throw new Error(`${join(root, LOCK_FILE)} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const mcp = raw?.mcp;
  return mcp && typeof mcp === "object" && !Array.isArray(mcp) ? (mcp as McpLock) : {};
}

/** The sections of halo.lock that writing its packages must keep (today: `mcp`). */
export function keptLockSections(root: string): Record<string, unknown> {
  try {
    const mcp = readRaw(root)?.mcp;
    return mcp && typeof mcp === "object" ? { mcp } : {};
  } catch {
    return {};
  }
}

/** Replace halo.lock's `mcp` section, keeping everything else in it. A new lock is a v2 lock with no packages. */
export function writeMcpLock(root: string, lock: McpLock): void {
  const raw = readRaw(root) ?? { lockfileVersion: 2, packages: {} };
  const sorted = Object.fromEntries(Object.entries(lock).sort(([a], [b]) => a.localeCompare(b)));
  if (Object.keys(sorted).length) raw.mcp = sorted;
  else delete raw.mcp;
  const path = join(root, LOCK_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n");
  renameSync(tmp, path);
}
