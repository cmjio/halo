/**
 * The Key tool: a pipeline or an agent signs with a key it never sees.
 *
 *   tool Deploy : Key(source: "keychain", alg: "Ed25519")
 *   ...
 *   |> Deploy.sign(data: manifest)          { signature, alg, kid, encoding }
 *
 * Each declaration is one key. The key is read from its source (the macOS Keychain, 1Password, a
 * HALO_KEY_ variable Halo took out of its environment at startup, or a test key) at each call,
 * through the wallet's readers (wallet.ts), used here and dropped. What leaves is a signature,
 * `valid`, or the public half: no method returns key material, errors never quote it (a parser's
 * error is dropped, not kept as `cause`), and a result is checked for the value before it's
 * returned. Crypto is node:crypto's; nothing here is hand-rolled.
 */

import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as signWith,
  timingSafeEqual,
  verify as verifyWith,
  type KeyObject,
} from "node:crypto";
import { HaloError } from "./errors.js";
import { isMediaRef } from "./media-ref.js";
import { capturedValue, dotenvWith, keychainRead, onePasswordRead } from "./wallet.js";
import { KEY_ENV_PREFIX, keyDecl, keyEnvName, KEYS_KEYCHAIN_SERVICE, type KeyAlg, type KeyDecl } from "./key-rules.js";
import type { ProviderInfo, ToolProvider, ToolServices } from "./tools.js";
import type { Value } from "../parser/types.js";

export * from "./key-rules.js";

/** RFC 7518 §3.2: an HS256 key is at least as long as the hash. */
export const HMAC_MIN_BYTES = 32;
/** RFC 7518 §3.3. */
export const RSA_MIN_BITS = 2048;

export const SIGNATURE_ENCODINGS = ["base64url", "base64", "hex"] as const;
export type SignatureEncoding = (typeof SIGNATURE_ENCODINGS)[number];

/** A key, ready to use for one call. Never returned, logged or kept. */
export interface LoadedKey {
  alg: KeyAlg;
  /** 16 hex characters that name the key without revealing it (safe to log). */
  kid: string;
  /** HS256: the secret. */
  secret?: Buffer;
  /** Asymmetric: the private key and its public half. */
  private?: KeyObject;
  public?: KeyObject;
}

const WANT: Record<Exclude<KeyAlg, "HS256">, string> = { Ed25519: "an Ed25519 key", ES256: "an EC key on P-256", RS256: `an RSA key of at least ${RSA_MIN_BITS} bits` };

/** What a key is, from its type and size only. */
function describeKey(k: KeyObject): string {
  const d = k.asymmetricKeyDetails;
  switch (k.asymmetricKeyType) {
    case "rsa":
      return `an RSA key of ${d?.modulusLength ?? "?"} bits`;
    case "ec":
      return `an EC key on ${d?.namedCurve ?? "an unknown curve"}`;
    default:
      return `an ${k.asymmetricKeyType ?? "unknown"} key`;
  }
}

/** The kid of a public key: SHA-256 of its SubjectPublicKeyInfo, cut to 16 hex characters. */
const publicKid = (pub: KeyObject) => createHash("sha256").update(pub.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);

/** The kid of an HMAC secret: an HMAC of a fixed label, so it says nothing a signature doesn't. */
const secretKid = (secret: Buffer) => createHmac("sha256", secret).update("halo-key-id").digest("hex").slice(0, 16);

/**
 * Read a key from text as a source holds it: for HS256 the secret itself; otherwise a PEM private key
 * (PKCS#8, PKCS#1 or SEC1; `\n` written as two characters is accepted) or base64 PKCS#8 DER. Checks it
 * fits `alg`. Every error names `where` and what was wrong, never the value.
 */
