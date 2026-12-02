/**
 * The `Index` store's engine, on bun:sqlite: documents chunked into passages, each with a dense
 * vector, searched by BM25, by vector, or by both fused (reciprocal rank fusion).
 *
 * One file (`.halo/index.sqlite`) holds every index, in these tables (PRAGMA user_version = 1):
 *
 *   idx_versions  (name, version)         one row per index and recipe; `generation` counts its writes
 *   idx_docs      (name, version, doc)    the document's text and content hash
 *   idx_passages  (rowid; name, version)  a passage, its span, heading, tags and vector
 *
 * `version` is a hash of the recipe (chunker settings, embedding model, lexical on or off), so
 * changing the recipe starts a new, empty version beside the old one instead of mixing vectors or
 * chunks of two kinds. Searches use the version the declaration names. This file is separate from
 * VectorStore's `.halo/vectors.sqlite`, whose layout is untouched.
 *
 * Search state (the BM25 index, the vector matrix) is built in memory from a version's rows on
 * the first search after a write, found by comparing `generation`, so another process's writes
 * are noticed too.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { HaloError } from "../errors.js";
import { embed as hashedVector } from "../vectors.js";
import { Bm25, lexicalTokens } from "./bm25.js";
import { chunkText, type ChunkBy } from "./chunk.js";
import { fuse, round } from "./fusion.js";
import { passageId, toPassage, type Passage } from "./passage.js";

const SCHEMA_VERSION = 1;

export interface IndexRecipe {
  chunk: ChunkBy;
  size: number;
  overlap: number;
  unit: "tokens" | "chars";
  /** "hashed" for the built-in vectors, else "provider/model". */
  embeddings: string;
  dimensions?: number;
  lexical: boolean;
}

/** Makes the vectors for a recipe. `model` is stored beside them. */
export interface Embedder {
  model: string;
  embed(texts: string[], purpose: "document" | "query"): Promise<Float32Array[]>;
}

export const hashedEmbedder: Embedder = { model: "hashed", embed: async (texts) => texts.map(hashedVector) };

/** The version a recipe stores under: the same settings always give the same name. */
export function recipeVersion(r: IndexRecipe): string {
  const canon = JSON.stringify([r.chunk, r.size, r.overlap, r.unit, r.embeddings, r.dimensions ?? null, r.lexical]);
  return new Bun.CryptoHasher("sha256").update(canon).digest("hex").slice(0, 12);
}

export type SearchMode = "dense" | "lexical" | "hybrid";

export interface IndexSearch {
  query: string;
  mode?: SearchMode;
  limit?: number;
  /** How many each retriever contributes before fusing and cutting. Default max(50, 5 × limit). */
  candidates?: number;
  /** RRF's constant. Default 60. */
  k?: number;
  /** Applies to the final `score`: cosine for dense, BM25 for lexical, the (small) RRF score for hybrid. */
  minScore?: number;
  tags?: string[];
  excludeTags?: string[];
}

export interface IngestInput {
  doc: string;
  /** Raw text, chunked by the recipe. */
  text?: string;
  /** Passages to store as given (the recipe's chunker is skipped), as text or objects with text; `text` may come with them, to expand against. */
  passages?: unknown[];
  source?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface IngestResult {
  doc: string;
  status: "added" | "changed" | "unchanged";
  passages: number;
  embedded: number;
  version: string;
}

interface Row {
  id: string;
  doc: string;
  ord: number;
  text: string;
  start: number | null;
  end: number | null;
  heading: string[];
  tags: string[];
  metadata: Record<string, unknown>;
  source: string;
}

interface Snapshot {
  generation: number;
  rows: Row[];
  dims: number;
  matrix: Float32Array;
  bm25?: Bm25;
}

/** What gets embedded and tokenized for a passage: its heading path, then its text. */
export const indexedText = (heading: string[] | undefined, text: string): string => (heading?.length ? `${heading.join(" > ")}\n${text}` : text);

const sha = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");

const rowPassage = (r: Row): Passage => ({
  id: r.id,
  text: r.text,
  source: r.source,
  doc: r.doc,
  ...(r.start !== null && r.end !== null ? { span: { start: r.start, end: r.end } } : {}),
  ...(r.heading.length ? { heading: r.heading } : {}),
  ...(r.tags.length ? { tags: r.tags } : {}),
  ...(Object.keys(r.metadata).length ? { metadata: r.metadata } : {}),
});

export class LocalIndex {
  private db: Database;
  private snapshots = new Map<string, Snapshot>();

