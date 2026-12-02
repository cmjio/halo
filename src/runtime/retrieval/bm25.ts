/**
 * Lexical search: Okapi BM25 over an in-memory inverted index.
 *
 * Tokens are lowercase letters and digits ("ERR-4012" is `err` and `4012`), with plurals folded
 * (`refunds` = `refund`, `policies` = `policy`). That is all the stemming there is: the point of
 * a lexical index next to a dense one is that exact words and codes match exactly.
 *
 * score(d, q) = Σ over query terms t of idf(t) · tf·(k1+1) / (tf + k1·(1 − b + b·|d|/avgdl)),
 * with idf(t) = ln(1 + (N − df + 0.5) / (df + 0.5)), which is never negative. Ties break by row
 * order, so a search over the same data always answers the same way.
 */

const K1 = 1.2;
const B = 0.75;

/** Fold a plural to its singular: ies→y, sses/xes/zes/ches/shes→ drop es, otherwise drop a final s (not ss, us, is). */
function singular(t: string): string {
  if (t.length <= 3 || /\d/.test(t)) return t;
  if (t.endsWith("ies") && t.length > 4) return `${t.slice(0, -3)}y`;
  if (/(?:ss|x|z|ch|sh)es$/.test(t)) return t.slice(0, -2);
  if (t.endsWith("s") && !/(?:ss|us|is)$/.test(t)) return t.slice(0, -1);
  return t;
}

export function lexicalTokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!raw) continue;
    // One letter is noise; one digit is not ("step 2").
    if (raw.length === 1 && !/\d/.test(raw)) continue;
    out.push(singular(raw));
  }
  return out;
}

export interface LexicalHit {
  row: number;
  score: number;
}

export class Bm25 {
  private postings = new Map<string, { rows: number[]; tfs: number[] }>();
  private lengths: number[] = [];
  private total = 0;

  /** The index over documents' token lists; a document's row is its position. */
  constructor(docs: string[][]) {
    docs.forEach((tokens, row) => {
      this.lengths.push(tokens.length);
      this.total += tokens.length;
      const counts = new Map<string, number>();
      for (const t of tokens) counts.set(t, (counts.get(t) ?? 0) + 1);
      for (const [term, tf] of counts) {
        let p = this.postings.get(term);
        if (!p) this.postings.set(term, (p = { rows: [], tfs: [] }));
        p.rows.push(row);
        p.tfs.push(tf);
      }
    });
  }

  get size(): number {
    return this.lengths.length;
  }

  /** The best `limit` rows for the query tokens (score above 0), best first. `allow` leaves rows out. */
  search(query: string[], limit: number, allow?: (row: number) => boolean): LexicalHit[] {
    const n = this.lengths.length;
    if (!n || !query.length || limit < 1) return [];
    const avg = this.total / n || 1;
    const scores = new Float64Array(n);
    for (const term of new Set(query)) {
      const p = this.postings.get(term);
      if (!p) continue;
      const idf = Math.log(1 + (n - p.rows.length + 0.5) / (p.rows.length + 0.5));
      for (let i = 0; i < p.rows.length; i++) {
        const tf = p.tfs[i]!;
        scores[p.rows[i]!]! += (idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * this.lengths[p.rows[i]!]!) / avg));
      }
    }
    const hits: LexicalHit[] = [];
    for (let row = 0; row < n; row++) if (scores[row]! > 0 && (!allow || allow(row))) hits.push({ row, score: scores[row]! });
    return hits.sort((a, b) => b.score - a.score || a.row - b.row).slice(0, limit);
  }
}
