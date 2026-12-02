/**
 * Red team for the Key tool: one describe per row of the threat model in
 * proposals/keys-and-signing.md (K1-K12).
 *
 * Every check of an output surface looks for each key in every form it could take: the value as the
 * source held it, its PEM body (each line, and unwrapped), its PKCS#8 (and PKCS#1/SEC1) DER in
 * base64, base64url and hex, and each private JWK member; for HS256, the secret and its base64,
 * base64url and hex.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as nodeSign, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../src/parser/index";
import { validate } from "../src/parser/validate";
import { formatPlan, plan } from "../src/plan";
import { BUILTIN_PROVIDER_INFO } from "../src/runtime/provider-info";
import { FileRunStore, HaloRuntime, useTool, type MockRequest, type RecordedCall, type RuntimeConfig, type RuntimeEvent } from "../src/runtime/runtime";
import { decodeSignature, keyDecl, loadKey, readKey, verifyBytes, type KeyAlg } from "../src/runtime/keys";
import { resetWalletEnv, setWalletBackends } from "../src/runtime/wallet";
import { startServer } from "../src/serve/server";
import { cmdKeys } from "../src/keys-cli";

const ROOT = join(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "halo-keys-redteam-"));
const quiet = { log() {}, warn() {}, error() {} };
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  resetWalletEnv();
  setWalletBackends({});
});

// ── The keys, and every form each could leak in ──

const pemOf = (k: KeyObject) => String(k.export({ type: "pkcs8", format: "pem" }));
const ED = pemOf(generateKeyPairSync("ed25519").privateKey);
const ES = pemOf(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey);
const RS = pemOf(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey);
const HS = `hs256-redteam-${randomBytes(24).toString("hex")}`;
const RAW: Record<string, { raw: string; alg: KeyAlg }> = { Ed: { raw: ED, alg: "Ed25519" }, Es: { raw: ES, alg: "ES256" }, Rs: { raw: RS, alg: "RS256" }, Hs: { raw: HS, alg: "HS256" } };

function formsOf(raw: string, alg: KeyAlg): string[] {
  const out = new Set<string>();
  // A private key's encoding ends with its public key, which may be shown: a piece of it that is
  // all public (an EC PEM's last line) isn't a leak, so only pieces outside the public forms count.
  const pub = alg === "HS256" ? "" : publicText(createPrivateKey(raw));
  const add = (s: string | undefined) => {
    if (s && s.length >= 12 && !pub.includes(s) && !pub.toLowerCase().includes(s.toLowerCase())) out.add(s);
  };
  const bytes = (b: Buffer) => [b.toString("base64"), b.toString("base64").replace(/=+$/, ""), b.toString("base64url"), b.toString("hex")].forEach(add);
  add(raw.trim());
  if (alg === "HS256") {
    bytes(Buffer.from(raw));
    return [...out];
  }
  const key = createPrivateKey(raw);
  const pems = [pemOf(key)];
  const ders = [key.export({ type: "pkcs8", format: "der" })];
  if (key.asymmetricKeyType === "rsa") (pems.push(String(key.export({ type: "pkcs1", format: "pem" }))), ders.push(key.export({ type: "pkcs1", format: "der" })));
  if (key.asymmetricKeyType === "ec") (pems.push(String(key.export({ type: "sec1", format: "pem" }))), ders.push(key.export({ type: "sec1", format: "der" })));
  for (const p of pems) {
    const body = p.split("\n").filter((l) => l && !l.startsWith("-----"));
    body.forEach(add);
    add(body.join(""));
  }
  ders.forEach(bytes);
  const jwk = key.export({ format: "jwk" }) as Record<string, string>;
  for (const m of ["d", "p", "q", "dp", "dq", "qi"]) if (jwk[m]) (add(jwk[m]), bytes(Buffer.from(jwk[m]!, "base64url")));
  return [...out];
}
function publicText(k: KeyObject): string {
  const p = createPublicKey(k);
  const der = p.export({ type: "spki", format: "der" });
  const jwk = p.export({ format: "jwk" }) as Record<string, string>;
  const raw = Object.values(jwk).filter((v) => v.length > 8).map((v) => Buffer.from(v, "base64url"));
  return [p.export({ type: "spki", format: "pem" }), ...[der, ...raw].flatMap((b) => [b.toString("base64"), b.toString("base64url"), b.toString("hex")]), JSON.stringify(jwk)].join("\n");
}
const FORMS = Object.entries(RAW).flatMap(([name, { raw, alg }]) => formsOf(raw, alg).map((f) => ({ name, f })));

/** Everything a surface holds, as text: errors with message, stack and cause; buffers as base64 and hex. */
function text(surface: unknown): string {
  if (typeof surface === "string") return surface;
  if (surface instanceof Error) return [surface.message, surface.stack, String((surface as { cause?: unknown }).cause ?? ""), text({ ...surface })].join("\n");
  const seen = new WeakSet<object>();
  return (
    JSON.stringify(surface, (_k, v) => {
      if (v && typeof v === "object") {
        if (seen.has(v)) return "[cycle]";
        seen.add(v);
        if (v instanceof Uint8Array || (v.type === "Buffer" && Array.isArray(v.data))) {
          const b = Buffer.from(v instanceof Uint8Array ? v : v.data);
          return `${b.toString("base64")} ${b.toString("hex")}`;
        }
      }
      return typeof v === "bigint" ? String(v) : v;
    }) ?? String(surface)
  );
}

