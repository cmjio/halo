/**
 * Output validation for `pipeline P(...) -> Type`: a declared schema, or a built-in
 * type like `Number` or `Array<String>`. `Result<T>` is checked as T; bare `Result`, `Any` and undeclared names aren't.
 *
 * Types (see ../parser/type-expr.ts):
 *   String, Number, Integer, Boolean, Array / List (optionally `Array<T>`), Object / JSON / Any,
 *   Image / Document / Audio / Video, or another schema's name (nested);
 *   `T?`        the value may be missing or null;
 *   `"a" | "b"` one of these strings (an enum);
 *   `A | B`     one of several types. For schemas that each have a field holding one fixed string
 *               (`kind: "approved"`), that field picks the member, so an error names the right one.
 * `schema Name = <type>` gives a name to any of these.
 */

import { SCHEMA_TYPES, includes } from "../parser/builtins.js";
import { formatTypeExpr, literalOf, parseTypeExpr, type TypeExpr, type TypeTerm } from "../parser/type-expr.js";
import type { SchemaDeclaration } from "../parser/types.js";
import { SchemaValidationError } from "./errors.js";
import { parseOutput } from "./values.js";
import { isMediaRef, MEDIA_TYPES } from "./media-ref.js";
import { passageProblem } from "./retrieval/passage.js";

type Lookup = (name: string) => SchemaDeclaration | undefined;

/** How many names standing for names (`schema A = B`, `schema B = A`) are followed before giving up. */
const MAX_ALIAS_DEPTH = 32;

function describe(v: unknown): string {
  if (v === null) return "null";
  if (v === undefined) return "nothing";
  if (Array.isArray(v)) return "a list";
  return typeof v === "object" ? "an object" : `a ${typeof v} (${JSON.stringify(v)?.slice(0, 40)})`;
}