  constructor(path = ".halo/index.sqlite") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.run("PRAGMA journal_mode = WAL");
    const have = (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (have > SCHEMA_VERSION) throw new HaloError(`${path} was written by a newer Halo (index schema ${have}, this one reads ${SCHEMA_VERSION}); upgrade Halo or use another indexPath`, { code: "INDEX_SCHEMA" });
    this.db.run(`CREATE TABLE IF NOT EXISTS idx_versions (
      name TEXT NOT NULL, version TEXT NOT NULL, recipe TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
      PRIMARY KEY (name, version))`);
    this.db.run(`CREATE TABLE IF NOT EXISTS idx_docs (
      name TEXT NOT NULL, version TEXT NOT NULL, doc TEXT NOT NULL,
      hash TEXT NOT NULL, source TEXT NOT NULL, text TEXT NOT NULL,
      tags TEXT NOT NULL, metadata TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (name, version, doc))`);
    this.db.run(`CREATE TABLE IF NOT EXISTS idx_passages (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL, version TEXT NOT NULL, doc TEXT NOT NULL, ord INTEGER NOT NULL,
      pid TEXT NOT NULL, text TEXT NOT NULL, span_start INTEGER, span_end INTEGER,
      heading TEXT NOT NULL, tags TEXT NOT NULL, metadata TEXT NOT NULL,
      model TEXT NOT NULL, dims INTEGER NOT NULL, embedding BLOB NOT NULL)`);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_passages_doc ON idx_passages (name, version, doc, ord)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_passages_pid ON idx_passages (name, version, pid)");
    this.db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  close(): void {
    this.db.close();
  }

  // ── Writing ──

  /**
   * Add or replace one document. A document whose content hash matches what is stored is left
   * alone and embeds nothing. Otherwise its old passages are replaced in one transaction, after
   * the new ones are made and embedded, so a failed embedding changes nothing.
   */
  async ingest(name: string, recipe: IndexRecipe, embedder: () => Embedder, input: IngestInput): Promise<IngestResult> {
    const version = recipeVersion(recipe);
    const { doc } = input;
    if (!doc) throw new HaloError("Index.ingest needs a doc: (the document's key)", { code: "TOOL_ARGUMENT" });
    if (input.text === undefined && !input.passages) throw new HaloError("Index.ingest needs text: or passages:", { code: "TOOL_ARGUMENT" });
    const source = input.source ?? doc;
    const hash = sha(JSON.stringify([input.text ?? null, input.passages ?? null, source, input.tags ?? [], input.metadata ?? {}]));
    const stored = this.db.query("SELECT hash FROM idx_docs WHERE name = ? AND version = ? AND doc = ?").get(name, version, doc) as { hash: string } | null;
    if (stored?.hash === hash) {
      const n = (this.db.query("SELECT COUNT(*) AS n FROM idx_passages WHERE name = ? AND version = ? AND doc = ?").get(name, version, doc) as { n: number }).n;
      return { doc, status: "unchanged", passages: n, embedded: 0, version };
    }

    let passages: Passage[];
    if (input.passages) {
      const seen = new Set<string>();
      passages = input.passages.map((raw, i) => {
        const p = toPassage(raw, `Index.ingest passages[${i}]`);
        // An id the author gave is kept; the one toPassage derives is replaced by one that includes the doc and version.
        const given = typeof raw === "object" && raw !== null && typeof (raw as { id?: unknown }).id === "string" && (raw as { id: string }).id ? (raw as { id: string }).id : undefined;
        const id = given ?? passageId(version, doc, i, p.text);
        if (seen.has(id)) throw new HaloError(`Index.ingest: two passages of "${doc}" have the id "${id}"`, { code: "TOOL_ARGUMENT" });
        seen.add(id);
        return { ...p, id, doc, source: p.source || source, tags: [...new Set([...(input.tags ?? []), ...(p.tags ?? [])])], metadata: { ...input.metadata, ...p.metadata } };
      });
    } else {
      passages = chunkText(input.text!, { by: recipe.chunk, size: recipe.size, overlap: recipe.overlap, unit: recipe.unit, source, doc, version, tags: input.tags, metadata: input.metadata });
    }

    let vectors: Float32Array[] = [];
    let model = "";
    if (passages.length) {
      const e = embedder();
      model = e.model;
      vectors = await e.embed(passages.map((p) => indexedText(p.heading, p.text)), "document");
      if (vectors.length !== passages.length) throw new HaloError(`Index.ingest: the embedder returned ${vectors.length} vectors for ${passages.length} passages`);
      const dims = vectors[0]!.length;
      if (!dims || vectors.some((v) => v.length !== dims)) throw new HaloError("Index.ingest: the embedder returned vectors of different sizes");
    }

    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db.query("INSERT OR IGNORE INTO idx_versions (name, version, recipe, generation, created_at) VALUES (?, ?, ?, 0, ?)").run(name, version, JSON.stringify(recipe), now);
      this.db.query("DELETE FROM idx_passages WHERE name = ? AND version = ? AND doc = ?").run(name, version, doc);
      this.db.query("DELETE FROM idx_docs WHERE name = ? AND version = ? AND doc = ?").run(name, version, doc);
      this.db
        .query("INSERT INTO idx_docs (name, version, doc, hash, source, text, tags, metadata, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(name, version, doc, hash, source, input.text ?? "", JSON.stringify(input.tags ?? []), JSON.stringify(input.metadata ?? {}), now);
      const insert = this.db.query(
        "INSERT INTO idx_passages (name, version, doc, ord, pid, text, span_start, span_end, heading, tags, metadata, model, dims, embedding) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      passages.forEach((p, ord) => {
        const v = vectors[ord]!;
        insert.run(name, version, doc, ord, p.id, p.text, p.span?.start ?? null, p.span?.end ?? null, JSON.stringify(p.heading ?? []), JSON.stringify(p.tags ?? []), JSON.stringify(p.metadata ?? {}), model, v.length, new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      });
      this.db.query("UPDATE idx_versions SET generation = generation + 1 WHERE name = ? AND version = ?").run(name, version);
    })();
    return { doc, status: stored ? "changed" : "added", passages: passages.length, embedded: passages.length, version };
  }