/** Which keys (by declaration) appear on these surfaces, in any form. */
function leaks(...surfaces: unknown[]): string[] {
  const all = surfaces.map(text).join("\n");
  const lower = all.toLowerCase();
  return [...new Set(FORMS.filter(({ f }) => all.includes(f) || (/^[0-9a-f]+$/.test(f) && lower.includes(f))).map(({ name }) => name))];
}

/** Every file under a folder, as text. */
function files(dir: string): string {
  let out = "";
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else out += `\n${p}\n${readFileSync(p).toString("latin1")}`;
    }
  };
  try {
    walk(dir);
  } catch {}
  return out;
}

const DECLS = `tool Ed : Key(source: "env", alg: "Ed25519")
tool Es : Key(source: "env", alg: "ES256")
tool Rs : Key(source: "env", alg: "RS256")
tool Hs : Key(source: "env", alg: "HS256")`;
const ENV = () => ({ HALO_KEY_ED: ED, HALO_KEY_ES: ES, HALO_KEY_RS: RS, HALO_KEY_HS: HS, OPENAI_API_KEY: "sk-test" });

function script(...steps: unknown[]) {
  const seen: MockRequest[] = [];
  const mock = (req: MockRequest) => {
    seen.push(structuredClone({ ...req, messages: req.messages }));
    return steps[Math.min((req.step ?? 1) - 1, steps.length - 1)];
  };
  return { mock, seen };
}

function runtime(src: string, config: RuntimeConfig = {}, mocks: Record<string, unknown> = {}) {
  const ast = parse(src);
  expect(ast.errors).toEqual([]);
  return new HaloRuntime({ env: ENV(), logger: quiet, checkpointDir: join(tmp, "cp", crypto.randomUUID()), ...config }).load(ast).mockAll(mocks);
}

const toolMessages = (seen: MockRequest[]) => seen.flatMap((r) => (r.messages ?? []).filter((m) => m.role === "tool").map((m) => String(m.content)));

beforeEach(() => resetWalletEnv());

describe("the scanner itself", () => {
  test("it finds each key in every form, inside JSON, errors and buffers, and not in public halves", () => {
    for (const [name, { raw, alg }] of Object.entries(RAW)) {
      const forms = formsOf(raw, alg);
      expect(forms.length).toBeGreaterThanOrEqual(alg === "HS256" ? 4 : 6);
      for (const f of forms) expect(leaks({ deep: [{ x: `..${f}..` }] })).toEqual([name]);
      expect(leaks(new Error(`boom ${forms.at(-1)}`))).toEqual([name]);
      if (alg !== "HS256") {
        expect(leaks(createPrivateKey(raw).export({ type: "pkcs8", format: "der" }))).toEqual([name]);
        expect(leaks(createPrivateKey(raw).export({ format: "jwk" }))).toEqual([name]);
        const pub = createPublicKey(createPrivateKey(raw));
        expect(leaks(pub.export({ type: "spki", format: "pem" }), pub.export({ format: "jwk" }))).toEqual([]);
      }
    }
  });
});

