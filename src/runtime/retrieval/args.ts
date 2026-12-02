/** Argument reading shared by the retrieval providers. */

import { HaloError } from "../errors.js";
import type { ChunkBy, ChunkOptions } from "./chunk.js";

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export const argError = (message: string) => new HaloError(message, { code: "TOOL_ARGUMENT" });

/** A number argument (a string like "5" counts), or undefined when it isn't given. */
export function optNumber(v: unknown, what: string): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw argError(`${what} must be a number`);
  return n;
}

export function optString(v: unknown, what: string): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw argError(`${what} must be a string`);
  return v;
}

export function stringList(v: unknown, what: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  const list = Array.isArray(v) ? v : [v];
  if (!list.every((x) => typeof x === "string" || typeof x === "number")) throw argError(`${what} must be a list of strings`);
  return list.map(String);
}

/** `by:`, `size:`, `overlap:` and `unit:` as a chunker takes them (checked when it runs). */
export function chunkSettings(get: (name: string) => unknown, what: string): Pick<ChunkOptions, "by" | "size" | "overlap" | "unit"> {
  const by = optString(get("by") ?? get("chunk"), `${what} by`);
  const unit = optString(get("unit"), `${what} unit`);
  return {
    ...(by ? { by: by as ChunkBy } : {}),
    size: optNumber(get("size"), `${what} size`),
    overlap: optNumber(get("overlap"), `${what} overlap`),
    ...(unit ? { unit: unit as "tokens" | "chars" } : {}),
  };
}

/**
 * The text to chunk or ingest: a string, or an object with a `text` string (what `Documents.extract`
 * returns, whose `source` then names where it came from).
 */
export function textInput(value: unknown): { text: string; source?: string } | undefined {
  if (typeof value === "string") return { text: value };
  if (isObject(value) && typeof value.text === "string") return { text: value.text, ...(typeof value.source === "string" ? { source: value.source } : {}) };
  return undefined;
}