  /** Remove documents (by key, or all with every one of `tags`) from every version of the index. */
  forget(name: string, filter: { doc?: string; tags?: string[] }): { removed: number; passages: number } {
    const rows = this.db.query("SELECT version, doc, tags FROM idx_docs WHERE name = ?").all(name) as Array<{ version: string; doc: string; tags: string }>;
    const hit = rows.filter((r) => (filter.doc !== undefined ? r.doc === filter.doc : filter.tags?.length ? filter.tags.every((t) => (JSON.parse(r.tags) as string[]).includes(t)) : false));
    let passages = 0;
    const docs = new Set<string>();
    this.db.transaction(() => {
      const versions = new Set<string>();
      for (const r of hit) {
        passages += this.db.query("DELETE FROM idx_passages WHERE name = ? AND version = ? AND doc = ?").run(name, r.version, r.doc).changes;
        this.db.query("DELETE FROM idx_docs WHERE name = ? AND version = ? AND doc = ?").run(name, r.version, r.doc);
        versions.add(r.version);
        docs.add(r.doc);
      }
      for (const v of versions) this.db.query("UPDATE idx_versions SET generation = generation + 1 WHERE name = ? AND version = ?").run(name, v);
    })();
    return { removed: docs.size, passages };
  }

  /** Delete every version of the index except `keep`. */
  prune(name: string, keep: string): { versions: number; passages: number } {
    let passages = 0;
    let versions = 0;
    this.db.transaction(() => {
      passages = this.db.query("DELETE FROM idx_passages WHERE name = ? AND version != ?").run(name, keep).changes;
      this.db.query("DELETE FROM idx_docs WHERE name = ? AND version != ?").run(name, keep);
      versions = this.db.query("DELETE FROM idx_versions WHERE name = ? AND version != ?").run(name, keep).changes;
    })();
    for (const key of this.snapshots.keys()) if (key.startsWith(`${name}\0`) && key !== `${name}\0${keep}`) this.snapshots.delete(key);
    return { versions, passages };
  }