export function loadKey(alg: KeyAlg, raw: string, where: string): LoadedKey {
  const bad = (why: string) => new HaloError(`${where}: ${why}`, { code: "KEY_INVALID" });
  const value = raw.replace(/\r?\n$/, "");
  if (alg === "HS256") {
    // A PEM used as an HMAC secret is the classic confusion (a public key that verifies as HS256).
    if (value.includes("-----BEGIN")) throw bad("this is a PEM key, not an HS256 secret; declare the key's own alg");
    const secret = Buffer.from(value, "utf8");
    if (secret.length < HMAC_MIN_BYTES) {
      secret.fill(0);
      throw bad(`an HS256 secret is at least ${HMAC_MIN_BYTES} bytes; this one is shorter`);
    }
    return { alg, secret, kid: secretKid(secret) };
  }
  let key: KeyObject;
  if (value.includes("-----BEGIN")) {
    if (/-----BEGIN ENCRYPTED PRIVATE KEY-----|Proc-Type:\s*4,ENCRYPTED/.test(value)) throw bad("the key is encrypted, and Halo doesn't hold passphrases; keep it unencrypted in a source that guards it (the Keychain, 1Password)");
    if (/-----BEGIN OPENSSH PRIVATE KEY-----/.test(value)) throw bad("an OpenSSH private key isn't read; store it as a PKCS#8 PEM");
    if (!/-----BEGIN (RSA |EC )?PRIVATE KEY-----/.test(value)) throw bad("this isn't a private key (a public key or a certificate?); the source must hold the private key");
    try {
      key = createPrivateKey({ key: value.replace(/\\n/g, "\n"), format: "pem" });
    } catch {
      // node:crypto's message can describe the input: it isn't kept, not even as `cause`.
      throw bad("the PEM private key couldn't be read");
    }
  } else {
    const text = value.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) throw bad("the key isn't a PEM private key or base64 PKCS#8");
    const der = Buffer.from(text, "base64");
    try {
      key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    } catch {
      throw bad("the key isn't a PEM private key or base64 PKCS#8");
    } finally {
      der.fill(0);
    }
  }
  const t = key.asymmetricKeyType;
  const d = key.asymmetricKeyDetails;
  const fits = alg === "Ed25519" ? t === "ed25519" : alg === "ES256" ? t === "ec" && d?.namedCurve === "prime256v1" : t === "rsa" && (d?.modulusLength ?? 0) >= RSA_MIN_BITS;
  if (!fits) throw bad(`the key is ${describeKey(key)}, but ${alg} needs ${WANT[alg]}`);
  const pub = createPublicKey(key);
  return { alg, private: key, public: pub, kid: publicKid(pub) };
}

/** Sign bytes. ES256 signatures are JOSE's r||s (64 bytes), not DER. */
export function signBytes(k: LoadedKey, data: Uint8Array): Buffer {
  switch (k.alg) {
    case "HS256":
      return createHmac("sha256", k.secret!).update(data).digest();
    case "Ed25519":
      return signWith(null, data, k.private!);
    case "ES256":
      return signWith("sha256", data, { key: k.private!, dsaEncoding: "ieee-p1363" });
    case "RS256":
      return signWith("sha256", data, k.private!);
  }
}

/** Whether `signature` is this key's over `data`. HS256 compares in constant time; nothing throws. */
export function verifyBytes(k: LoadedKey, data: Uint8Array, signature: Buffer): boolean {
  if (k.alg === "HS256") {
    const expected = createHmac("sha256", k.secret!).update(data).digest();
    return signature.length === expected.length && timingSafeEqual(signature, expected);
  }
  try {
    if (k.alg === "Ed25519") return verifyWith(null, data, k.public!, signature);
    if (k.alg === "ES256") return verifyWith("sha256", data, { key: k.public!, dsaEncoding: "ieee-p1363" }, signature);
    return verifyWith("sha256", data, k.public!, signature);
  } catch {
    return false;
  }
}

/** A signature as text in `encoding`, back to bytes; undefined when it isn't well formed. */
export function decodeSignature(text: string, encoding: SignatureEncoding): Buffer | undefined {
  const t = text.trim();
  if (encoding === "hex") return /^(?:[0-9a-fA-F]{2})+$/.test(t) ? Buffer.from(t, "hex") : undefined;
  if (encoding === "base64url") return /^[A-Za-z0-9_-]+={0,2}$/.test(t) ? Buffer.from(t, "base64url") : undefined;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(t) ? Buffer.from(t, "base64") : undefined;
}

