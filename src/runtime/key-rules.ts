/**
 * The Key tool's declarations, without the crypto (see keys.ts): what a `Key(...)` may say, and
 * where its key is read from. No node:* imports: validate (which the playground bundles) uses this.
 *
 *   tool Deploy : Key(source: "keychain", alg: "Ed25519")
 *   tool Hooks  : Key(source: "env", alg: "HS256")                  reads HALO_KEY_HOOKS
 *   tool Vendor : Key(source: "1password", op: "op://Shared/Vendor/private key", alg: "ES256")
 */

import { HaloError } from "./errors.js";

export const KEY_ALGS = ["Ed25519", "ES256", "RS256", "HS256"] as const;
export type KeyAlg = (typeof KEY_ALGS)[number];

export const KEY_SOURCES = ["keychain", "1password", "env", "mock"] as const;
export type KeySource = (typeof KEY_SOURCES)[number];

/** The settings a Key declaration takes. */
export const KEY_SETTINGS = ["source", "alg", "item", "op", "serve"] as const;

/** The Keychain service every key is stored under (the wallet's is "halo-wallet"). */
export const KEYS_KEYCHAIN_SERVICE = "halo-keys";

/** Variables named like this move out of Halo's environment into the Key tool when it starts. */
export const KEY_ENV_PREFIX = "HALO_KEY_";

/** HALO_KEY_<ITEM>, for source: "env". */
export const keyEnvName = (item: string) => `${KEY_ENV_PREFIX}${item.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;

export interface KeyDecl {
  name: string;
  source: KeySource;
  alg: KeyAlg;
  /** The Keychain account, or the name in HALO_KEY_<NAME> (default: the declaration's name). */
  item: string;
  /** For source "1password": the op:// reference. */
  op?: string;
  /** May be used while Halo serves pipelines to others (halo serve, halo mcp). */
  serve: boolean;
}

const ITEM = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const OP_REF = /^op:\/\/[^/\s]+\/[^/]+\/[^/][^\u0000-\u001f\u007f]*$/;

/** What's wrong with a Key's settings, as written (`get` returns a literal, or `{ kind }` for anything else). */
export function keyDeclProblems(get: (key: string) => unknown): string[] {
  const out: string[] = [];
  // Where the key is must be fixed when the program is written: a {{placeholder}} would let a run's input choose the key.
  for (const k of KEY_SETTINGS) {
    const v = get(k);
    if (typeof v === "string" && v.includes("{{")) out.push(`${k}: is written out; a {{placeholder}} would let a run's input choose the key`);
    else if (v !== undefined && typeof v === "object" && v !== null) out.push(`${k}: is written out as a ${k === "serve" ? "true or false" : "quoted string"}, not a name or a value from the run`);
  }
  if (out.length) return out;
  const source = get("source");
  const alg = get("alg");
  if (source === undefined) out.push(`source: is required: ${KEY_SOURCES.map((s) => `"${s}"`).join(", ")}`);
  else if (!(KEY_SOURCES as readonly unknown[]).includes(source)) out.push(`source: is ${KEY_SOURCES.map((s) => `"${s}"`).join(", ")}, not ${JSON.stringify(source)}`);
  if (alg === undefined) out.push(`alg: is required: ${KEY_ALGS.map((a) => `"${a}"`).join(", ")}`);
  else if (!(KEY_ALGS as readonly unknown[]).includes(alg)) out.push(`alg: is ${KEY_ALGS.map((a) => `"${a}"`).join(", ")}, not ${JSON.stringify(alg)}`);
  const item = get("item");
  if (item !== undefined && (typeof item !== "string" || !ITEM.test(item))) out.push(`item: is a name of letters, digits, _ . and - (up to 64), like item: "acme-deploy"`);
  const op = get("op");
  if (source === "1password") {
    if (op === undefined) out.push(`source: "1password" needs op: "op://<vault>/<item>/<field>"`);
    else if (typeof op !== "string" || !OP_REF.test(op)) out.push(`op: is a 1Password reference, "op://<vault>/<item>/<field>"`);
    if (item !== undefined) out.push(`item: isn't used with source: "1password"; op: says where the key is`);
  } else if (op !== undefined) out.push(`op: is for source: "1password"`);
  const serve = get("serve");
  if (serve !== undefined && typeof serve !== "boolean") out.push(`serve: is true or false`);
  return out;
}

/** A Key declaration's settings, checked. Throws a HaloError naming the first problem. */
export function keyDecl(name: string, get: (key: string) => unknown): KeyDecl {
  const problems = keyDeclProblems(get);
  if (problems.length) throw new HaloError(`Tool "${name}" (Key): ${problems[0]}`, { code: "TOOL_CONFIG" });
  const item = get("item");
  const op = get("op");
  return {
    name,
    source: get("source") as KeySource,
    alg: get("alg") as KeyAlg,
    // A declaration from an imported file is named "lib/shared#Deploy"; its key is still "Deploy".
    item: typeof item === "string" ? item : name.slice(name.lastIndexOf("#") + 1),
    ...(typeof op === "string" ? { op } : {}),
    serve: get("serve") === true,
  };
}
