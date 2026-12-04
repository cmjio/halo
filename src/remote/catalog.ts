/**
 * The catalog: which Halo instances exist (proposals/halo-discovery.md, "The catalog").
 *
 *   { "catalog": 1,
 *     "instances": [ { "name": "finance", "owner": "finance-platform@corp.example", "tier": "critical",
 *                      "description": "Ledgers and payments",
 *                      "environments": { "prod": "https://finance.halo.corp.example" } } ] }
 *
 * A file in a platform team's repo, or served over https. It lists instances and carries no trust:
 * a call goes straight from the caller to the pinned address, and the token and the pin decide
 * whether it is allowed.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { urlProblem } from "./provider.js";

export interface CatalogInstance {
  name: string;
  owner: string;
  tier: string;
  description?: string;
  environments: Record<string, string>;
}

export interface Catalog {
  catalog: 1;
  instances: CatalogInstance[];
}

export class CatalogError extends Error {}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A catalog from its parsed JSON, or an error that says which entry is wrong. */
export function parseCatalog(raw: unknown, source: string): Catalog {
  const bad = (message: string): never => {
    throw new CatalogError(`${source}: ${message}`);
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad(`a catalog is a JSON object like {"catalog": 1, "instances": [...]}`);
  const doc = raw as { catalog?: unknown; instances?: unknown };
  if (doc.catalog !== 1) return bad(`"catalog" must be 1 (this Halo reads catalog version 1; this file says ${JSON.stringify(doc.catalog ?? null)})`);
  if (!Array.isArray(doc.instances)) return bad(`"instances" must be a list of instances`);
  const seen = new Set<string>();
  const instances = doc.instances.map((entry, i): CatalogInstance => {
    const at = `instances[${i}]${entry && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string" ? ` (${(entry as { name: string }).name})` : ""}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return bad(`${at} must be an object`);
    const e = entry as Record<string, unknown>;
    if (typeof e.name !== "string" || !NAME.test(e.name)) return bad(`${at}: "name" must be a short name like "finance"`);
    if (seen.has(e.name)) return bad(`${at}: "${e.name}" is listed twice`);
    seen.add(e.name);
    if (typeof e.owner !== "string" || !e.owner.trim()) return bad(`${at}: "owner" must say who to ask (a team or a mailbox)`);
    if (typeof e.tier !== "string" || !e.tier.trim()) return bad(`${at}: "tier" must be a word like "critical" or "standard"`);
    if (e.description !== undefined && typeof e.description !== "string") return bad(`${at}: "description" must be text`);
    const envs = e.environments;
    if (!envs || typeof envs !== "object" || Array.isArray(envs) || !Object.keys(envs).length) return bad(`${at}: "environments" must map each environment to its address, like {"prod": "https://finance.halo.corp.example"}`);
    for (const [env, url] of Object.entries(envs)) {
      if (!NAME.test(env)) return bad(`${at}: environment name "${env}" isn't a short name like "prod"`);
      if (typeof url !== "string") return bad(`${at}: environments.${env} must be an address`);
      const problem = urlProblem(url.trim());
      if (problem) return bad(`${at}: environments.${env}: ${problem}`);
    }
    return {
      name: e.name,
      owner: e.owner,
      tier: e.tier,
      ...(e.description ? { description: e.description } : {}),
      environments: Object.fromEntries(Object.entries(envs as Record<string, string>).map(([env, url]) => [env, url.trim().replace(/\/+$/, "")])),
    };
  });
  return { catalog: 1, instances };
}

/** Read a catalog from a file (relative to `root`) or an https address. Redirects aren't followed. */
export async function loadCatalog(source: string, o: { root: string; fetch?: typeof fetch }): Promise<Catalog> {
  let text: string;
  if (/^https?:\/\//i.test(source)) {
    const problem = urlProblem(source);
    if (problem) throw new CatalogError(`catalog ${problem}`);
    let res: Response;
    try {
      res = await (o.fetch ?? fetch)(source, { redirect: "manual", signal: AbortSignal.timeout(30_000), headers: { Accept: "application/json" } });
    } catch (err) {
      throw new CatalogError(`can't reach the catalog at ${source}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status >= 300 && res.status < 400) throw new CatalogError(`the catalog at ${source} answered a redirect (${res.status}${res.headers.get("location") ? ` to ${res.headers.get("location")}` : ""}); catalogs aren't fetched through redirects: use its final address`);
    if (!res.ok) throw new CatalogError(`the catalog at ${source} answered ${res.status}`);
    text = await res.text();
  } else {
    try {
      text = readFileSync(resolve(o.root, source), "utf8");
    } catch {
      throw new CatalogError(`can't read the catalog file ${source}`);
    }
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new CatalogError(`${source} isn't JSON`);
  }
  return parseCatalog(raw, source);
}
