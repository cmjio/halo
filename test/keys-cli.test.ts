/** `halo keys`: keys go into the Keychain without being shown, and only public halves come out. */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdKeys } from "../src/keys-cli";
import { loadKey } from "../src/runtime/keys";
import { setWalletBackends } from "../src/runtime/wallet";
import { keychainAddLine } from "../src/wallet-cli";

const tmp = mkdtempSync(join(tmpdir(), "halo-keys-cli-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const der64 = () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");

describe("halo keys", () => {
  const stored = new Map<string, string>();
  const io = () => {
    const lines: string[] = [];
    return { lines, io: { out: (l: string) => lines.push(l), err: (l: string) => lines.push(`ERR ${l}`) } };
  };
  const flags = (positional: string[], bools: string[] = [], values: Record<string, string> = {}) => ({ positional, bools: new Set(bools), get: (n: string) => values[n] });
  let file = "";
  beforeEach(() => {
    stored.clear();
    setWalletBackends({
      keychain: async (account, o) => stored.get(`${o.service}/${account}`),
      keychainStore: async (service, account, value) => void stored.set(`${service}/${account}`, value),
    });
    file = join(mkdtempSync(join(tmp, "cli-")), "keys.halo");
    writeFileSync(file, `tool Deploy : Key(source: "keychain", alg: "Ed25519")\ntool Hook : Key(source: "env", alg: "HS256")\ntool Test : Key(source: "mock", alg: "RS256")\n`);
  });
  afterEach(() => setWalletBackends({}));

  test("generate makes a key in the Keychain and prints only its public half; it won't overwrite one", async () => {
    const a = io();
    expect(await cmdKeys(flags(["generate", "Deploy"], [], { file }), a.io)).toBe(0);
    const text = stored.get("halo-keys/Deploy")!;
    const key = loadKey("Ed25519", text, "Deploy");
    expect(a.lines.join("\n")).toContain(`kid ${key.kid}`);
    expect(a.lines.join("\n")).toContain("BEGIN PUBLIC KEY");
    expect(a.lines.join("\n")).not.toContain(text);
    const b = io();
    expect(await cmdKeys(flags(["generate", "Deploy"], [], { file }), b.io)).toBe(1);
    expect(b.lines.join("\n")).toContain("already holds a key for Deploy");
    expect(stored.get("halo-keys/Deploy")).toBe(text);
  });

  test("public reads the key and prints its public half; list says which keys are there", async () => {
    await cmdKeys(flags(["generate", "Deploy"], [], { file }), io().io);
    const a = io();
    expect(await cmdKeys(flags(["public", "Deploy"], ["json"], { file }), a.io)).toBe(0);
    expect(JSON.parse(a.lines.join("\n"))).toMatchObject({ alg: "Ed25519", jwk: { kty: "OKP", crv: "Ed25519" } });
    const b = io();
    expect(await cmdKeys(flags(["list", file], ["json"]), b.io)).toBe(0);
    expect(JSON.parse(b.lines.join("\n")).keys).toEqual([
      expect.objectContaining({ key: "Deploy", source: "keychain", state: "set" }),
      expect.objectContaining({ key: "Hook", source: "env", from: "HALO_KEY_HOOK" }),
      expect.objectContaining({ key: "Test", source: "mock", state: "set" }),
    ]);
  });

  test("generate refuses HS256 and sources other than the Keychain; add says where they go", async () => {
    const a = io();
    expect(await cmdKeys(flags(["generate", "Hook"], [], { file }), a.io)).toBe(1);
    expect(a.lines.join("\n")).toContain('source: "env"');
    const b = io();
    expect(await cmdKeys(flags(["add", "Hook"], [], { file }), b.io)).toBe(0);
    expect(b.lines.join("\n")).toContain("reads HALO_KEY_HOOK");
  });

  test("add takes a PEM on stdin, stores it as one line of PKCS#8, and prints only the public half", async () => {
    const priv = generateKeyPairSync("ed25519").privateKey;
    const pem = String(priv.export({ type: "pkcs8", format: "pem" }));
    const a = io();
    expect(await cmdKeys(flags(["add", "Deploy"], ["stdin"], { file }), { ...a.io, stdin: async () => pem })).toBe(0);
    const text = stored.get("halo-keys/Deploy")!;
    expect(text).toBe(priv.export({ type: "pkcs8", format: "der" }).toString("base64"));
    const said = a.lines.join("\n");
    expect(said).toContain(`kid ${loadKey("Ed25519", pem, "x").kid}`);
    expect(said).not.toContain(text);
    for (const line of pem.split("\n").filter((l) => l && !l.startsWith("-----"))) expect(said).not.toContain(line);

    // A key that doesn't fit the declaration is refused, and the refusal doesn't quote it.
    const rsa = String(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }));
    const b = io();
    expect(await cmdKeys(flags(["add", "Deploy"], ["stdin", "force"], { file }), { ...b.io, stdin: async () => rsa })).toBe(1);
    expect(b.lines.join("\n")).toContain("Ed25519 needs an Ed25519 key");
    expect(b.lines.join("\n")).not.toContain(rsa.split("\n")[1]!);
    expect(stored.get("halo-keys/Deploy")).toBe(text);
  });

  test("a key goes to security -i under halo-keys, on one line", () => {
    const line = keychainAddLine("Deploy", der64(), undefined, { service: "halo-keys", label: "Halo key" });
    expect(line).toStartWith('add-generic-password -U -s "halo-keys" -a "Deploy" -l "Halo key: Deploy" -T ""');
    expect(line.indexOf("\n")).toBe(line.length - 1);
  });
});