  // ── Reading ──

  count(name: string, version: string): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM idx_passages WHERE name = ? AND version = ?").get(name, version) as { n: number }).n;
  }

  docs(name: string, version: string): Array<{ doc: string; hash: string; source: string; tags: string[]; passages: number }> {
    const rows = this.db
      .query(
        `SELECT d.doc, d.hash, d.source, d.tags, (SELECT COUNT(*) FROM idx_passages p WHERE p.name = d.name AND p.version = d.version AND p.doc = d.doc) AS n
         FROM idx_docs d WHERE d.name = ? AND d.version = ? ORDER BY d.doc`,
      )
      .all(name, version) as Array<{ doc: string; hash: string; source: string; tags: string; n: number }>;
    return rows.map((r) => ({ doc: r.doc, hash: r.hash, source: r.source, tags: JSON.parse(r.tags), passages: r.n }));
  }

  /** The other versions of this index in the file, with their passage counts. */
  versions(name: string): Array<{ version: string; passages: number; recipe: IndexRecipe }> {
    const rows = this.db.query("SELECT version, recipe FROM idx_versions WHERE name = ? ORDER BY rowid").all(name) as Array<{ version: string; recipe: string }>;
    return rows.map((r) => ({ version: r.version, recipe: JSON.parse(r.recipe), passages: this.count(name, r.version) }));
  }

  private snapshot(name: string, version: string): Snapshot | undefined {
    const g = this.db.query("SELECT generation FROM idx_versions WHERE name = ? AND version = ?").get(name, version) as { generation: number } | null;
    const key = `${name}\0${version}`;
    if (!g) {
      this.snapshots.delete(key);
      return undefined;
    }
    const cached = this.snapshots.get(key);
    if (cached?.generation === g.generation) return cached;
    const raw = this.db
      .query(
        `SELECT p.pid, p.doc, p.ord, p.text, p.span_start, p.span_end, p.heading, p.tags, p.metadata, p.dims, p.embedding, d.source
         FROM idx_passages p JOIN idx_docs d ON d.name = p.name AND d.version = p.version AND d.doc = p.doc
         WHERE p.name = ? AND p.version = ? ORDER BY p.rowid`,
      )
      .all(name, version) as any[];
    const dims = raw[0]?.dims ?? 0;
    const matrix = new Float32Array(raw.length * dims);
    const rows: Row[] = raw.map((r, i) => {
      if (r.dims !== dims) throw new HaloError(`Index "${name}": passages of one version have vectors of different sizes (${r.dims} and ${dims})`, { code: "VECTOR_MODEL_MISMATCH" });
      const bytes = new Uint8Array(r.embedding);
      matrix.set(new Float32Array(bytes.buffer, bytes.byteOffset, dims), i * dims);
      return { id: r.pid, doc: r.doc, ord: r.ord, text: r.text, start: r.span_start, end: r.span_end, heading: JSON.parse(r.heading), tags: JSON.parse(r.tags), metadata: JSON.parse(r.metadata), source: r.source };
    });
    const recipe = JSON.parse((this.db.query("SELECT recipe FROM idx_versions WHERE name = ? AND version = ?").get(name, version) as { recipe: string }).recipe) as IndexRecipe;
    const snap: Snapshot = { generation: g.generation, rows, dims, matrix, ...(recipe.lexical ? { bm25: new Bm25(rows.map((r) => lexicalTokens(indexedText(r.heading, r.text)))) } : {}) };
    this.snapshots.set(key, snap);
    return snap;
  }