/** The JWS `alg` for a key (RFC 8037 names Ed25519 signatures EdDSA). */
const jwsAlg = (alg: KeyAlg) => (alg === "Ed25519" ? "EdDSA" : alg);

/** The public half: PEM (SPKI), a JWK, and the kid. Refused for HS256, whose only half is the secret. */
export function publicKeyOf(k: LoadedKey, name: string): { alg: KeyAlg; kid: string; pem: string; jwk: Record<string, unknown> } {
  if (!k.public) throw new HaloError(`${name} is an HS256 key: a shared secret has no public half, and Halo never gives out the secret`, { code: "TOOL_METHOD" });
  const jwk = k.public.export({ format: "jwk" }) as Record<string, unknown>;
  return { alg: k.alg, kid: k.kid, pem: String(k.public.export({ type: "spki", format: "pem" })), jwk: { ...jwk, kid: k.kid, alg: jwsAlg(k.alg), use: "sig" } };
}

/** A new key for `alg`, as base64 PKCS#8 DER (asymmetric) or base64url random bytes (HS256). For `halo keys generate` and tests. */
export function generateKeyText(alg: KeyAlg): string {
  if (alg === "HS256") return randomBytes(HMAC_MIN_BYTES).toString("base64url");
  const { privateKey } = generatePair(alg);
  const der = privateKey.export({ type: "pkcs8", format: "der" });
  try {
    return der.toString("base64");
  } finally {
    der.fill(0);
  }
}

function generatePair(alg: Exclude<KeyAlg, "HS256">): { privateKey: KeyObject; publicKey: KeyObject } {
  if (alg === "Ed25519") return generateKeyPairSync("ed25519");
  if (alg === "ES256") return generateKeyPairSync("ec", { namedCurve: "P-256" });
  return generateKeyPairSync("rsa", { modulusLength: RSA_MIN_BITS });
}

/** Test keys for source: "mock", made once per process for each declaration: never the same twice. */
const mockKeys = new Map<string, LoadedKey>();
function mockKey(decl: KeyDecl): LoadedKey {
  const id = `${decl.name}\u0000${decl.alg}`;
  let k = mockKeys.get(id);
  if (!k) {
    if (decl.alg === "HS256") {
      const secret = randomBytes(HMAC_MIN_BYTES);
      k = { alg: "HS256", secret, kid: secretKid(secret) };
    } else {
      const { privateKey, publicKey } = generatePair(decl.alg);
      k = { alg: decl.alg, private: privateKey, public: publicKey, kid: publicKid(publicKey) };
    }
    mockKeys.set(id, k);
  }
  // A copy of the secret: the caller wipes what it was given.
  return k.secret ? { ...k, secret: Buffer.from(k.secret) } : k;
}

/** Where a declaration's key is, for messages: never the key. */
export function keyLocation(decl: KeyDecl): string {
  switch (decl.source) {
    case "env":
      return keyEnvName(decl.item);
    case "keychain":
      return `the Keychain (service ${KEYS_KEYCHAIN_SERVICE}, account ${decl.item})`;
    case "1password":
      return decl.op!;
    case "mock":
      return "a test key made for this process";
  }
}

/**
 * Read a declaration's key from its source and load it. Returns the text as read too, so the caller
 * can check nothing it returns holds it; the caller drops both when the call ends.
 */
