/**
 * `halo keys`: put a signing key where a `Key` tool reads it, without showing it, and give out its
 * public half.
 *
 *   halo keys list [files]       every Key in the project: source, alg, whether its key is there; never a key
 *   halo keys add <Name>         a key typed at a hidden prompt (or a PEM piped in with --stdin), into the Keychain
 *   halo keys generate <Name>    a new key made inside Halo and stored in the Keychain; prints only its public half
 *   halo keys public <Name>      the public half (PEM and JWK) and kid, for whoever checks the signatures
 *   halo keys remove <Name>      remove a key from the Keychain
 *
 * A key reaches `security` on its standard input as one line of base64 PKCS#8 (or, for HS256, the
 * secret), never on a command line. The Keychain item trusts no app, so macOS asks before anything
 * reads it, Halo included. Nothing here prints a private key or a secret.
 */

import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { parse } from "./parser/index.js";
import type { ToolDeclaration, Value } from "./parser/types.js";
import { keyDecl, keyDeclProblems, keyLocation, KEYS_KEYCHAIN_SERVICE, generateKeyText, loadKey, publicKeyOf, readKey, keyEnvName, type KeyDecl } from "./runtime/keys.js";
import { capturedValue, captureWalletEnv, keychainHas, walletBackends } from "./runtime/wallet.js";
import { filesFrom, keychainAddLine, q, readValue, security, WalletCliError, type Io, type WalletFlags } from "./wallet-cli.js";

function fail(msg: string): never {
  throw new WalletCliError(msg);
}

const literal = (v: Value | undefined): unknown =>
  v === undefined ? undefined : v.kind === "string" || v.kind === "number" || v.kind === "bool" ? v.value : v.kind === "null" ? null : { kind: v.kind };

interface Found {
  decl: KeyDecl;
  file: string;
}

/** The Key declarations in these files, read as written. */
function keys(files: string[]): { found: Found[]; problems: string[] } {
  const found: Found[] = [];
  const problems: string[] = [];
  for (const file of files) {
    const ast = parse(readFileSync(file, "utf8"));
    for (const t of ast.tools as ToolDeclaration[]) {
      if (t.provider !== "Key") continue;
      const get = (k: string) => literal(t.argList.find((a) => a.name === k)?.value);
      const where = relative(process.cwd(), file) || file;
      const p = keyDeclProblems(get);
      if (t.argList.some((a) => !a.name || (a.value.kind === "ref" && a.value.path[0] === "Env"))) p.unshift("a Key names where its key is (source:, alg:, item:, op:), never the key or Env.X");
      if (p.length) {
        problems.push(`${where}: ${t.name}: ${p[0]}`);
        continue;
      }
      found.push({ decl: keyDecl(t.name, get), file: where });
    }
  }
  return { found, problems };
}

function findKey(flags: WalletFlags, verb: string): Found {
  const name = flags.positional[1];
  if (!name) fail(`Name the key, as declared: halo keys ${verb} <Name>`);
  const files = filesFrom(flags.get("file") ? [flags.get("file")!] : []);
  const { found, problems } = keys(files);
  const matches = found.filter((f) => f.decl.name === name);
  if (!matches.length) {
    const p = problems.find((x) => x.includes(`: ${name}: `));
    fail(p ?? `No Key named ${name} in ${files.length === 1 ? files[0] : "this project"}${found.length ? ` (there is ${found.map((f) => f.decl.name).join(", ")})` : ""}`);
  }
  const where = new Set(matches.map((m) => `${m.decl.source}:${m.decl.item}:${m.decl.op ?? ""}:${m.decl.alg}`));
  if (where.size > 1) fail(`${name} is declared in ${matches.map((m) => m.file).join(" and ")} with different settings; pass the file with --file`);
  return matches[0]!;
}

