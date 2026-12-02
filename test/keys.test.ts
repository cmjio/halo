/**
 * The Key tool: signing with a key that never shows. Signatures are checked with Web Crypto (an
 * implementation independent of the node:crypto that made them); sources go through the wallet's
 * readers; validation, the runtime and `halo plan`. `halo keys` is in keys-cli.test.ts.
 * The attacks are in keys-redteam.test.ts.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../src/parser/index";
import { validate } from "../src/parser/validate";
import { formatPlan, plan } from "../src/plan";
import { BUILTIN_PROVIDER_INFO } from "../src/runtime/provider-info";
import { HaloRuntime } from "../src/runtime/runtime";
import { decodeSignature, generateKeyText, keyDecl, keyDeclProblems, loadKey, publicKeyOf, readKey, signBytes, verifyBytes, type KeyAlg } from "../src/runtime/keys";
import { captureWalletEnv, resetWalletEnv, setWalletBackends } from "../src/runtime/wallet";

const tmp = mkdtempSync(join(tmpdir(), "halo-keys-"));
const quiet = { log() {}, warn() {} };
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  resetWalletEnv();
  setWalletBackends({});
});

const HMAC = "an-hs256-secret-of-at-least-32-bytes!";
function pair(alg: Exclude<KeyAlg, "HS256">): KeyObject {
  if (alg === "Ed25519") return generateKeyPairSync("ed25519").privateKey;
  if (alg === "ES256") return generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  return generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
}
const pem = (k: KeyObject) => String(k.export({ type: "pkcs8", format: "pem" }));
const der64 = (k: KeyObject) => k.export({ type: "pkcs8", format: "der" }).toString("base64");

/** Check a signature with Web Crypto, from the public key Halo gave out. */
async function webVerify(alg: Exclude<KeyAlg, "HS256">, spkiPem: string, data: string, sig: Buffer): Promise<boolean> {
  const spki = Buffer.from(spkiPem.replace(/-----[^-]+-----|\s/g, ""), "base64");
  const params = alg === "Ed25519" ? { name: "Ed25519" } : alg === "ES256" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("spki", spki, params, false, ["verify"]);
  const verify = alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : params;
  return crypto.subtle.verify(verify, key, new Uint8Array(sig), new TextEncoder().encode(data));
}

