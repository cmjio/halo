/**
 * Fixes from the 1.12.0 OAuth review: a broken credentials or trust file is never saved over, the
 * store lock stays held while its holder works, token requests time out, audience/resource go on
 * every request, and discovery under serve connects to the address it checked.
 */

import { test, expect, describe, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeOAuth } from "./fixtures/oauth-server";
import { TokenBroker, authorizationRequest, checkRedirect, connectionFrom, pollDevice, startDevice, type OAuthConnection } from "../src/runtime/oauth";
import { CorruptCredentialsError, FileTokenStore, withFileLock } from "../src/runtime/oauth-store";
import { readTrust, trustFile, writeTrust } from "../src/registry/trust";
import { pinnedRequest } from "../src/runtime/mcp-auth";

const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
const servers: Array<{ stop(): void }> = [];
afterAll(() => {
  for (const s of servers) s.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function conn(s: ReturnType<typeof startFakeOAuth>, extra: Record<string, unknown> = {}): OAuthConnection {
  const settings: Record<string, unknown> = { authorizeUrl: `${s.issuer}/authorize`, tokenUrl: `${s.issuer}/token`, deviceUrl: `${s.issuer}/device`, issuer: s.issuer, clientId: s.clientId, scopes: ["read"], ...extra };
  return connectionFrom("Acme", (k) => settings[k], tmp("halo-oauth-project-"));
}

async function login(broker: TokenBroker, c: OAuthConnection) {
  const redirect = "http://127.0.0.1:1/callback/x";
  const req = authorizationRequest(c, redirect);
  const back = new URL((await fetch(req.url, { redirect: "manual" })).headers.get("location")!);
  return broker.exchangeCode(c, checkRedirect(c, back.searchParams, req.state), req.verifier, redirect);
}

describe("a broken credentials file is never saved over", () => {
  const key = { project: "/p", connection: "Acme", tokenUrl: "https://t", clientId: "c" };
  for (const [what, text] of [
    ["truncated", '{"version":1,"entries":{"abc":{"accessToken":"at-1","refre'],
    ["empty", ""],
    ["not an index", "[1,2]"],
  ] as const) {
    test(`${what}: reads and saves throw, and the file is left as it was`, async () => {
      const path = join(tmp("halo-creds-"), "credentials.json");
      writeFileSync(path, text, { mode: 0o600 });
      const store = new FileTokenStore(path);
      expect(() => store.list()).toThrow(CorruptCredentialsError);
      await expect(store.get(key)).rejects.toThrow(/won't overwrite it/);
      await expect(store.put(key, { ...key, user: "local", grant: "authorization_code", connectedAt: "now", accessToken: "new" })).rejects.toThrow(CorruptCredentialsError);
      await expect(store.delete(key)).rejects.toThrow(CorruptCredentialsError);
      expect(readFileSync(path, "utf8")).toBe(text);
    });
  }

  test("a missing file is still empty, and the first save makes it", async () => {
    const path = join(tmp("halo-creds-"), "credentials.json");
    const store = new FileTokenStore(path);
    expect(store.list()).toEqual([]);
    await store.put(key, { ...key, user: "local", grant: "authorization_code", connectedAt: "now", accessToken: "a" });
    expect((await store.get(key))?.accessToken).toBe("a");
  });
});

describe("a broken trust file is never saved over", () => {
  test("reading trusts nothing; writing throws and leaves the file", () => {
    const project = tmp("halo-trust-project-");
    const text = '{"/Users/me/other": {"@acme/clock": "abc"';
    writeFileSync(trustFile(), text);
    try {
      expect(readTrust(project)).toEqual({});
      expect(() => writeTrust(project, { "@acme/x": "123" })).toThrow(/won't overwrite it/);
      expect(readFileSync(trustFile(), "utf8")).toBe(text);
    } finally {
      rmSync(trustFile(), { force: true });
    }
    // A good file still works.
    writeTrust(project, { "@acme/x": "123" });
    expect(readTrust(project)).toEqual({ "@acme/x": "123" });
    rmSync(trustFile(), { force: true });
  });
});

describe("the store lock", () => {
  test("stays held past staleMs while its holder is working, and another process waits for it", async () => {
    const dir = tmp("halo-lock-");
    const lock = join(dir, "x.lock");
    const log = join(dir, "log");
    // Another process, which judges the lock stale after 150 ms of no touching.
    const other = join(dir, "other.ts");
    writeFileSync(
      other,
      `import { withFileLock } from ${JSON.stringify(join(import.meta.dir, "../src/runtime/oauth-store.ts"))};
import { appendFileSync } from "node:fs";
await withFileLock(${JSON.stringify(lock)}, async () => appendFileSync(${JSON.stringify(log)}, "other\\n"), { staleMs: 150, waitMs: 5000 });`,
    );
    let child: ReturnType<typeof Bun.spawn> | undefined;
    await withFileLock(
      lock,
      async () => {
        writeFileSync(log, "holder-start\n");
        child = Bun.spawn(["bun", other], { stdout: "ignore", stderr: "inherit" });
        // Hold it four times as long as the other process's staleMs.
        await Bun.sleep(600);
        writeFileSync(log, readFileSync(log, "utf8") + "holder-end\n");
      },
      { staleMs: 150 },
    );
    expect(await child!.exited).toBe(0);
    expect(readFileSync(log, "utf8")).toBe("holder-start\nholder-end\nother\n");
    expect(existsSync(lock)).toBe(false);
  });

  test("a lock nobody touches is still taken over once stale", async () => {
    const lock = join(tmp("halo-lock-"), "x.lock");
    writeFileSync(lock, JSON.stringify({ pid: 1, host: "elsewhere", nonce: "n", at: Date.now() - 60_000 }));
    expect(await withFileLock(lock, async () => "got it", { waitMs: 1000 })).toBe("got it");
  });
});

describe("token requests", () => {
  test("every one carries a signal, so a hung token endpoint can't hold the lock forever", async () => {
    const s = startFakeOAuth();
    servers.push(s);
    const signals: Array<AbortSignal | null | undefined> = [];
    const spy = ((url: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal);
      return fetch(url, init);
    }) as typeof fetch;
    const c = conn(s);
    const broker = new TokenBroker({ fetch: spy });
    await login(broker, c);
    await broker.token(c, { minValidMs: 1e12 });
    expect(signals.length).toBeGreaterThanOrEqual(2);
    for (const sig of signals) expect(sig).toBeInstanceOf(AbortSignal);
  });

  test("audience: and resource: go on the authorize URL and every token request", async () => {
    const s = startFakeOAuth();
    servers.push(s);
    const c = conn(s, { audience: "https://api.acme.test", resource: "https://api.acme.test/v1" });
    const want = { audience: "https://api.acme.test", resource: "https://api.acme.test/v1" };
    const url = new URL(authorizationRequest(c, "http://127.0.0.1:1/cb").url);
    expect({ audience: url.searchParams.get("audience"), resource: url.searchParams.get("resource") }).toEqual(want);

    const broker = new TokenBroker();
    await login(broker, c);
    await broker.token(c, { minValidMs: 1e12 });
    const device = await startDevice(c);
    void pollDevice(broker, c, device, { sleep: async () => {}, signal: AbortSignal.timeout(200) }).catch(() => {});
    await Bun.sleep(50);
    const posts = s.state.requests.filter((r) => r.form && (r.path === "/token" || r.path === "/device"));
    const grants = new Set(posts.map((r) => r.form!.grant_type ?? "device_authorization"));
    expect(grants).toEqual(new Set(["authorization_code", "refresh_token", "device_authorization", "urn:ietf:params:oauth:grant-type:device_code"]));
    for (const r of posts) expect({ audience: r.form!.audience, resource: r.form!.resource }).toEqual(want);
  });
});

describe("discovery under serve connects to the address it checked", () => {
  test("https: the URL names the address; Host and the TLS name are the host's", () => {
    const p = pinnedRequest(new URL("https://auth.example.com:8443/.well-known/oauth-authorization-server?x=1"), "93.184.216.34");
    expect(p.target.toString()).toBe("https://93.184.216.34:8443/.well-known/oauth-authorization-server?x=1");
    expect(p.headers).toEqual({ Host: "auth.example.com:8443" });
    expect(p.tls?.serverName).toBe("auth.example.com");
  });

  test("an IPv6 address is bracketed", () => {
    expect(pinnedRequest(new URL("https://auth.example.com/x"), "2606:2800:220:1::1").target.host).toBe("[2606:2800:220:1::1]");
  });

  test("the certificate is checked against the name, not the address", () => {
    const p = pinnedRequest(new URL("https://auth.example.com/x"), "93.184.216.34");
    const cert = { subject: { CN: "auth.example.com" }, subjectaltname: "DNS:auth.example.com" } as never;
    expect(p.tls!.checkServerIdentity("93.184.216.34", cert)).toBeUndefined();
    const other = { subject: { CN: "evil.example" }, subjectaltname: "DNS:evil.example" } as never;
    expect(p.tls!.checkServerIdentity("93.184.216.34", other)).toBeInstanceOf(Error);
  });
});
