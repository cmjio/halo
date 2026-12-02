/**
 * The pure steps between search and answer: fuse ranked lists, pack to a budget, apply scores
 * from a re-ranker (a model, a service, or a pipeline). Each takes and returns `Passage`s, never
 * changes its input, and answers the same way for the same input.
 */

import { HaloError } from "../errors.js";
import { estimateTokens, toPassage, type Passage } from "./passage.js";

const bad = (message: string) => new HaloError(message, { code: "TOOL_ARGUMENT" });

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Scores rounded the way every retrieval score is, so a fixture can compare them exactly. */
export const round = (n: number, places = 6): number => Math.round(n * 10 ** places) / 10 ** places;

export interface FuseOptions {
  method?: "rrf" | "max";
  /** RRF's constant: a larger k flattens the difference between ranks. Default 60. */
  k?: number;
  limit?: number;
}

/** The lists to fuse: a list of lists (a `|*` fan-out's result), or one list (which is only de-duplicated). */
function asLists(input: unknown): Passage[][] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw bad(`System.Fuse takes a list of passage lists (what |* each returns), got ${typeof input === "object" ? "an object" : typeof input}`);
  if (input.every((x) => Array.isArray(x))) return input.map((l, i) => (l as unknown[]).map((p, j) => toPassage(p, `System.Fuse list ${i} item ${j}`)));
  if (input.some((x) => Array.isArray(x))) throw bad("System.Fuse takes lists of passages, but this mixes lists and single items");
  return [input.map((p, j) => toPassage(p, `System.Fuse item ${j}`))];
}

/**
 * Merge ranked lists into one, a passage once (by id). `rrf` (reciprocal rank fusion) scores a
 * passage Σ 1/(k + rank) over the lists it is in, rank counted from 1: only order matters, so
 * scores from different retrievers (cosine, BM25) combine without being put on one scale.
 * `max` keeps each passage's best `score` instead. Each step's own scores are kept in `scores`.
 */
export function fuse(input: unknown, options: FuseOptions = {}): Passage[] {
  const method = options.method ?? "rrf";
  if (method !== "rrf" && method !== "max") throw bad(`System.Fuse: method must be "rrf" or "max", got "${String(method)}"`);
  const k = options.k ?? 60;
  if (!(typeof k === "number" && Number.isFinite(k) && k >= 0)) throw bad(`System.Fuse: k must be a number of 0 or more`);
  const lists = asLists(input);
  const merged = new Map<string, { passage: Passage; fused: number; scores: Record<string, number>; first: number }>();
  let order = 0;
  for (const list of lists) {
    const seen = new Set<string>();
    list.forEach((p, i) => {
      if (seen.has(p.id)) return;
      seen.add(p.id);
      let m = merged.get(p.id);
      if (!m) merged.set(p.id, (m = { passage: p, fused: method === "rrf" ? 0 : -Infinity, scores: {}, first: order++ }));
      if (method === "rrf") m.fused += 1 / (k + i + 1);
      else {
        if (typeof p.score !== "number") throw bad(`System.Fuse method "max" needs scored passages, but "${p.id}" has no score`);
        m.fused = Math.max(m.fused, p.score);
      }
      for (const [name, value] of Object.entries(p.scores ?? {})) m.scores[name] = Math.max(m.scores[name] ?? -Infinity, value);
    });
  }
  const out = [...merged.values()]
    .sort((a, b) => b.fused - a.fused || a.first - b.first)
    .map(({ passage, fused, scores }): Passage => {
      const score = round(fused);
      return { ...passage, score, scores: { ...scores, [method]: score } };
    });
  return options.limit !== undefined ? out.slice(0, Math.max(0, Math.floor(options.limit))) : out;
}

export interface PackOptions {
  /** Tokens (estimated: characters ÷ 4), or characters with `unit: "chars"`. */
  budget: number;
  order?: "score" | "source";
  unit?: "tokens" | "chars";
}

/**
 * Keep passages, in the order given (best first), while they fit the budget. A passage that
 * doesn't fit is skipped and smaller ones after it still can: a big first hit doesn't empty the
 * result. `order: "source"` then puts the kept ones back in document order.
 */