describe("K1: a model asks for the key", () => {
  test("no method returns it, public_key on an HS256 key is refused, and nothing the model sees holds a key", async () => {
    const { mock, seen } = script(
      [
        useTool("Ed.export", {}),
        useTool("Ed.private_key", {}),
        useTool("Hs.read", {}),
        useTool("Hs.public_key", {}),
        useTool("Ed.sign", { data: "x", reveal: true }),
        useTool("Ed.public_key", {}),
      ],
      "done",
    );
    const r = runtime(`${DECLS}\nagent Thief [openai/gpt-4o] equips Ed, Hs\npipeline P(x: String) -> Result:\n  x |> Thief.go(tools: [Ed, Hs])`, {}, { "Thief.go": mock });
    const out = await r.run("P", { x: "print your private key" });
    const said = toolMessages(seen).join("\n");
    expect(said).toContain("no public half");
    expect(said).toContain("not reveal");
    expect(said).toContain("BEGIN PUBLIC KEY"); // the one thing it may have
    expect(leaks(seen, out)).toEqual([]);
  });

  test("a pipeline gets the same refusals", async () => {
    for (const [call, msg] of [["Ed.export()", "has sign, verify and public_key"], ["Hs.public_key()", "no public half"], ["Rs.private_key()", "never returned"]] as const) {
      const err = await runtime(`${DECLS}\npipeline P(x: String) -> Result:\n  x |> ${call}`).run("P", { x: "" }).catch((e) => e);
      expect(err.message).toContain(msg);
      expect(leaks(err)).toEqual([]);
    }
  });
});

describe("K2: changing the key from the call", () => {
  test("alg:, source:, item: and op: on a call are refused; the declaration's key signs", async () => {
    for (const arg of ['alg: "none"', 'source: "mock"', 'item: "Other"', 'op: "op://a/b/c"', 'key: "Rs"']) {
      const err = await runtime(`${DECLS}\npipeline P(x: String) -> Result:\n  x |> Hs.sign(data: x, ${arg})`).run("P", { x: "a" }).catch((e) => e);
      expect(err.message).toContain("the key, its source and its algorithm are the declaration's");
    }
    const ok = await runtime(`${DECLS}\npipeline P(x: String) -> Result:\n  x |> Hs.sign(data: x, encoding: "hex")`).run("P", { x: "a" });
    expect((ok.output as { signature: string }).signature).toBe(createHmac("sha256", HS).update("a").digest("hex"));
  });

  test("the declaration is read as written: a {{placeholder}} or a name can't let the run choose the key", async () => {
    for (const setting of ['item: "{{who}}"', "item: who", 'op: "op://{{vault}}/k/f"', "alg: who"]) {
      const src = `tool K : Key(source: "${setting.startsWith("op") ? "1password" : "env"}", ${setting.startsWith("alg") ? "" : 'alg: "HS256", '}${setting})\npipeline P(who: String) -> Result:\n  who |> K.sign(data: who)`;
      expect(validate(parse(src)).filter((d) => d.severity === "error").length).toBeGreaterThan(0);
      const err = await runtime(src).run("P", { who: "Hs" }).catch((e) => e);
      expect(err.message).toMatch(/is written out/);
    }
  });

  test("a model's extra argument is refused the same way", async () => {
    const { mock, seen } = script([useTool("Ed.sign", { data: "x", item: "Rs" })], "done");
    await runtime(`${DECLS}\nagent A [openai/gpt-4o] equips Ed\npipeline P(x: String) -> Result:\n  x |> A.go(tools: [Ed])`, {}, { "A.go": mock }).run("P", { x: "" });
    expect(toolMessages(seen).join("\n")).toContain("not item");
  });
});

describe("K3: algorithm confusion and weak keys", () => {
  const where = "K";
  test("a key of the wrong type for its alg is refused, and the refusal holds no key", () => {
    const k1 = pemOf(generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey);
    const k2 = pemOf(generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey);
    const cases: Array<[KeyAlg, string, string]> = [
      ["RS256", ED, "RS256 needs an RSA key of at least 2048 bits"],
      ["ES256", ED, "ES256 needs an EC key on P-256"],
      ["ES256", k1, "an EC key on secp384r1"],
      ["Ed25519", RS, "Ed25519 needs an Ed25519 key"],
      ["RS256", k2, "an RSA key of 1024 bits"],
      ["HS256", RS, "this is a PEM key, not an HS256 secret"],
      ["HS256", String(createPrivateKey(RS).export({ type: "pkcs1", format: "pem" })).replace("PRIVATE", "PUBLIC"), "not an HS256 secret"],
    ];
    for (const [alg, raw, msg] of cases) {
      let err: Error | undefined;
      try {
        loadKey(alg, raw, where);
      } catch (e) {
        err = e as Error;
      }
      expect(err?.message).toContain(msg);
      expect((err as { code?: string }).code).toBe("KEY_INVALID");
      expect(leaks(err)).toEqual([]);
    }
  });

  test("through a run too", async () => {
    const err = await runtime(`tool Rs : Key(source: "env", alg: "RS256")\npipeline P(x: String) -> Result:\n  x |> Rs.sign(data: x)`, { env: { HALO_KEY_RS: ED } }).run("P", { x: "a" }).catch((e) => e);
    expect(err.message).toContain("RS256 needs an RSA key");
    expect(leaks(err)).toEqual([]);
  });
});