/** What to do for a source this command doesn't store into. */
function notKeychain(decl: KeyDecl, io: Io): number {
  switch (decl.source) {
    case "mock":
      io.out(`${decl.name} uses the mock source: a test key is made for each process, so there's nothing to store.`);
      return 0;
    case "env":
      io.out(`${decl.name} reads ${keyEnvName(decl.item)} from the environment Halo starts with (a PEM, base64 PKCS#8, or for HS256 the secret). Set it there, not in a .env file, which Halo refuses for keys.`);
      return 0;
    case "1password":
      io.out(`${decl.name} reads ${decl.op}. Put the key there in 1Password (a PEM, base64 PKCS#8, or for HS256 the secret).`);
      return 0;
    default:
      return 1;
  }
}

/** Store one line in the Keychain under halo-keys, unless something is there and --force wasn't given. */
async function store(decl: KeyDecl, text: string, force: boolean): Promise<void> {
  if (!force && (await keychainHas(KEYS_KEYCHAIN_SERVICE, decl.item))) fail(`The Keychain already holds a key for ${decl.name} (account ${decl.item}); nothing was stored. --force replaces it, and anything that checks the old key's signatures will need the new public key`);
  const b = walletBackends();
  if (b.keychainStore) return b.keychainStore(KEYS_KEYCHAIN_SERVICE, decl.item, text);
  if (process.platform !== "darwin") fail(`The keychain source is the macOS Keychain; on this system use source: "1password" or "env"`);
  const r = await security(keychainAddLine(decl.item, text, undefined, { service: KEYS_KEYCHAIN_SERVICE, label: "Halo key" }));
  if (r.code !== 0) fail(`The Keychain didn't store it: ${r.err.split(text).join("…") || `exit ${r.code}`}`);
}

function printPublic(decl: KeyDecl, kid: string, pub: ReturnType<typeof publicKeyOf> | undefined, io: Io): void {
  io.out(`kid ${kid}`);
  if (pub) {
    io.out(pub.pem.trimEnd());
    io.out(JSON.stringify(pub.jwk));
  } else io.out(`${decl.name} is HS256: a shared secret, with no public half to show.`);
}

async function add(flags: WalletFlags, io: Io): Promise<number> {
  const { decl } = findKey(flags, "add");
  if (decl.source !== "keychain") return notKeychain(decl, io);
  if (process.platform !== "darwin" && !walletBackends().keychainStore) fail(`The keychain source is the macOS Keychain; on this system use source: "1password" or "env"`);
  let value = await readValue(flags, `${decl.name}'s ${decl.alg} key (a PEM needs --stdin)`, io);
  if (!value.trim()) fail("The key is empty; nothing was stored");
  const key = loadKey(decl.alg, value, decl.name);
  let text = "";
  try {
    if (key.alg === "HS256") {
      text = value.replace(/\r?\n$/, "");
      if (/[\u0000-\u001f\u007f]/.test(text)) fail("An HS256 secret is one line of text, with no control characters; nothing was stored");
    } else {
      const der = key.private!.export({ type: "pkcs8", format: "der" });
      text = der.toString("base64");
      der.fill(0);
    }
    await store(decl, text, flags.bools.has("force"));
    io.out(`Stored ${decl.name} (${decl.alg}) in the Keychain. macOS will ask before anything reads it.`);
    printPublic(decl, key.kid, key.public ? publicKeyOf(key, decl.name) : undefined, io);
    return 0;
  } finally {
    key.secret?.fill(0);
    value = text = "";
  }
}

async function generate(flags: WalletFlags, io: Io): Promise<number> {
  const { decl } = findKey(flags, "generate");
  if (decl.source !== "keychain") fail(`halo keys generate stores into the Keychain, and ${decl.name} uses source: "${decl.source}". Make the key where that source keeps it`);
  if (decl.alg === "HS256") fail(`${decl.name} is HS256: a secret you share with whoever checks its signatures, so someone has to see it. Make it where they can, and store it with halo keys add ${decl.name}`);
  if (process.platform !== "darwin" && !walletBackends().keychainStore) fail(`The keychain source is the macOS Keychain; on this system use source: "1password" or "env"`);
  let text = generateKeyText(decl.alg);
  try {
    const key = loadKey(decl.alg, text, decl.name);
    await store(decl, text, flags.bools.has("force"));
    io.out(`Made a new ${decl.alg} key for ${decl.name} and stored it in the Keychain. It has never been shown; this is its public half:`);
    printPublic(decl, key.kid, publicKeyOf(key, decl.name), io);
    return 0;
  } finally {
    text = "";
  }
}