export function pack(input: unknown, options: PackOptions): Passage[] {
  const { budget, order = "score", unit = "tokens" } = options;
  if (!(typeof budget === "number" && Number.isFinite(budget) && budget >= 0)) throw bad("System.Pack needs a budget, e.g. System.Pack(budget: 3000)");
  if (order !== "score" && order !== "source") throw bad(`System.Pack: order must be "score" or "source", got "${String(order)}"`);
  if (unit !== "tokens" && unit !== "chars") throw bad(`System.Pack: unit must be "tokens" or "chars"`);
  if (input !== undefined && input !== null && !Array.isArray(input)) throw bad("System.Pack takes a list of passages");
  const passages = ((input ?? []) as unknown[]).map((p, i) => toPassage(p, `System.Pack item ${i}`));
  const cost = (p: Passage) => (unit === "chars" ? p.text.length : estimateTokens(p.text));
  const kept: Passage[] = [];
  let spent = 0;
  for (const p of passages) {
    const c = cost(p);
    if (spent + c > budget) continue;
    spent += c;
    kept.push(p);
  }
  if (order === "score") return kept;
  const at = new Map(kept.map((p, i) => [p, i]));
  return [...kept].sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0) || (a.span?.start ?? Infinity) - (b.span?.start ?? Infinity) || at.get(a)! - at.get(b)!);
}

export interface RescoreOptions {
  /** The name the score goes under in `scores`. Default "rerank". */
  name?: string;
  /** Keep this many, best first. Default all that were scored. */
  keep?: number;
}

/**
 * Apply scores from a re-ranker to passages: sort best first, set `scores[name]` and `score`,
 * keep the top `keep`. `scores` is a list of numbers (one per passage, in order), or a list of
 * `{ id | index, score }` (`relevance_score` too). With the second form, a passage the scorer
 * didn't mention is dropped, since it wasn't ranked.
 */
export function rescore(input: unknown, scores: unknown, options: RescoreOptions = {}): Passage[] {
  const name = options.name ?? "rerank";
  if (!name || typeof name !== "string") throw bad("System.Rescore: name must be a non-empty string");
  if (input !== undefined && input !== null && !Array.isArray(input)) throw bad("System.Rescore takes a list of passages");
  const passages = ((input ?? []) as unknown[]).map((p, i) => toPassage(p, `System.Rescore item ${i}`));
  if (!Array.isArray(scores)) throw bad("System.Rescore needs scores: a list of numbers, or of { id, score }");
  const by = new Map<number, number>();
  if (scores.every((s) => typeof s === "number")) {
    if (scores.length !== passages.length) throw bad(`System.Rescore got ${scores.length} scores for ${passages.length} passages`);
    scores.forEach((s, i) => by.set(i, s as number));
  } else {
    const index = new Map(passages.map((p, i) => [p.id, i]));
    for (const [n, s] of scores.entries()) {
      if (!isObject(s)) throw bad(`System.Rescore: score ${n} should be a number or { id, score }`);
      const value = s.score ?? s.relevance_score;
      if (typeof value !== "number" || !Number.isFinite(value)) throw bad(`System.Rescore: score ${n} has no numeric score`);
      let at: number | undefined;
      if (typeof s.id === "string") {
        at = index.get(s.id);
        if (at === undefined) throw bad(`System.Rescore: scores name an id that isn't among the passages: "${s.id}"`);
      } else if (typeof s.index === "number" && Number.isInteger(s.index) && s.index >= 0 && s.index < passages.length) at = s.index;
      else throw bad(`System.Rescore: score ${n} needs an id (a passage's) or an index`);
      if (!by.has(at)) by.set(at, value);
    }
  }
  for (const v of by.values()) if (!Number.isFinite(v)) throw bad("System.Rescore: scores must be finite numbers");
  const ranked = [...by.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const kept = options.keep === undefined ? ranked : ranked.slice(0, Math.max(0, Math.floor(options.keep)));
  return kept.map(([i, value]) => {
    const p = passages[i]!;
    const s = round(value);
    return { ...p, score: s, scores: { ...(p.scores ?? {}), [name]: s } };
  });
}
