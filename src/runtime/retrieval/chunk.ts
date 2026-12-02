/**
 * Chunking: split a document's text into passages that remember where they came from.
 *
 *   by: "tokens"     word-boundary windows of `size` tokens
 *   by: "sentences"  sentences (and list items), packed up to `size`
 *   by: "headings"   Markdown sections (# ... ######); a section over `size` is split by sentences
 *   by: "lines"      non-empty lines, packed up to `size`
 *
 * Every passage's text is exactly `text.slice(span.start, span.end)`: nothing is rewritten or
 * trimmed after slicing, so a span is a real citation. `size` is in estimated tokens (characters
 * ÷ 4) unless `unit: "chars"`. `overlap` carries whole trailing words, sentences or lines into the
 * next passage, up to that many; it is never more than asked for, and is 0 when the unit is bigger.
 */

import { HaloError } from "../errors.js";
import { passageId, type Passage } from "./passage.js";

export const CHUNK_STRATEGIES = ["tokens", "sentences", "headings", "lines"] as const;
export type ChunkBy = (typeof CHUNK_STRATEGIES)[number];

export interface ChunkOptions {
  by?: ChunkBy;
  /** Largest passage: tokens (estimated, 4 characters each), or characters with `unit: "chars"`. Default 256. */
  size?: number;
  /** Most that carries over into the next passage, in the same unit. Default 0. */
  overlap?: number;
  unit?: "tokens" | "chars";
  source?: string;
  /** The document key; defaults to `source`. */
  doc?: string;
  /** Mixed into passage ids, so the same span in two index versions has two ids. */
  version?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

interface Span {
  start: number;
  end: number;
}

/** Hard limit on passages from one call: a `size` of 1 on a long document is almost surely a mistake. */
export const MAX_PASSAGES = 100_000;

const bad = (message: string) => new HaloError(message, { code: "TOOL_ARGUMENT" });

/** Resolve and check the size options into characters. */
export function chunkLimits(options: ChunkOptions): { by: ChunkBy; maxChars: number; overlapChars: number } {
  const by = options.by ?? "tokens";
  if (!(CHUNK_STRATEGIES as readonly string[]).includes(by)) throw bad(`chunk: by must be one of ${CHUNK_STRATEGIES.join(", ")}, got "${String(by)}"`);
  const unit = options.unit ?? "tokens";
  if (unit !== "tokens" && unit !== "chars") throw bad(`chunk: unit must be "tokens" or "chars"`);
  const size = options.size ?? 256;
  const overlap = options.overlap ?? 0;
  if (!Number.isInteger(size) || size < 1) throw bad(`chunk: size must be a positive whole number, got ${String(size)}`);
  if (!Number.isInteger(overlap) || overlap < 0) throw bad(`chunk: overlap must be a whole number of 0 or more, got ${String(overlap)}`);
  if (overlap >= size) throw bad(`chunk: overlap (${overlap}) must be smaller than size (${size})`);
  const k = unit === "tokens" ? 4 : 1;
  return { by, maxChars: size * k, overlapChars: overlap * k };
}

// ── Atoms: the smallest pieces a strategy won't break (until one alone is too big) ──

function words(text: string, from: number, to: number): Span[] {
  const out: Span[] = [];
  const re = /\S+/g;
  re.lastIndex = from;
  for (let m = re.exec(text); m && m.index < to; m = re.exec(text)) out.push({ start: m.index, end: Math.min(m.index + m[0].length, to) });
  return out;
}

function lines(text: string, from: number, to: number): Span[] {
  const out: Span[] = [];
  let pos = from;
  while (pos < to) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0 || nl > to) nl = to;
    let s = pos;
    let e = nl;
    while (s < e && /\s/.test(text[s]!)) s++;
    while (e > s && /\s/.test(text[e - 1]!)) e--;
    if (e > s) out.push({ start: s, end: e });
    pos = nl + 1;
  }
  return out;
}