async function publicKey(flags: WalletFlags, io: Io): Promise<number> {
  const { decl } = findKey(flags, "public");
  if (decl.source === "mock") fail(`${decl.name} uses the mock source: its test key is made fresh for each process, so its public half changes every run`);
  if (decl.alg === "HS256") fail(`${decl.name} is HS256: a shared secret has no public half, and Halo never shows the secret`);
  captureWalletEnv(process.env);
  const { key } = await readKey(decl);
  const pub = publicKeyOf(key, decl.name);
  if (flags.bools.has("json")) io.out(JSON.stringify(pub, null, 2));
  else printPublic(decl, key.kid, pub, io);
  return 0;
}

async function list(flags: WalletFlags, io: Io): Promise<number> {
  captureWalletEnv(process.env);
  const { found, problems } = keys(filesFrom(flags.positional.slice(1)));
  const rows = await Promise.all(
    found.map(async ({ decl, file }) => {
      let set: boolean | undefined;
      if (decl.source === "mock") set = true;
      else if (decl.source === "env") set = !!capturedValue(keyEnvName(decl.item));
      else if (decl.source === "keychain") set = await keychainHas(KEYS_KEYCHAIN_SERVICE, decl.item).catch(() => undefined);
      return { key: decl.name, file, source: decl.source, alg: decl.alg, from: keyLocation(decl), ...(decl.serve ? { serve: true } : {}), state: set === undefined ? "unknown" : set ? "set" : "missing" };
    }),
  );
  if (flags.bools.has("json")) {
    io.out(JSON.stringify({ keys: rows, problems }, null, 2));
    return problems.length ? 1 : 0;
  }
  if (!rows.length && !problems.length) io.out("No Key declarations here.");
  for (const r of rows) io.out(`${r.key}  ${r.alg}, ${r.source}${r.serve ? ", serve" : ""}  ${r.state}  (${r.from}; ${r.file})`);
  for (const p of problems) io.err(`! ${p}`);
  return problems.length ? 1 : 0;
}

async function remove(flags: WalletFlags, io: Io): Promise<number> {
  const { decl } = findKey(flags, "remove");
  if (decl.source !== "keychain") fail(`${decl.name} uses the ${decl.source} source; remove its key there`);
  const r = await security(`delete-generic-password -s ${q(KEYS_KEYCHAIN_SERVICE)} -a ${q(decl.item)}\n`);
  io.out(r.code === 0 ? `Removed ${decl.name}'s key from the Keychain` : `${decl.name} had no key in the Keychain`);
  return 0;
}

export const KEYS_HELP = `halo keys: signing keys a Key tool uses but never shows

  halo keys list [files]       Each Key: its algorithm, source, and whether its key is there (--json)
  halo keys add <Name>         Store a key in the Keychain, typed at a hidden prompt (--stdin to pipe
                               in a PEM, --file <f.halo> to say which declaration, --force to replace)
  halo keys generate <Name>    Make a new key and store it in the Keychain; prints only its public half
  halo keys public <Name>      The key's public half (PEM and JWK) and kid (--json)
  halo keys remove <Name>      Remove a key from the Keychain`;

export async function cmdKeys(flags: WalletFlags, io: Io = { out: (l) => console.log(l), err: (l) => console.error(l) }): Promise<number> {
  try {
    switch (flags.positional[0]) {
      case "add":
        return await add(flags, io);
      case "generate":
        return await generate(flags, io);
      case "public":
        return await publicKey(flags, io);
      case "remove":
        return await remove(flags, io);
      case "list":
      case undefined:
        return await list(flags, io);
      default:
        io.out(KEYS_HELP);
        return flags.positional[0] === "help" ? 0 : 1;
    }
  } catch (err) {
    if (err instanceof WalletCliError) {
      io.err(`Error: ${err.message}`);
      return 1;
    }
    if (err instanceof Error && "code" in err && typeof err.code === "string" && err.code.startsWith("KEY_")) {
      io.err(`Error: ${err.message}`);
      return 1;
    }
    throw err;
  }
}