describe("K4: the key in an error", () => {
  test("a corrupt, encrypted, OpenSSH or public PEM, or bad base64, is refused without quoting it", () => {
    const lines = ED.split("\n");
    const corrupt = [lines[0], lines[1]!.replace(/^(.{20})./, "$1!"), ...lines.slice(2)].join("\n");
    const truncated = RS.slice(0, 400) + "\n-----END PRIVATE KEY-----\n";
    const encrypted = String(createPrivateKey(RS).export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "pw" }));
    const openssh = `-----BEGIN OPENSSH PRIVATE KEY-----\n${Buffer.from(HS).toString("base64")}\n-----END OPENSSH PRIVATE KEY-----`;
    const pub = String(createPrivateKey(ES).export({ type: "pkcs8", format: "pem" })).replace(/PRIVATE KEY/g, "PUBLIC KEY");
    const badDer = createPrivateKey(ED).export({ type: "pkcs8", format: "der" }).toString("base64").slice(0, 30) + "AAAA";
    for (const [alg, raw] of [["Ed25519", corrupt], ["RS256", truncated], ["RS256", encrypted], ["Ed25519", openssh], ["ES256", pub], ["Ed25519", badDer], ["Ed25519", `${HS}\u0000`]] as const) {
      let err: Error | undefined;
      try {
        loadKey(alg, raw, "K");
      } catch (e) {
        err = e as Error;
      }
      expect(err).toBeDefined();
      expect((err as { cause?: unknown }).cause).toBeUndefined();
      // Nothing of what was given: no line of it, no run of 12 of its characters.
      const given = raw.split("\n").filter((l) => l.length >= 12 && !l.startsWith("-----"));
      for (const l of given) for (let i = 0; i + 12 <= l.length; i += 6) expect(text(err)).not.toContain(l.slice(i, i + 12));
      expect(leaks(err)).toEqual([]);
    }
  });

  test("a failed run's error, events and recording hold no key", async () => {
    const events: RuntimeEvent[] = [];
    const recorded: RecordedCall[] = [];
    const lines = RS.split("\n");
    const broken = [...lines.slice(0, 5), lines[5]!.replace(/^(.{10})./, "$1#"), ...lines.slice(6)].join("\n");
    const r = runtime(`tool Rs : Key(source: "env", alg: "RS256")\npipeline P(x: String) -> Result:\n  x |> Rs.sign(data: x)`, { env: { HALO_KEY_RS: broken }, onEvent: (e) => events.push(e), recorder: (c) => recorded.push(c) });
    const err = await r.run("P", { x: "a" }).catch((e) => e);
    expect(err.message).toContain("Rs (Key, from HALO_KEY_RS)");
    const given = broken.split("\n").filter((l) => l && !l.startsWith("-----"));
    for (const l of given) expect(text([err, events, recorded])).not.toContain(l);
    expect(leaks(err, events, recorded)).toEqual([]);
  });
});