/** A value as it reads in a message about literals: strings quoted, the rest as `describe` says. */
function shown(v: unknown): string {
  return typeof v === "string" ? JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}...` : v) : describe(v);
}

function termName(term: TypeTerm): string {
  return formatTypeExpr({ terms: [term], optional: false });
}

/** The member of a union of schemas a value belongs to is told by one field every member has, holding a different fixed string each. */
export function unionTag(terms: TypeTerm[], lookup: Lookup): { tag: string; members: Array<{ schema: SchemaDeclaration; value: string }> } | undefined {
  const schemas: SchemaDeclaration[] = [];
  for (const term of terms) {
    if (term.kind !== "named" || term.args.length) continue;
    const schema = lookup(term.name);
    if (schema && schema.alias === undefined) schemas.push(schema);
  }
  if (schemas.length < 2) return undefined;
  for (const field of schemas[0]!.fields) {
    const values = schemas.map((s) => {
      const f = s.fields.find((x) => x.name === field.name);
      return f ? literalOf(f.type) : undefined;
    });
    if (values.every((v) => v !== undefined) && new Set(values).size === values.length) {
      return { tag: field.name, members: schemas.map((schema, i) => ({ schema, value: values[i]! })) };
    }
  }
  return undefined;
}

/** Returns a problem description, or undefined when `value` matches `type`. */
function check(value: unknown, type: string | TypeExpr, path: string, lookup: Lookup, depth = 0): string | undefined {
  const t = typeof type === "string" ? parseTypeExpr(type) : type;
  if (t.optional && (value === undefined || value === null)) return undefined;
  if (depth > MAX_ALIAS_DEPTH) return undefined; // a name that stands for itself: the validator reports it
  if (t.terms.length === 1) return checkTerm(value, t.terms[0]!, path, lookup, depth);
  return checkUnion(value, t, path, lookup, depth);
}

function checkUnion(value: unknown, type: TypeExpr, path: string, lookup: Lookup, depth: number): string | undefined {
  for (const term of type.terms) if (checkTerm(value, term, path, lookup, depth) === undefined) return undefined;
  const where = path || "output";
  const literals = type.terms.filter((t): t is Extract<TypeTerm, { kind: "literal" }> => t.kind === "literal");
  if (literals.length === type.terms.length) {
    const wanted = literals.map((l) => JSON.stringify(l.value));
    const near = typeof value === "string" ? literals.find((l) => l.value.trim().toLowerCase() === value.trim().toLowerCase()) : undefined;
    return `${where} should be one of ${wanted.join(", ")}, got ${shown(value)}${near ? ` (did you mean ${JSON.stringify(near.value)}?)` : ""}`;
  }
  const tagged = unionTag(type.terms, lookup);
  if (tagged && value !== null && typeof value === "object" && !Array.isArray(value)) {
    const given = (value as Record<string, unknown>)[tagged.tag];
    const member = tagged.members.find((m) => m.value === given);
    // The member it says it is: its own problem is the useful one ("missing field reason").
    if (member) return checkObject(value, member.schema, path, lookup, depth);
    const names = tagged.members.map((m) => m.schema.name).join(" or ");
    const tags = tagged.members.map((m) => JSON.stringify(m.value)).join(" | ");
    return `${where} should be ${names} (${tagged.tag}: ${tags}), got ${tagged.tag} ${given === undefined ? "missing" : shown(given)}`;
  }
  return `${where} should be ${type.terms.map(termName).join(" or ")}, got ${describe(value)}`;
}

function checkTerm(value: unknown, term: TypeTerm, path: string, lookup: Lookup, depth: number): string | undefined {
  if (term.kind === "literal") {
    return value === term.value ? undefined : `${path || "output"} should be ${JSON.stringify(term.value)}, got ${shown(value)}`;
  }
  const base = term.name;
  const args = term.args;
  switch (base) {
    case "String":
      return typeof value === "string" ? undefined : `${path} should be a String, got ${describe(value)}`;
    case "Number":
      return typeof value === "number" && Number.isFinite(value) ? undefined : `${path} should be a Number, got ${describe(value)}`;
    case "Integer":
      return Number.isInteger(value) ? undefined : `${path} should be an Integer, got ${describe(value)}`;
    case "Boolean":
      return typeof value === "boolean" ? undefined : `${path} should be a Boolean, got ${describe(value)}`;
    case "Array":
    case "List": {
      if (!Array.isArray(value)) return `${path} should be a list, got ${describe(value)}`;
      if (!args[0]) return undefined;
      for (const [i, item] of value.entries()) {
        const problem = check(item, args[0], `${path}[${i}]`, lookup, depth);
        if (problem) return problem;
      }
      return undefined;
    }
    case "Object":
    case "JSON":
    case "Map":
      return value !== null && typeof value === "object" && !Array.isArray(value) ? undefined : `${path} should be an object, got ${describe(value)}`;
    case "Any":
      return undefined;
    case "Result":
      return args[0] ? check(value, args[0], path, lookup, depth) : undefined;
  }
  const schema = lookup(base);
  // A file, unless the program has its own schema of that name.
  if (!schema && base === "Passage") return passageProblem(value, path);
  const media = schema ? undefined : MEDIA_TYPES[base];
  if (media) return isMediaRef(value) && value.$media === media ? undefined : `${path} should be ${media === "image" || media === "audio" ? "an" : "a"} ${base}, got ${describe(value)}`;
  if (!schema) return undefined; // unknown types are not checked (the validator warns about them)
  // `schema Verdict = Approved | Rejected`: the name stands for the type.
  if (schema.alias !== undefined) return check(value, schema.alias, path, lookup, depth + 1);
  return checkObject(value, schema, path, lookup, depth);
}

function checkObject(value: unknown, schema: SchemaDeclaration, path: string, lookup: Lookup, depth = 0): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return `${path || "output"} should be an object matching ${schema.name}, got ${describe(value)}`;
  }
  const obj = value as Record<string, unknown>;
  for (const f of schema.fields) {
    const fieldPath = path ? `${path}.${f.name}` : f.name;
    // `T?` may be missing or null; a present value must still match.
    if (!(f.name in obj) || obj[f.name] === undefined) {
      if (parseTypeExpr(f.type).optional) continue;
      return `missing field "${fieldPath}"`;
    }
    const problem = check(obj[f.name], f.type, fieldPath, lookup, depth);
    if (problem) return problem;
  }
  return undefined;
}

/**
 * The ways a model's text answer could be read as a value: JSON, a number or boolean, the text
 * between quotes, or the text itself. The first that fits the type is the answer.
 */
function readings(text: string): unknown[] {
  const parsed = parseOutput(text);
  const t = text.trim();
  const out: unknown[] = [];
  if (typeof parsed !== "string") out.push(parsed);
  if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(t)) out.push(Number(t));
  if (/^(?:true|false)$/i.test(t)) out.push(t.toLowerCase() === "true");
  if (/^".*"$/s.test(t)) {
    try {
      out.push(JSON.parse(t));
    } catch {}
  }
  out.push(t);
  return out;
}

/** The first reading of `output` that fits `type`, or the problem with the first one. */
function readAs(type: TypeExpr, output: unknown, path: string, lookup: Lookup): { value: unknown } | { problem: string } {
  const options = typeof output === "string" ? readings(output) : [output];
  let first: string | undefined;
  for (const value of options) {
    const problem = check(value, type, path, lookup);
    if (!problem) return { value };
    first ??= problem;
  }
  return { problem: first ?? "no value" };
}

/**
 * Check `output` against `schema`. A string is parsed as JSON first (models
 * answer in text). Returns the parsed value; throws SchemaValidationError.
 */
export function validateSchema(schema: SchemaDeclaration, output: unknown, lookup: Lookup): unknown {
  // `schema Severity = "low" | "high"`: any type, so the answer can be a plain word, a number, or an object.
  if (schema.alias !== undefined) {
    const read = readAs(parseTypeExpr(schema.alias), output, "", lookup);
    if ("problem" in read) throw new SchemaValidationError(schema.name, read.problem);
    return read.value;
  }
  const value = typeof output === "string" ? parseOutput(output) : output;
  if (typeof value === "string") throw new SchemaValidationError(schema.name, `output is not JSON: ${JSON.stringify(value.slice(0, 80))}`);
  const problem = checkObject(value, schema, "", lookup);
  if (problem) throw new SchemaValidationError(schema.name, problem);
  return value;
}

/** A model answers in text: read it as the declared built-in type where it plainly is one ("42", "true", JSON). */
function fromText(text: string, base: string): unknown {
  const t = text.trim();
  switch (base) {
    case "Number":
    case "Integer":
      return /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(t) ? Number(t) : text;
    case "Boolean":
      return /^(?:true|false)$/i.test(t) ? t.toLowerCase() === "true" : text;
    case "Array":
    case "List":
    case "Object":
    case "JSON":
    case "Map":
      return parseOutput(text);
  }
  return text;
}

/**
 * Check a pipeline's output against its declared return type and return it (parsed
 * from text where the type calls for it). Throws SchemaValidationError on a mismatch.
 */
export function validateReturn(type: string, output: unknown, lookup: Lookup): unknown {
  if (!type) return output;
  const expr = parseTypeExpr(type);
  // `T?`: nothing at all is fine; anything else has to be a T.
  if (expr.optional && (output === undefined || output === null)) return output;
  const plain = formatTypeExpr({ ...expr, optional: false });
  const only = expr.terms.length === 1 ? expr.terms[0]! : undefined;
  // A union or a literal: read the answer every plausible way, take the first that fits.
  if (!only || only.kind === "literal") {
    const read = readAs({ ...expr, optional: false }, output, "output", lookup);
    if ("problem" in read) throw new SchemaValidationError(plain, read.problem);
    return read.value;
  }
  // `Result<T>` is the output checked as T; bare `Result` is unchecked.
  if (only.name === "Result" && only.args[0]) return validateReturn(formatTypeExpr(only.args[0]), output, lookup);
  const base = only.name;
  const schema = lookup(base);
  if (schema && !only.args.length) return validateSchema(schema, output, lookup);
  if (!schema && !includes(SCHEMA_TYPES, base)) return output; // undeclared names aren't checked (the validator warns)
  const value = typeof output === "string" ? fromText(output, base) : output;
  const problem = check(value, plain, "output", lookup);
  if (problem) throw new SchemaValidationError(plain, problem);
  return value;
}