export async function readKey(decl: KeyDecl, opts: { environ?: Record<string, string | undefined>; signal?: AbortSignal; cwd?: string } = {}): Promise<{ key: LoadedKey; raw?: string }> {
  if (decl.source === "mock") return { key: mockKey(decl) };
  const where = `${decl.name} (Key, from ${keyLocation(decl)})`;
  const missing = (how: string) => new HaloError(`${decl.name}: its key is not set (${how})`, { code: "KEY_MISSING" });
  const read = { owner: decl.name, what: decl.name, denied: "KEY_DENIED", ...(opts.signal ? { signal: opts.signal } : {}) };
  let raw: string | undefined;
  switch (decl.source) {
    case "env": {
      const file = dotenvWith(opts.cwd ?? process.cwd(), KEY_ENV_PREFIX);
      if (file) throw new HaloError(`${file} holds ${KEY_ENV_PREFIX} values. Bun loads it, and file tools can read it: set them in the environment Halo starts with instead`, { code: "TOOL_CONFIG" });
      raw = capturedValue(keyEnvName(decl.item));
      if (!raw) throw missing(`set ${keyEnvName(decl.item)} in the environment Halo starts with`);
      break;
    }
    case "keychain":
      raw = await keychainRead(KEYS_KEYCHAIN_SERVICE, decl.item, read);
      if (raw === undefined) throw missing(`nothing in the Keychain for ${decl.item}: run halo keys add ${decl.name}, or halo keys generate ${decl.name}`);
      break;
    case "1password":
      raw = await onePasswordRead(decl.op!, { ...read, ...(opts.environ ? { environ: opts.environ } : {}) });
      if (raw === undefined) throw missing(`nothing in 1Password at ${decl.op}`);
      break;
  }
  return { key: loadKey(decl.alg, raw, where), raw };
}

// ── The tool ──

const ARGS: Record<string, readonly string[]> = { sign: ["data", "encoding"], verify: ["data", "signature", "encoding"], public_key: [] };

const mentionsEnv = (v: Value): boolean =>
  (v.kind === "ref" && v.path[0] === "Env") || (v.kind === "string" && /^Env\.\w+$/.test(v.value)) || (v.kind === "list" && v.items.some(mentionsEnv));

/** A setting as written: a literal, or `{ kind }` for anything else (which keyDeclProblems refuses). */
const written = (v: Value | undefined): unknown =>
  v === undefined ? undefined : v.kind === "string" || v.kind === "bool" || v.kind === "number" ? v.value : v.kind === "null" ? null : { kind: v.kind };

/** What a result is checked for before it leaves: the key as its source held it. */
function holdsKey(result: unknown, raw: string | undefined): boolean {
  const v = raw?.trim();
  return !!v && v.length >= 16 && JSON.stringify(result).includes(v);
}

async function dataBytes(value: unknown, where: string, services: ToolServices): Promise<Uint8Array> {
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (isMediaRef(value)) {
    if (!services.media) throw new HaloError(`${where}: this runtime can't read the files its runs hold`, { code: "TOOL_CONFIG" });
    return services.media(value);
  }
  if (value === undefined) throw new HaloError(`${where} needs data: the text (or a file the run holds) to sign`, { code: "TOOL_ARGUMENT" });
  throw new HaloError(`${where}: data is text, or a file the run holds, not ${Array.isArray(value) ? "a list" : value === null ? "null" : typeof value}. Sign the exact text that will be sent`, { code: "TOOL_ARGUMENT" });
}

function encodingOf(value: unknown, where: string): SignatureEncoding {
  if (value === undefined) return "base64url";
  if (typeof value === "string" && (SIGNATURE_ENCODINGS as readonly string[]).includes(value)) return value as SignatureEncoding;
  throw new HaloError(`${where}: encoding is ${SIGNATURE_ENCODINGS.map((e) => `"${e}"`).join(", ")}`, { code: "TOOL_ARGUMENT" });
}