const ABBREVIATIONS = new Set(["mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "inc", "ltd", "co", "fig", "no", "eg", "ie", "cf"]);

/**
 * Sentence ends: `.`, `!`, `?` (and closing quotes or brackets) followed by space and not by a
 * lowercase letter, unless the word before is a common abbreviation. A blank line, and a newline
 * before a list marker, also end one.
 */
function sentences(text: string, from: number, to: number): Span[] {
  const cuts: number[] = [];
  const re = /[.!?…]+["'”’)\]]*(?=\s)|\n[ \t]*\n|\n(?=[ \t]*(?:[-*+•]|\d+[.)])[ \t])/g;
  re.lastIndex = from;
  for (let m = re.exec(text); m && m.index < to; m = re.exec(text)) {
    if (m[0][0] === "\n") {
      cuts.push(m.index);
      continue;
    }
    const end = m.index + m[0].length;
    const next = /\S/.exec(text.slice(end, Math.min(end + 8, to)))?.[0];
    if (next !== undefined && /\p{Ll}/u.test(next)) continue;
    const before = /([\p{L}.]+)$/u.exec(text.slice(Math.max(from, m.index - 12), m.index));
    if (m[0][0] === "." && before && ABBREVIATIONS.has(before[1]!.replace(/\./g, "").toLowerCase())) continue;
    cuts.push(end);
  }
  const out: Span[] = [];
  let pos = from;
  for (const cut of [...cuts, to]) {
    let s = pos;
    let e = Math.min(cut, to);
    while (s < e && /\s/.test(text[s]!)) s++;
    while (e > s && /\s/.test(text[e - 1]!)) e--;
    if (e > s) out.push({ start: s, end: e });
    pos = Math.max(pos, cut);
  }
  return out;
}

/** Break one span that is longer than `max` at word boundaries (and, for a single long word, anywhere but inside a surrogate pair). */
function breakUp(text: string, atom: Span, max: number): Span[] {
  const parts = words(text, atom.start, atom.end);
  const out: Span[] = [];
  for (const w of parts) {
    for (let s = w.start; s < w.end; ) {
      let e = Math.min(s + max, w.end);
      // Not between the halves of a surrogate pair.
      if (e < w.end && /[\uD800-\uDBFF]/.test(text[e - 1]!)) e--;
      if (e <= s) e = s + 1;
      out.push({ start: s, end: e });
      s = e;
    }
  }
  return out;
}

/** Make every atom fit: an atom over `max` is replaced by its words (a word over `max`, by pieces). */
function fit(text: string, atoms: Span[], max: number): Span[] {
  return atoms.flatMap((a) => (a.end - a.start > max ? breakUp(text, a, max) : [a]));
}

/**
 * Pack consecutive atoms into windows of at most `max` characters (from the start of the first
 * atom to the end of the last, whitespace between them included). The next window starts with as
 * many trailing atoms of this one as fit in `overlap`, but always has at least one atom that the
 * last one didn't, so every window adds something and the loop ends.
 */
export function pack(atoms: Span[], max: number, overlap: number): Span[] {
  const out: Span[] = [];
  let i = 0;
  while (i < atoms.length) {
    let j = i + 1;
    while (j < atoms.length && atoms[j]!.end - atoms[i]!.start <= max) j++;
    out.push({ start: atoms[i]!.start, end: atoms[j - 1]!.end });
    if (j >= atoms.length) break;
    let k = j;
    while (k - 1 > i && atoms[j - 1]!.end - atoms[k - 1]!.start <= overlap) k--;
    while (k < j && atoms[j]!.end - atoms[k]!.start > max) k++;
    i = k;
  }
  return out;
}

// ── Markdown sections ──

interface Section {
  start: number;
  /** Where the heading line ends (= `start` for text before the first heading). */
  headingEnd: number;
  end: number;
  path: string[];
}

function sections(text: string): Section[] {
  const out: Section[] = [];
  const stack: Array<{ level: number; title: string }> = [];
  let fence: string | undefined;
  let open: Section = { start: 0, headingEnd: 0, end: text.length, path: [] };
  let pos = 0;
  while (pos <= text.length) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = text.length;
    const line = text.slice(pos, nl);
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (f) {
      if (!fence) fence = f;
      else if (f[0] === fence[0] && f.length >= fence.length) fence = undefined;
    } else if (!fence) {
      const h = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line.replace(/\r$/, ""));
      if (h && h[2]) {
        open.end = pos;
        out.push(open);
        const level = h[1]!.length;
        while (stack.length && stack[stack.length - 1]!.level >= level) stack.pop();
        stack.push({ level, title: h[2] });
        open = { start: pos, headingEnd: nl, end: text.length, path: stack.map((s) => s.title) };
      }
    }
    pos = nl + 1;
  }
  out.push(open);
  return out;
}

// ── The chunker ──

/** Split `text` into passages. Throws on bad options; returns [] for empty text. */
export function chunkText(text: string, options: ChunkOptions = {}): Passage[] {
  const { by, maxChars, overlapChars } = chunkLimits(options);
  const source = options.source ?? "";
  const doc = options.doc ?? source;
  const make = (s: Span, heading?: string[]): Passage => ({
    id: passageId(options.version, doc, s.start, s.end),
    text: text.slice(s.start, s.end),
    source,
    doc,
    span: { start: s.start, end: s.end },
    ...(heading?.length ? { heading } : {}),
    ...(options.tags ? { tags: options.tags } : {}),
    ...(options.metadata ? { metadata: options.metadata } : {}),
  });

  const out: Passage[] = [];
  const add = (spans: Span[], heading?: string[]) => {
    for (const s of spans) {
      out.push(make(s, heading));
      if (out.length > MAX_PASSAGES) throw bad(`chunk: more than ${MAX_PASSAGES} passages from one document; is size (${options.size ?? 256}) too small?`);
    }
  };

  if (by === "headings") {
    for (const sec of sections(text)) {
      let s = sec.start;
      let e = sec.end;
      while (s < e && /\s/.test(text[s]!)) s++;
      while (e > s && /\s/.test(text[e - 1]!)) e--;
      if (e <= s) continue;
      // A heading with nothing under it is not a passage: its text is in the heading path of what follows.
      if (sec.headingEnd > sec.start && !/\S/.test(text.slice(sec.headingEnd, e))) continue;
      if (e - s <= maxChars) add([{ start: s, end: e }], sec.path);
      else {
        const head: Span[] = sec.headingEnd > sec.start ? [{ start: s, end: Math.min(sec.headingEnd, e) }] : [];
        const body = sentences(text, sec.headingEnd > sec.start ? sec.headingEnd : s, e);
        add(pack(fit(text, [...head, ...body], maxChars), maxChars, overlapChars), sec.path);
      }
    }
    return out;
  }

  const atoms = by === "tokens" ? words(text, 0, text.length) : by === "lines" ? lines(text, 0, text.length) : sentences(text, 0, text.length);
  add(pack(fit(text, atoms, maxChars), maxChars, overlapChars));
  return out;
}