  async search(name: string, recipe: IndexRecipe, embedder: () => Embedder, q: IndexSearch): Promise<Passage[]> {
    const mode = q.mode ?? (recipe.lexical ? "hybrid" : "dense");
    if (mode !== "dense" && mode !== "lexical" && mode !== "hybrid") throw new HaloError(`Index.search: mode must be "dense", "lexical" or "hybrid", got "${String(mode)}"`, { code: "TOOL_ARGUMENT" });
    if (mode !== "dense" && !recipe.lexical) throw new HaloError(`Index "${name}" was declared with lexical: false, so mode "${mode}" has nothing to search; use mode: "dense" or declare it with lexical: true`, { code: "TOOL_ARGUMENT" });
    const limit = Math.floor(q.limit ?? 10);
    if (limit < 1) return [];
    const candidates = Math.max(limit, Math.floor(q.candidates ?? Math.max(50, limit * 5)));
    const snap = this.snapshot(name, recipeVersion(recipe));
    if (!snap || !snap.rows.length) return [];

    const need = q.tags?.length ? q.tags : undefined;
    const skip = q.excludeTags?.length ? q.excludeTags : undefined;
    const allow = need || skip ? (row: number) => (!need || need.every((t) => snap.rows[row]!.tags.includes(t))) && (!skip || !skip.some((t) => snap.rows[row]!.tags.includes(t))) : undefined;
    const make = (row: number, scores: Record<string, number>, score: number): Passage => ({ ...rowPassage(snap.rows[row]!), score, scores });

    let lexical: Passage[] = [];
    if (mode !== "dense") {
      lexical = snap.bm25!.search(lexicalTokens(q.query), candidates, allow).map((h) => make(h.row, { lexical: round(h.score, 4) }, round(h.score, 4)));
    }
    let dense: Passage[] = [];
    if (mode !== "lexical") {
      const [qv] = await embedder().embed([q.query], "query");
      if (!qv || qv.length !== snap.dims) throw new HaloError(`Index "${name}" holds ${snap.dims}-dimension vectors, but the query was embedded as ${qv?.length ?? 0} dimensions; was the embedding model changed under the same recipe?`, { code: "VECTOR_MODEL_MISMATCH" });
      const scored: Array<{ row: number; score: number }> = [];
      for (let row = 0; row < snap.rows.length; row++) {
        if (allow && !allow(row)) continue;
        let dot = 0;
        const o = row * snap.dims;
        for (let d = 0; d < snap.dims; d++) dot += qv[d]! * snap.matrix[o + d]!;
        const score = round(dot, 4);
        // A vector no closer than "unrelated" isn't a candidate for fusion either.
        if (score > 0) scored.push({ row, score });
      }
      dense = scored.sort((a, b) => b.score - a.score || a.row - b.row).slice(0, candidates).map((h) => make(h.row, { dense: h.score }, h.score));
    }

    const ranked = mode === "dense" ? dense : mode === "lexical" ? lexical : fuse([dense, lexical], { k: q.k });
    const min = q.minScore ?? 0;
    return ranked.filter((p) => (p.score ?? 0) >= min).slice(0, limit);
  }