export const keyProvider: ToolProvider = async (call, services) => {
  const name = call.tool.name;
  // Checked before any setting is resolved: Env.X in a Key would read a value out of the environment.
  if (call.tool.argList.some((a) => !a.name || mentionsEnv(a.value))) {
    throw new HaloError(`Tool "${name}" (Key) takes named settings that say where its key is (source:, alg:, item:, op:), never the key itself or Env.X`, { code: "TOOL_CONFIG" });
  }
  // Read as written, never resolved: nothing from the run (a {{placeholder}}, a name) chooses the key.
  const decl = keyDecl(name, (k) => written(call.tool.argList.find((a) => a.name === k)?.value));
  const allowed = ARGS[call.method];
  if (!allowed) throw new HaloError(`${name} (Key) has sign, verify and public_key. Its key is never returned`, { code: "TOOL_METHOD" });
  if (services.serving && !decl.serve && decl.source !== "mock") {
    throw new HaloError(`${name} can't be used while Halo serves pipelines to others (halo serve, halo mcp): anyone who can start a run could have it sign. Declare it with serve: true if that's intended`, { code: "TOOL_CONFIG" });
  }
  const where = `${name}.${call.method}`;
  for (const k of Object.keys(call.named)) {
    if (!allowed.includes(k)) throw new HaloError(`${where} takes ${allowed.length ? allowed.join(", ") : "no arguments"}, not ${k}: the key, its source and its algorithm are the declaration's`, { code: "TOOL_ARGUMENT" });
  }
  if (!call.implicitInput && call.positional.length > (allowed.includes("data") ? 1 : 0)) {
    throw new HaloError(`${where} takes ${allowed.length ? `named arguments (${allowed.join(", ")})` : "no arguments"}`, { code: "TOOL_ARGUMENT" });
  }
  const input = call.named.data ?? (allowed.includes("data") ? call.positional[0] : undefined);
  // Arguments are checked before the key is read, so a bad call never makes the Keychain ask.
  const encoding = call.method === "public_key" ? "base64url" : encodingOf(call.named.encoding, where);
  const data = call.method === "public_key" ? undefined : await dataBytes(input, where, services);
  let signature: Buffer | undefined;
  if (call.method === "verify") {
    if (typeof call.named.signature !== "string") throw new HaloError(`${where} needs signature: the signature to check, as text in ${encoding}`, { code: "TOOL_ARGUMENT" });
    signature = decodeSignature(call.named.signature, encoding);
  }

  const { key, raw } = await readKey(decl, { ...(services.env ? { environ: services.env } : {}), signal: call.signal });
  try {
    let out: Record<string, unknown>;
    switch (call.method) {
      case "sign":
        out = { signature: signBytes(key, data!).toString(encoding), alg: key.alg, kid: key.kid, encoding };
        break;
      case "verify":
        out = { valid: signature ? verifyBytes(key, data!, signature) : false, alg: key.alg, kid: key.kid };
        break;
      default:
        out = publicKeyOf(key, name);
    }
    if (holdsKey(out, raw)) throw new HaloError(`${where}: the result held the key, so nothing was returned`, { code: "KEY_INCIDENT" });
    return out;
  } finally {
    key.secret?.fill(0);
  }
};

export const KEY_INFO: ProviderInfo = {
  description: "A signing key. It signs and verifies, and gives out its public half. You never see the key itself.",
  methods: [
    {
      name: "sign",
      description: "Sign data with this key. Returns { signature, alg, kid, encoding }; the signature is base64url unless encoding says hex or base64. Never returns the key.",
      params: {
        type: "object",
        properties: {
          data: { type: "string", description: "The exact text to sign (or a file the run holds)" },
          encoding: { type: "string", enum: [...SIGNATURE_ENCODINGS], description: "How the signature is written (default base64url)" },
        },
        required: ["data"],
      },
      effect: "external",
    },
    {
      name: "verify",
      description: "Check a signature of data against this key. Returns { valid, alg, kid }.",
      params: {
        type: "object",
        properties: {
          data: { type: "string", description: "The text that was signed" },
          signature: { type: "string", description: "The signature to check" },
          encoding: { type: "string", enum: [...SIGNATURE_ENCODINGS], description: "How the signature is written (default base64url)" },
        },
        required: ["data", "signature"],
      },
      effect: "read",
    },
    {
      name: "public_key",
      description: "The key's public half, to give to whoever checks its signatures: { alg, kid, pem, jwk }. Not for HS256 keys, which are shared secrets.",
      params: { type: "object", properties: {} },
      effect: "read",
    },
  ],
};
