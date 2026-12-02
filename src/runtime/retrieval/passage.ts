/**
 * `Passage`: the value every retrieval step takes or returns (see proposals/halo-retrieval.md).
 *
 * A passage is a piece of a document with where it came from. `span` is in UTF-16 code units
 * (JavaScript string indices) of the text it was cut from, so `document.slice(start, end)` is
 * the passage text and a citation can point at the exact place.
 */

import { HaloError } from "../errors.js";

export interface Passage {
  /** Stable for the same document, span and index version. */
  id: string;
  text: string;
  /** A path or URL ("" when unknown). */
  source: string;
  /** The document key `ingest` and `forget` use (the source, when none was given). */
  doc: string;
  span?: { start: number; end: number; page?: number };
  /** The heading path (["Billing", "Refunds"]), when the chunker knows it. */
  heading?: string[];
  /** The score from the latest step that ranked it. */
  score?: number;
  /** Every step's score by name: { dense, lexical, rrf, rerank }. */
  scores?: Record<string, number>;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** A short, stable id from the parts it is made of. */
export function passageId(...parts: Array<string | number | undefined>): string {
  return new Bun.CryptoHasher("sha256").update(parts.map((p) => String(p ?? "")).join("\0")).digest("hex").slice(0, 16);
}

/** Estimated tokens: characters ÷ 4, rounded up. An estimate, not a tokenizer's count. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const strings = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined);

/**
 * Anything with a `text` (or a string `content`, as a VectorStore hit has) becomes a passage: its
 * `id` is kept when it is a string, else derived from its source, position and text; the other
 * fields default. This is how results from outside engines (MCP, REST, SQL) enter a retrieval pipeline.
 */
export function toPassage(value: unknown, where = "passage"): Passage {
  if (typeof value === "string") return { id: passageId("", "", value), text: value, source: "", doc: "" };
  if (!isObject(value)) throw new HaloError(`${where}: expected an object with text, got ${value === null ? "null" : Array.isArray(value) ? "a list" : typeof value}`, { code: "TOOL_ARGUMENT" });
  const text = typeof value.text === "string" ? value.text : typeof value.content === "string" ? value.content : undefined;
  if (text === undefined) throw new HaloError(`${where}: no text (a passage needs a "text" string)`, { code: "TOOL_ARGUMENT" });
  const meta = isObject(value.metadata) ? value.metadata : undefined;
  const source = typeof value.source === "string" ? value.source : typeof meta?.source === "string" ? meta.source : "";
  const doc = typeof value.doc === "string" ? value.doc : source;
  const span = isObject(value.span) && num(value.span.start) !== undefined && num(value.span.end) !== undefined ? { start: value.span.start as number, end: value.span.end as number, ...(num(value.span.page) !== undefined ? { page: value.span.page as number } : {}) } : undefined;
  const scores = isObject(value.scores) ? Object.fromEntries(Object.entries(value.scores).filter(([, v]) => num(v) !== undefined)) as Record<string, number> : undefined;
  const heading = strings(value.heading);
  const tags = strings(value.tags);
  const score = num(value.score);
  return {
    id: typeof value.id === "string" && value.id ? value.id : passageId(source, doc, span?.start, span?.end, text),
    text,
    source,
    doc,
    ...(span ? { span } : {}),
    ...(heading?.length ? { heading } : {}),
    ...(score !== undefined ? { score } : {}),
    ...(scores && Object.keys(scores).length ? { scores } : {}),
    ...(tags ? { tags } : {}),
    ...(meta ? { metadata: meta } : {}),
  };
}

/** A list of passages (each coerced), or one passage's worth of text in a list. */
export function toPassages(value: unknown, where = "passages"): Passage[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HaloError(`${where}: expected a list of passages, got ${typeof value === "object" ? "an object" : typeof value}`, { code: "TOOL_ARGUMENT" });
  return value.map((v, i) => toPassage(v, `${where}[${i}]`));
}

/** The shape check behind the `Passage` type: a problem description, or undefined. */
export function passageProblem(value: unknown, path: string): string | undefined {
  if (!isObject(value)) return `${path} should be a Passage (an object with id and text), got ${value === null ? "null" : Array.isArray(value) ? "a list" : typeof value}`;
  if (typeof value.id !== "string") return `${path}.id should be a String`;
  if (typeof value.text !== "string") return `${path}.text should be a String`;
  return undefined;
}