  /**
   * Swap passages for more of their document: `neighbors` passages either side, their whole
   * `section` (the passages sharing a heading path), or the whole `doc`. Windows that overlap are
   * merged into one passage whose text is the document's own text over the union of the spans,
   * scored as its best hit. A passage that isn't in this index passes through unchanged.
   */
  expand(name: string, recipe: IndexRecipe, hits: Passage[], how: { to?: "section" | "doc"; neighbors?: number }): Passage[] {
    const version = recipeVersion(recipe);
    type Win = { doc: string; from: number; to: number; best: number; first: number; scores: Record<string, number> };
    const out: Array<{ at: number; passage: Passage }> = [];
    const wins: Win[] = [];
    const lookup = this.db.query("SELECT doc, ord, heading FROM idx_passages WHERE name = ? AND version = ? AND pid = ?");
    const ordsOf = this.db.query("SELECT ord, heading FROM idx_passages WHERE name = ? AND version = ? AND doc = ? ORDER BY ord");
    hits.forEach((hit, i) => {
      const at = lookup.get(name, version, hit.id) as { doc: string; ord: number; heading: string } | null;
      if (!at) return void out.push({ at: i, passage: hit });
      const all = ordsOf.all(name, version, at.doc) as Array<{ ord: number; heading: string }>;
      let from = at.ord;
      let to = at.ord;
      if (how.neighbors !== undefined) {
        from = Math.max(0, at.ord - how.neighbors);
        to = Math.min(all.length - 1, at.ord + how.neighbors);
      } else if (how.to === "doc") {
        from = 0;
        to = all.length - 1;
      } else if (how.to === "section" && JSON.parse(at.heading).length) {
        const same = all.filter((r) => r.heading === at.heading).map((r) => r.ord);
        from = Math.min(...same);
        to = Math.max(...same);
      }
      wins.push({ doc: at.doc, from, to, best: hit.score ?? 0, first: i, scores: { ...hit.scores } });
    });
    // Merge windows of a document that overlap.
    wins.sort((a, b) => (a.doc < b.doc ? -1 : a.doc > b.doc ? 1 : a.from - b.from));
    const merged: Win[] = [];
    for (const w of wins) {
      const last = merged[merged.length - 1];
      if (last && last.doc === w.doc && w.from <= last.to) {
        last.to = Math.max(last.to, w.to);
        last.first = Math.min(last.first, w.first);
        if (w.best > last.best) last.best = w.best;
        for (const [k, v] of Object.entries(w.scores)) last.scores[k] = Math.max(last.scores[k] ?? -Infinity, v);
      } else merged.push({ ...w });
    }
    const select = this.db.query("SELECT pid, text, span_start, span_end, heading, tags, metadata FROM idx_passages WHERE name = ? AND version = ? AND doc = ? AND ord BETWEEN ? AND ? ORDER BY ord");
    const docRow = this.db.query("SELECT source, text FROM idx_docs WHERE name = ? AND version = ? AND doc = ?");
    for (const w of merged) {
      const rows = select.all(name, version, w.doc, w.from, w.to) as any[];
      const d = docRow.get(name, version, w.doc) as { source: string; text: string };
      const first = rows[0];
      const spans = rows.every((r) => r.span_start !== null && r.span_end !== null);
      const start = spans ? Math.min(...rows.map((r) => r.span_start)) : undefined;
      const end = spans ? Math.max(...rows.map((r) => r.span_end)) : undefined;
      const sliced = spans && d.text && end! <= d.text.length ? d.text.slice(start, end) : undefined;
      const single = rows.length === 1;
      const text = single ? first.text : sliced ?? rows.map((r) => r.text).join("\n\n");
      const heading = JSON.parse(first.heading) as string[];
      const tags = JSON.parse(first.tags) as string[];
      const metadata = JSON.parse(first.metadata) as Record<string, unknown>;
      const score = round(w.best, 6);
      out.push({
        at: w.first,
        passage: {
          id: single ? first.pid : passageId(version, w.doc, sliced !== undefined ? start : `ord${w.from}`, sliced !== undefined ? end : `ord${w.to}`),
          text,
          source: d.source,
          doc: w.doc,
          ...(sliced !== undefined || (single && spans) ? { span: { start: start!, end: end! } } : {}),
          ...(heading.length ? { heading } : {}),
          ...(w.best || Object.keys(w.scores).length ? { score, scores: w.scores } : {}),
          ...(tags.length ? { tags } : {}),
          ...(Object.keys(metadata).length ? { metadata } : {}),
        },
      });
    }
    return out.sort((a, b) => a.at - b.at).map((o) => o.passage);
  }
}