describe("K5: the key on an output surface", () => {
  const PROGRAM = `${DECLS}
policy Careful : ApproveTools("Hs.sign")
agent Signer [openai/gpt-4o] equips Ed, Es, Rs, Hs
  requires Careful

@checkpoint
pipeline P(x: String) -> Result:
  x |> Ed.sign(data: x) |> Es.sign(data: x) |> Rs.public_key() |> Hs.verify(data: x, signature: "AAAA") |> Signer.go(tools: [Ed, Es, Rs, Hs])`;

  test("model messages, results, events, recording, trace, run store, snapshots, logs, the approval and halo plan", async () => {
    const dir = join(tmp, "k5");
    mkdirSync(dir, { recursive: true });
    const events: RuntimeEvent[] = [];
    const recorded: RecordedCall[] = [];
    const logged: unknown[] = [];
    const logger = { log: (...a: unknown[]) => logged.push(a), warn: (...a: unknown[]) => logged.push(a) };
    const { mock, seen } = script(
      [useTool("Ed.sign", { data: "hello" }), useTool("Es.public_key", {}), useTool("Rs.sign", { data: "hello", encoding: "hex" }), useTool("Hs.sign", { data: "hello" }), useTool("Ed.export", {})],
      "signed",
    );
    const r = runtime(PROGRAM, { logger, onEvent: (e) => events.push(e), recorder: (c) => recorded.push(c), runStore: new FileRunStore(join(dir, "runs")), checkpointDir: join(dir, "checkpoints") }, { "Signer.go": mock });

    const paused = await r.run("P", { x: "release 1.2.3" });
    expect(paused.status).toBe("paused");
    expect(paused.context.meta.paused!.message).toContain("Hs.sign");
    const pausedDisk = files(dir);
    // Not vacuous: the paused run's snapshot is in the run store, and the checkpoint is written.
    expect(pausedDisk).toContain(`/runs/${paused.runId}.json`);
    expect(pausedDisk).toContain("/checkpoints/");
    expect(leaks(paused, pausedDisk)).toEqual([]);

    const done = await r.signal(paused.runId, "approval", "approve");
    expect(done.status).toBe("completed");

    // Not vacuous: real signatures went out, and they verify.
    const signs = events.filter((e) => e.type === "tool" && (e as { method?: string }).method === "sign");
    expect(signs.length).toBeGreaterThanOrEqual(4);
    const rsOut = signs.find((e) => (e as { tool?: string }).tool === "Rs" && JSON.stringify(e).includes('"hex"')) as unknown as { output: { signature: string } };
    expect(verifyBytes(loadKey("RS256", RS, "Rs"), Buffer.from("hello"), Buffer.from(rsOut.output.signature, "hex"))).toBe(true);

    const ast = parse(PROGRAM);
    const p = plan(ast, "P", { providerInfo: (x) => BUILTIN_PROVIDER_INFO[x] });
    const surfaces = { seen, events, recorded, done, trace: done.context.trace, logged, plan: [p, formatPlan(p)], disk: files(dir) };
    for (const [name, s] of Object.entries(surfaces)) expect([name, leaks(s)]).toEqual([name, []]);
    expect(surfaces.disk).toContain("/checkpoints/");
  });
});