describe("keys and signatures", () => {
  for (const alg of ["Ed25519", "ES256", "RS256"] as const) {
    test(`${alg}: a PEM or base64 PKCS#8 key signs; Web Crypto verifies it with the public half`, async () => {
      const priv = pair(alg);
      for (const raw of [pem(priv), pem(priv).replace(/\n/g, "\\n"), der64(priv), der64(priv).replace(/\+/g, "-").replace(/\//g, "_")]) {
        const k = loadKey(alg, raw, "Deploy");
        const sig = signBytes(k, Buffer.from("payload"));
        if (alg === "ES256") expect(sig.length).toBe(64); // JOSE r||s, not DER
        const pub = publicKeyOf(k, "Deploy");
        expect(await webVerify(alg, pub.pem, "payload", sig)).toBe(true);
        expect(await webVerify(alg, pub.pem, "payload!", sig)).toBe(false);
        expect(verifyBytes(k, Buffer.from("payload"), sig)).toBe(true);
        expect(verifyBytes(k, Buffer.from("other"), sig)).toBe(false);
        expect(pub.jwk).not.toHaveProperty("d");
        expect(pub.jwk).toMatchObject({ kid: k.kid, alg: alg === "Ed25519" ? "EdDSA" : alg, use: "sig" });
        expect(k.kid).toMatch(/^[0-9a-f]{16}$/);
      }
    });
  }

  test("HS256: the secret as written; the signature is HMAC-SHA256; verify compares it exactly", () => {
    const k = loadKey("HS256", `${HMAC}\n`, "Hook");
    const sig = signBytes(k, Buffer.from("t.body"));
    expect(sig.toString("hex")).toBe(createHmac("sha256", HMAC).update("t.body").digest("hex"));
    expect(verifyBytes(k, Buffer.from("t.body"), sig)).toBe(true);
    expect(verifyBytes(k, Buffer.from("t.body"), sig.subarray(0, 31))).toBe(false);
    expect(k.kid).toBe(createHmac("sha256", HMAC).update("halo-key-id").digest("hex").slice(0, 16));
    expect(() => publicKeyOf(k, "Hook")).toThrow("no public half");
  });

  test("the kid is the same for the same key, whatever form it's stored in", () => {
    const priv = pair("Ed25519");
    expect(loadKey("Ed25519", pem(priv), "A").kid).toBe(loadKey("Ed25519", der64(priv), "A").kid);
    expect(loadKey("Ed25519", pem(pair("Ed25519")), "A").kid).not.toBe(loadKey("Ed25519", pem(priv), "A").kid);
  });

  test("signatures decode only when well formed", () => {
    expect(decodeSignature("00ff", "hex")).toEqual(Buffer.from([0, 255]));
    expect(decodeSignature("0ff", "hex")).toBeUndefined();
    expect(decodeSignature("ab+/", "base64url")).toBeUndefined();
    expect(decodeSignature("ab-_", "base64url")).toEqual(Buffer.from("ab-_", "base64url"));
    expect(decodeSignature("ab-_", "base64")).toBeUndefined();
    expect(decodeSignature("", "base64")).toBeUndefined();
  });

  test("generated keys load under their alg", () => {
    for (const alg of ["Ed25519", "ES256", "RS256", "HS256"] as const) expect(loadKey(alg, generateKeyText(alg), "G").alg).toBe(alg);
  });
});

describe("declarations", () => {
  const get = (o: Record<string, unknown>) => (k: string) => o[k];
  test("settings are checked", () => {
    expect(keyDeclProblems(get({ source: "keychain", alg: "Ed25519" }))).toEqual([]);
    expect(keyDeclProblems(get({}))).toEqual([expect.stringContaining("source: is required"), expect.stringContaining("alg: is required")]);
    expect(keyDeclProblems(get({ source: "file", alg: "none" }))).toEqual([expect.stringContaining('not "file"'), expect.stringContaining('not "none"')]);
    expect(keyDeclProblems(get({ source: "1password", alg: "ES256" }))[0]).toContain("needs op:");
    expect(keyDeclProblems(get({ source: "1password", alg: "ES256", op: "op://Shared/Vendor/private key" }))).toEqual([]);
    expect(keyDeclProblems(get({ source: "1password", alg: "ES256", op: "Shared/Vendor/key" }))[0]).toContain("1Password reference");
    expect(keyDeclProblems(get({ source: "env", alg: "ES256", op: "op://a/b/c" }))[0]).toContain('op: is for source: "1password"');
    expect(keyDeclProblems(get({ source: "env", alg: "HS256", item: "has space" }))[0]).toContain("item:");
  });

  test("the item defaults to the declared name, also from an imported file", () => {
    expect(keyDecl("Deploy", get({ source: "env", alg: "HS256" })).item).toBe("Deploy");
    expect(keyDecl("lib/shared#Deploy", get({ source: "env", alg: "HS256" })).item).toBe("Deploy");
    expect(keyDecl("Deploy", get({ source: "env", alg: "HS256", item: "acme-deploy" })).item).toBe("acme-deploy");
  });

  const errors = (src: string) => validate(parse(src)).filter((d) => d.severity === "error").map((d) => d.message);
  test("halo validate: a Key's settings, and HALO_KEY_ names elsewhere", () => {
    expect(errors(`tool Deploy : Key(source: "keychain", alg: "Ed25519")`)).toEqual([]);
    expect(errors(`tool Deploy : Key(source: "keychain", algo: "Ed25519")`)).toEqual([expect.stringContaining('Key has no setting "algo"; did you mean alg?'), expect.stringContaining("alg: is required")]);
    expect(errors(`tool Deploy : Key(Env.DEPLOY_KEY, alg: "Ed25519")`)[0]).toContain("set HALO_KEY_DEPLOY");
    expect(errors(`tool Deploy : Key(source: "env", alg: "HS256", item: Env.X)`)[0]).toContain("never the key (Env.X would be the value)");
    expect(errors(`tool Sh : Bash(env: ["HALO_KEY_DEPLOY"])`)[0]).toContain("HALO_KEY_DEPLOY can't be read");
    expect(errors(`tool Api : REST("api.example.com", apiKey: Env.HALO_KEY_DEPLOY)`)[0]).toContain("Env.HALO_KEY_DEPLOY can't be read");
    expect(errors(`tool Box : Remote("docker:node:22", secrets: ["HALO_KEY_DEPLOY"])`)).toContainEqual(expect.stringContaining("HALO_KEY_DEPLOY can't be read"));
  });
});

describe("sources", () => {
  beforeEach(() => resetWalletEnv());
  afterEach(() => setWalletBackends({}));

  test("env: HALO_KEY_ variables move out of the environment, and the Key reads them", async () => {
    const env: Record<string, string | undefined> = { HALO_KEY_HOOK: HMAC, OTHER: "x" };
    captureWalletEnv(env);
    expect(env).toEqual({ OTHER: "x" });
    const { key } = await readKey(keyDecl("Hook", (k) => ({ source: "env", alg: "HS256" })[k]), { cwd: tmp });
    expect(key.kid).toBe(loadKey("HS256", HMAC, "x").kid);
    await expect(readKey(keyDecl("Other", (k) => ({ source: "env", alg: "HS256" })[k]), { cwd: tmp })).rejects.toThrow("set HALO_KEY_OTHER in the environment Halo starts with");
  });

  test("env: a .env file holding HALO_KEY_ values is refused", async () => {
    const dir = mkdtempSync(join(tmp, "dotenv-"));
    writeFileSync(join(dir, ".env"), `HALO_KEY_HOOK=${HMAC}\n`);
    captureWalletEnv({ HALO_KEY_HOOK: HMAC });
    await expect(readKey(keyDecl("Hook", (k) => ({ source: "env", alg: "HS256" })[k]), { cwd: dir })).rejects.toThrow(".env holds HALO_KEY_ values");
  });

  test("keychain: the halo-keys service, the item as the account", async () => {
    const seen: string[] = [];
    const priv = pair("ES256");
    setWalletBackends({ keychain: async (account, o) => (seen.push(`${o.service}/${account}:${o.reveal}`), account === "acme-deploy" ? der64(priv) : undefined) });
    const { key } = await readKey(keyDecl("Deploy", (k) => ({ source: "keychain", alg: "ES256", item: "acme-deploy" })[k]));
    expect(key.alg).toBe("ES256");
    await expect(readKey(keyDecl("Other", (k) => ({ source: "keychain", alg: "ES256" })[k]))).rejects.toThrow("halo keys add Other");
    expect(seen).toEqual(["halo-keys/acme-deploy:true", "halo-keys/Other:true"]);
  });

  test("1password: op read of the op:// reference", async () => {
    const paths: string[] = [];
    const priv = pair("Ed25519");
    setWalletBackends({ onePassword: async (p) => (paths.push(p), p.endsWith("/private key") ? pem(priv) : undefined) });
    const ok = await readKey(keyDecl("V", (k) => ({ source: "1password", alg: "Ed25519", op: "op://Shared/Vendor/private key" })[k]));
    expect(ok.key.alg).toBe("Ed25519");
    await expect(readKey(keyDecl("V", (k) => ({ source: "1password", alg: "Ed25519", op: "op://Shared/Vendor/nope" })[k]))).rejects.toThrow("nothing in 1Password at op://Shared/Vendor/nope");
    expect(paths).toEqual(["op://Shared/Vendor/private key", "op://Shared/Vendor/nope"]);
  });
});

describe("the Key tool in a run", () => {
  beforeEach(() => resetWalletEnv());

  const rt = (src: string, env: Record<string, string> = {}, extra = {}) => {
    const ast = parse(src);
    expect(ast.errors).toEqual([]);
    return new HaloRuntime({ env, logger: quiet, checkpointDir: join(tmp, crypto.randomUUID()), ...extra }).load(ast);
  };

  test("a pipeline signs, checks the signature, and gets the public half", async () => {
    const r = rt(`tool Deploy : Key(source: "mock", alg: "ES256")
pipeline P(x: String) -> Result:
  x |> Deploy.sign(data: x) |> Deploy.verify(data: x, signature: context.current.signature)`);
    const out = await r.run("P", { x: "release 1.2.3" });
    expect(out.output).toMatchObject({ valid: true, alg: "ES256", kid: expect.stringMatching(/^[0-9a-f]{16}$/) });
    const pub = rt(`tool Deploy : Key(source: "mock", alg: "ES256")
pipeline P(x: String) -> Result:
  x |> Deploy.public_key()`);
    expect((await pub.run("P", { x: "" })).output).toMatchObject({ alg: "ES256", pem: expect.stringContaining("BEGIN PUBLIC KEY") });
  });

  test("the pipeline value is the data when none is named; hex for a webhook partner", async () => {
    const r = rt(`tool Hook : Key(source: "env", alg: "HS256")
pipeline P(x: String) -> Result:
  x |> Hook.sign(encoding: "hex")`, { HALO_KEY_HOOK: HMAC });
    const out = (await r.run("P", { x: "1700000000.{}" })).output as { signature: string };
    expect(out.signature).toBe(createHmac("sha256", HMAC).update("1700000000.{}").digest("hex"));
  });

  test("data is text; an object is refused rather than serialized one way or another", async () => {
    const r = rt(`tool Deploy : Key(source: "mock", alg: "Ed25519")
pipeline P(x: Object) -> Result:
  x |> Deploy.sign()`);
    await expect(r.run("P", { x: { a: 1 } })).rejects.toThrow("data is text, or a file the run holds, not object");
  });

  test("halo plan: sign acts on the world; verify and public_key read", () => {
    const ast = parse(`tool Deploy : Key(source: "keychain", alg: "Ed25519")
agent A [openai/gpt-4o] equips Deploy
pipeline P(x: String) -> Result:
  x |> A.go(tools: [Deploy])`);
    const p = plan(ast, "P", { providerInfo: (x) => BUILTIN_PROVIDER_INFO[x] });
    expect(formatPlan(p)).toContain("Acts on the world without asking: Deploy.sign");
    expect(BUILTIN_PROVIDER_INFO.Key!.methods).toEqual([expect.objectContaining({ name: "sign", effect: "external" }), expect.objectContaining({ name: "verify", effect: "read" }), expect.objectContaining({ name: "public_key", effect: "read" })]);
  });

});
