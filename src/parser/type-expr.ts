/**
 * Written types, parsed. A type in a schema field, a pipeline parameter or a return type is kept as
 * text (`Array<String>`, `Severity?`, `"low" | "high"`, `Approved | Rejected`), and this reads it:
 *
 *   term      a quoted string (the type that accepts exactly that string), or a name with optional
 *             arguments: `String`, `Array<Finding>`, `Map<String, "a" | "b">`
 *   union     terms joined by `|`: `"low" | "high"`, `Approved | Rejected`
 *   optional  a trailing `?` on a whole type: the value may be missing or null. It belongs to the
 *             whole union, so `"a" | "b"?` is an optional "a" or "b"
 *
 * It never throws: text it can't read comes back as one name, which the validator already reports.
 * Pure, so the parser, validator, runtime, MCP server and editors share it.
 */

export type TypeTerm = { kind: "literal"; value: string } | { kind: "named"; name: string; args: TypeExpr[] };

export interface TypeExpr {
  terms: TypeTerm[];
  optional: boolean;
}

const cache = new Map<string, TypeExpr>();

class Unreadable extends Error {}

class Reader {
  private i = 0;
  constructor(private text: string) {}

  read(): TypeExpr {
    const type = this.union();
    this.space();
    if (this.i < this.text.length) throw new Unreadable();
    return type;
  }

  private space() {
    while (this.i < this.text.length && /\s/.test(this.text[this.i]!)) this.i++;
  }

  private peek(): string {
    this.space();
    return this.text[this.i] ?? "";
  }

  private union(): TypeExpr {
    const terms = [this.term()];
    while (this.peek() === "|") {
      this.i++;
      terms.push(this.term());
    }
    let optional = false;
    if (this.peek() === "?") {
      this.i++;
      optional = true;
    }
    return { terms, optional };
  }

  private term(): TypeTerm {
    if (this.peek() === '"') return { kind: "literal", value: this.string() };
    const m = /[A-Za-z_][\w.]*/y;
    m.lastIndex = this.i;
    const hit = m.exec(this.text);
    if (!hit) throw new Unreadable();
    this.i += hit[0].length;
    const args: TypeExpr[] = [];
    if (this.peek() === "<") {
      this.i++;
      args.push(this.union());
      while (this.peek() === ",") {
        this.i++;
        args.push(this.union());
      }
      if (this.peek() !== ">") throw new Unreadable();
      this.i++;
    }
    return { kind: "named", name: hit[0], args };
  }

  private string(): string {
    const start = this.i;
    this.i++;
    while (this.i < this.text.length && this.text[this.i] !== '"') this.i += this.text[this.i] === "\\" ? 2 : 1;
    if (this.text[this.i] !== '"') throw new Unreadable();
    this.i++;
    try {
      return JSON.parse(this.text.slice(start, this.i)) as string;
    } catch {
      throw new Unreadable();
    }
  }
}

/** A written type as a tree. Unreadable text comes back as a single name. */
export function parseTypeExpr(text: string): TypeExpr {
  const hit = cache.get(text);
  if (hit) return hit;
  let type: TypeExpr;
  try {
    type = new Reader(text).read();
  } catch (err) {
    if (!(err instanceof Unreadable)) throw err;
    type = { terms: [{ kind: "named", name: text.trim(), args: [] }], optional: false };
  }
  if (cache.size > 4000) cache.clear();
  cache.set(text, type);
  return type;
}

/** The text of a type, normalised: `Array<String>`, `"low" | "high"?`. */
export function formatTypeExpr(type: TypeExpr): string {
  const terms = type.terms.map((t) => (t.kind === "literal" ? JSON.stringify(t.value) : t.args.length ? `${t.name}<${t.args.map(formatTypeExpr).join(", ")}>` : t.name));
  return `${terms.join(" | ")}${type.optional ? "?" : ""}`;
}

/** Whether a type allows a missing or null value (`T?`). */
export function isOptionalType(text: string): boolean {
  return parseTypeExpr(text).optional;
}

/** The same type without its `?`. */
export function withoutOptional(text: string): string {
  const type = parseTypeExpr(text);
  return type.optional ? formatTypeExpr({ ...type, optional: false }) : text;
}

/** Every name a type mentions, at any depth (`Array<Finding>` mentions Array and Finding), once each. */
export function typeNames(text: string): string[] {
  const out = new Set<string>();
  const visit = (t: TypeExpr) => {
    for (const term of t.terms) {
      if (term.kind !== "named") continue;
      out.add(term.name);
      term.args.forEach(visit);
    }
  };
  visit(parseTypeExpr(text));
  return [...out];
}

/** The single name a plain type is (`Image`, `Image?`, `Result<Image>` is Image), or undefined for a union or a literal. */
export function plainTypeName(text: string): string | undefined {
  const type = parseTypeExpr(text);
  if (type.terms.length !== 1) return undefined;
  const term = type.terms[0]!;
  if (term.kind !== "named") return undefined;
  if (term.name === "Result" && term.args.length === 1) return plainTypeName(formatTypeExpr(term.args[0]!));
  return term.name;
}

/** The type of a literal-valued tag field: the one string, when `type` is exactly one literal. */
export function literalOf(text: string): string | undefined {
  const type = parseTypeExpr(text);
  const term = type.terms[0];
  return type.terms.length === 1 && !type.optional && term?.kind === "literal" ? term.value : undefined;
}