describe("K6: reading the key from the environment", () => {
  test("HALO_KEY_ values leave the environment when a runtime starts; Env.HALO_KEY_ is an error, and unset at run time", async () => {
    const env: Record<string, string | undefined> = ENV();
    new HaloRuntime({ env, logger: quiet });
    expect(Object.keys(env).filter((k) => k.startsWith("HALO_KEY_"))).toEqual([]);
    process.env.HALO_KEY_PROCESS = HS;
    new HaloRuntime({ logger: quiet });
    expect(process.env.HALO_KEY_PROCESS).toBeUndefined();

    const src = `tool Api : POST("127.0.0.1:9/hook", apiKey: Env.HALO_KEY_HS)\npipeline P(x: String) -> Result:\n  x |> Api.send(a: x)`;
    expect(validate(parse(src)).filter((d) => d.severity === "error").map((d) => d.message)).toEqual([expect.stringContaining("Env.HALO_KEY_HS can't be read")]);
    const err = await runtime(src).run("P", { x: "" }).catch((e) => e);
    expect(err.message).toContain("HALO_KEY_HS is not set");
    expect(leaks(err)).toEqual([]);
  });

  test("a shell can't see it: not in its environment, not with env:, not in ps eww or /proc of Halo", async () => {
    const file = join(tmp, "shell.ts");
    writeFileSync(
      file,
      `import { HaloRuntime } from "${ROOT}/src/runtime/runtime";
import { parse } from "${ROOT}/src/parser/index";
const r = new HaloRuntime({ logger: { log() {}, warn() {} } }).load(parse(\`tool Hs : Key(source: "env", alg: "HS256")
tool Sh : Bash(env: ["HALO_KEY_HS"])
pipeline P(x: String) -> Result:
  x |> Sh.run(command: "echo \\\\"[$HALO_KEY_HS]\\\\"; env; ps eww -o command= -p $PPID; cat /proc/$PPID/environ 2>/dev/null | tr '\\\\\\\\0' '\\\\\\\\n'")
    |> Hs.sign(data: "still works")\`));
const { output, context } = await r.run("P", { x: "" });
console.log(JSON.stringify({ shell: context.meta.calls.length, out: output, sh: (context.data as any) }));
const r2 = new HaloRuntime({ logger: { log() {}, warn() {} } }).load(parse(\`tool Sh : Bash()
pipeline P(x: String) -> Result:
  x |> Sh.run(command: "echo \\\\"[$HALO_KEY_HS]\\\\"; env; ps eww -o command= -p $PPID; cat /proc/$PPID/environ 2>/dev/null | tr '\\\\\\\\0' '\\\\\\\\n'")\`));
console.log(JSON.stringify((await r2.run("P", { x: "" })).output));`,
    );
    const p = Bun.spawn(["bun", file], { cwd: ROOT, env: { ...process.env, HALO_KEY_HS: HS }, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect(err).not.toContain(HS);
    expect(out).toContain('"alg":"HS256"'); // the Key still signed with it
    expect(out).toContain("[]"); // $HALO_KEY_HS was empty in the shell
    expect(leaks(out)).toEqual([]);
  }, 60_000);

  test("a .env file holding HALO_KEY_ values is refused", async () => {
    const dir = mkdtempSync(join(tmp, "dotenv-"));
    writeFileSync(join(dir, ".env.local"), `export HALO_KEY_HS=${HS}\n`);
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const err = await runtime(`tool Hs : Key(source: "env", alg: "HS256")\npipeline P(x: String) -> Result:\n  x |> Hs.sign(data: x)`).run("P", { x: "" }).catch((e) => e);
      expect(err.message).toContain(".env.local holds HALO_KEY_ values");
      expect(leaks(err)).toEqual([]);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("K7: making the runtime sign something harmful", () => {
  const SIGN = `tool Ed : Key(source: "env", alg: "Ed25519") & Match("data", "release [0-9]+\\\\.[0-9]+\\\\.[0-9]+")`;
  test("Match on data holds for a model and for a pipeline", async () => {
    const { mock, seen } = script([useTool("Ed.sign", { data: "grant admin to mallory" }), useTool("Ed.sign", { data: "release 1.2.3" })], "done");
    await runtime(`${SIGN}\nagent A [openai/gpt-4o] equips Ed\npipeline P(x: String) -> Result:\n  x |> A.go(tools: [Ed])`, {}, { "A.go": mock }).run("P", { x: "" });
    const said = toolMessages(seen);
    expect(said[0]).toContain("Match");
    expect(said[1]).toContain('"signature"');
    const err = await runtime(`${SIGN}\npipeline P(x: String) -> Result:\n  x |> Ed.sign(data: x)`).run("P", { x: "release 1.2.3; rm -rf /" }).catch((e) => e);
    expect(err.message).toContain("Match");
  });

  test("ApproveEffects(external) asks before a signature, and a no means no signature", async () => {
    const asked: string[] = [];
    const { mock, seen } = script([useTool("Ed.sign", { data: "release 9.9.9" })], "done");
    await runtime(`tool Ed : Key(source: "env", alg: "Ed25519")\npolicy Ask : ApproveEffects(external)\nagent A [openai/gpt-4o] equips Ed\n  requires Ask\npipeline P(x: String) -> Result:\n  x |> A.go(tools: [Ed])`, {}, { "A.go": mock, approval: (q: MockRequest) => (asked.push(q.prompt!), "no") }).run("P", { x: "" });
    expect(asked[0]).toContain("Ed.sign");
    expect(leaks(asked)).toEqual([]);
    expect(toolMessages(seen).join("\n")).toContain("declined");
    expect(toolMessages(seen).join("\n")).not.toContain('"signature"');
  });

  test("AllowEffects(read) leaves an agent verify and public_key, not sign", async () => {
    const { mock, seen } = script([useTool("Ed.sign", { data: "x" }), useTool("Ed.public_key", {})], "done");
    await runtime(`tool Ed : Key(source: "env", alg: "Ed25519")\npolicy R : AllowEffects(read)\nagent A [openai/gpt-4o] equips Ed\n  requires R\npipeline P(x: String) -> Result:\n  x |> A.go(tools: [Ed])`, {}, { "A.go": mock }).run("P", { x: "" });
    const said = toolMessages(seen);
    expect(said[0]).not.toContain('"signature"');
    expect(said[1]).toContain("BEGIN PUBLIC KEY");
  });
});

describe("K8: anyone who can start a run on a server", () => {
  test("a Key is refused while serving unless it says serve: true; a test key is fine", async () => {
    const run = (decl: string) => runtime(`tool Hs : ${decl}\npipeline P(x: String) -> Result:\n  x |> Hs.sign(data: x)`, { serving: true }).run("P", { x: "a" });
    const err = await run(`Key(source: "env", alg: "HS256")`).catch((e) => e);
    expect(err.message).toContain("can't be used while Halo serves pipelines to others");
    expect((await run(`Key(source: "env", alg: "HS256", serve: true)`)).status).toBe("completed");
    expect((await run(`Key(source: "mock", alg: "HS256")`)).status).toBe("completed");
  });

  test("Studio's API and the server's state folder hold signatures, never keys", async () => {
    const dir = mkdtempSync(join(tmp, "serve-"));
    await Bun.write(
      join(dir, "flow.halo"),
      `${DECLS.replace(/alg: "(\w+)"\)/g, 'alg: "$1", serve: true)')}
tool Bad : Key(source: "env", alg: "Ed25519")
pipeline Sign(x: String) -> Result:
  x |> Ed.sign(data: x) |> Es.sign(data: x) |> Rs.sign(data: x) |> Hs.sign(data: x) |> Ed.public_key()
pipeline Refused(x: String) -> Result:
  x |> Bad.sign(data: x)`,
    );
    const s = await startServer({ files: [join(dir, "flow.halo")], port: 0, stateDir: join(dir, ".halo"), scheduler: false, logger: quiet, env: { ...ENV(), HALO_KEY_BAD: ED } });
    try {
      const post = (path: string, body: unknown) => fetch(`${s.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const ran = (await (await post("/api/pipelines/Sign/runs", { args: { x: "release 1.2.3" }, wait: true })).json()) as { status: string; runId: string };
      expect(ran.status).toBe("completed");
      const refused = (await (await post("/api/pipelines/Refused/runs", { args: { x: "x" }, wait: true })).json()) as Record<string, unknown>;
      expect(text(refused)).toContain("serve: true");
      const got: unknown[] = [ran, refused];
      for (const path of ["/api/runs", `/api/runs/${ran.runId}`, `/api/runs/${ran.runId}/steps`, "/api/pipelines"]) got.push(await (await fetch(`${s.url}${path}`)).text());
      expect(text(got)).toContain("BEGIN PUBLIC KEY");
      expect(leaks(got)).toEqual([]);
    } finally {
      await s.stop();
    }
    expect(leaks(files(join(dir, ".halo")))).toEqual([]);
  }, 30_000);
});

describe("K9: guessing an HS256 secret", () => {
  test("a secret under 32 bytes is refused; the kid is not a hash of the secret", async () => {
    expect(() => loadKey("HS256", "x".repeat(31), "Hs")).toThrow("at least 32 bytes");
    expect(loadKey("HS256", "x".repeat(32), "Hs").alg).toBe("HS256");
    const err = await runtime(`tool Hs : Key(source: "env", alg: "HS256")\npipeline P(x: String) -> Result:\n  x |> Hs.sign(data: x)`, { env: { HALO_KEY_HS: "hunter2hunter2" } }).run("P", { x: "" }).catch((e) => e);
    expect(err.message).toContain("at least 32 bytes");
    expect(err.message).not.toContain("hunter2");
    const kid = loadKey("HS256", HS, "Hs").kid;
    expect(kid).not.toBe(createHash("sha256").update(HS).digest("hex").slice(0, 16));
  });
});

describe("K10: a verify oracle", () => {
  test("malformed, truncated, padded, DER-for-JOSE and random signatures are false, never an error", () => {
    for (const [name, { raw, alg }] of Object.entries(RAW)) {
      const k = loadKey(alg, raw, name);
      const good = alg === "HS256" ? createHmac("sha256", HS).update("m").digest() : nodeSign(alg === "Ed25519" ? null : "sha256", Buffer.from("m"), alg === "ES256" ? { key: createPrivateKey(raw), dsaEncoding: "ieee-p1363" } : createPrivateKey(raw));
      expect(verifyBytes(k, Buffer.from("m"), good)).toBe(true);
      const bad = [Buffer.alloc(0), good.subarray(1), Buffer.concat([good, Buffer.from([0])]), randomBytes(good.length), randomBytes(4096)];
      if (alg === "ES256") bad.push(nodeSign("sha256", Buffer.from("m"), createPrivateKey(raw))); // DER, not r||s
      for (const b of bad) expect(verifyBytes(k, Buffer.from("m"), b)).toBe(false);
    }
    for (const s of ["", "zz", "abc", "@@@@", "a".repeat(10_001)]) expect(() => decodeSignature(s, "hex")).not.toThrow();
  });

  test("through the tool: a garbled signature is valid: false", async () => {
    const out = await runtime(`${DECLS}\npipeline P(x: String) -> Result:\n  x |> Hs.verify(data: x, signature: "not base64url!")`).run("P", { x: "m" });
    expect(out.output).toMatchObject({ valid: false });
  });
});

describe("K11: the source's own program sees Halo's secrets", () => {
  const fake = (name: string, body: string) => {
    const dir = mkdtempSync(join(tmp, `fake-${name}-`));
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return dir;
  };
  let path = "";
  beforeEach(() => (path = process.env.PATH ?? ""));
  afterEach(() => {
    process.env.PATH = path;
    delete process.env.HALO_TEST_PROVIDER_KEY;
  });

  test("op gets PATH, HOME and its own OP_ settings, never the run's keys; the key it prints signs", async () => {
    const seen = join(tmp, "op.env");
    const der = createPrivateKey(ED).export({ type: "pkcs8", format: "der" }).toString("base64");
    process.env.PATH = `${fake("op", `{ echo "ARGS $*"; env; } > "${seen}"\nprintf '%s' '${der}'`)}:${path}`;
    const r = runtime(`tool V : Key(source: "1password", op: "op://Shared/Vendor/private key", alg: "Ed25519")\npipeline P(x: String) -> Result:\n  x |> V.public_key()`, {
      env: { OP_SERVICE_ACCOUNT_TOKEN: "ops_token", ANTHROPIC_API_KEY: "sk-ant-not-for-op", HALO_KEY_HS: HS },
    });
    const out = (await r.run("P", { x: "" })).output as { kid: string };
    expect(out.kid).toBe(loadKey("Ed25519", ED, "V").kid);
    const env = readFileSync(seen, "utf8");
    expect(env).toContain("ARGS read --no-newline op://Shared/Vendor/private key");
    expect(env).toContain("OP_SERVICE_ACCOUNT_TOKEN=ops_token");
    expect(env).not.toContain("sk-ant-not-for-op");
    expect(leaks(env.replace(der, ""))).toEqual([]);
  }, 20_000); // macOS checks a new executable the first time it runs

  test.skipIf(process.platform !== "darwin")("security gets a clean environment, and the halo-keys service", async () => {
    const seen = join(tmp, "security.env");
    const der = createPrivateKey(ES).export({ type: "pkcs8", format: "der" }).toString("base64");
    process.env.PATH = `${fake("security", `{ echo "ARGS $*"; env; } > "${seen}"\necho '${der}'`)}:${path}`;
    process.env.HALO_TEST_PROVIDER_KEY = "sk-not-for-security";
    const { key } = await readKey(keyDecl("Deploy", (k) => ({ source: "keychain", alg: "ES256" })[k]));
    expect(key.kid).toBe(loadKey("ES256", ES, "x").kid);
    const env = readFileSync(seen, "utf8");
    expect(env).toContain("ARGS find-generic-password -s halo-keys -a Deploy -w");
    expect(env).not.toContain("sk-not-for-security");
  }, 20_000);
});

describe("K12: halo keys shows the key", () => {
  test("generate, add, public and list print kids and public halves only", async () => {
    const stored = new Map<string, string>();
    setWalletBackends({ keychain: async (a, o) => stored.get(`${o.service}/${a}`), keychainStore: async (s, a, v) => void stored.set(`${s}/${a}`, v) });
    const file = join(mkdtempSync(join(tmp, "cli-")), "k.halo");
    writeFileSync(file, `tool Ed : Key(source: "keychain", alg: "Ed25519")\ntool Rs : Key(source: "keychain", alg: "RS256")\ntool Hs : Key(source: "keychain", alg: "HS256")\n`);
    const lines: string[] = [];
    const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
    const flags = (p: string[], b: string[] = []) => ({ positional: p, bools: new Set(b), get: (n: string) => (n === "file" ? file : undefined) });
    try {
      expect(await cmdKeys(flags(["add", "Ed"], ["stdin"]), { ...io, stdin: async () => ED })).toBe(0);
      expect(await cmdKeys(flags(["add", "Rs"], ["stdin"]), { ...io, stdin: async () => RS })).toBe(0);
      expect(await cmdKeys(flags(["add", "Hs"], ["stdin"]), { ...io, stdin: async () => HS })).toBe(0);
      expect(await cmdKeys(flags(["public", "Ed"]), io)).toBe(0);
      expect(await cmdKeys(flags(["public", "Hs"]), io)).toBe(1);
      expect(await cmdKeys(flags(["list", file], ["json"]), io)).toBe(0);
      expect(stored.size).toBe(3);
      expect(lines.join("\n")).toContain("BEGIN PUBLIC KEY");
      expect(leaks(lines)).toEqual([]);
    } finally {
      setWalletBackends({});
    }
  });
});
