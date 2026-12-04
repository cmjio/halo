/**
 * Peers: other Halo instances that call this one (halo.json `peers`), each with a token of its
 * own. A peer is not a person: it can see and call only what `discovery.expose` names, through
 * the small API below, and it can never answer a run's approval (that belongs to this instance's
 * own people).
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { PeerConfig } from "../remote/types.js";

const digestOf = (token: string): Buffer => createHash("sha256").update(token).digest();
const HASHED = /^sha256:([0-9a-f]{64})$/i;

export interface PeerTable {
  names: string[];
  /** The peer a bearer token belongs to. Every peer is compared, so how long it takes doesn't say which one matched. */
  match(token: string): string | undefined;
}

/**
 * Peers from halo.json: a token is "Env.NAME" (read from the environment), a plain string, or
 * "sha256:<hex of the token>" (only the hash is kept). `taken` are the tokens of the operator and
 * users, which a peer may not share. Every problem is returned, none thrown.
 */
export function loadPeers(config: Record<string, PeerConfig> | undefined, fromEnv: (v: string | undefined) => string | undefined, taken: string[]): { table: PeerTable; problems: string[] } {
  const problems: string[] = [];
  const digests = new Map<string, Buffer>();
  if (config !== undefined && (!config || typeof config !== "object" || Array.isArray(config))) problems.push("peers is an object of peer name to { token }");
  else {
    const same = (a: Buffer, b: Buffer) => timingSafeEqual(a, b);
    const takenDigests = taken.map(digestOf);
    for (const [name, p] of Object.entries(config ?? {})) {
      if (!/^[\w.-]+$/.test(name)) {
        problems.push(`peers: "${name}" can't be a peer's name (letters, digits, _ . -)`);
        continue;
      }
      const raw = p && typeof p === "object" ? p.token : undefined;
      const value = typeof raw === "string" ? fromEnv(raw) : undefined;
      if (!value) {
        problems.push(`peers.${name}.token ${raw === undefined ? "is missing" : `"${raw}" is empty or not set`}`);
        continue;
      }
      const hashed = HASHED.exec(value);
      if (/^sha256:/i.test(value) && !hashed) {
        problems.push(`peers.${name}.token looks like a hash but isn't "sha256:" followed by 64 hex digits`);
        continue;
      }
      const digest = hashed ? Buffer.from(hashed[1]!, "hex") : digestOf(value);
      if ([...digests.values()].some((d) => same(d, digest))) problems.push(`peers.${name}.token is the same as another peer's token: each peer needs its own`);
      else if (takenDigests.some((d) => same(d, digest))) problems.push(`peers.${name}.token is the same as the operator's or a user's token: each peer needs its own`);
      digests.set(name, digest);
    }
  }
  return {
    problems,
    table: {
      names: [...digests.keys()],
      match(token) {
        const given = digestOf(token);
        let found: string | undefined;
        for (const [name, d] of digests) if (timingSafeEqual(given, d)) found ??= name;
        return found;
      },
    },
  };
}

/** The only endpoints a peer may use. /mcp, the manifest, the agent card and /a2a sit outside /api: a peer may use them (limited to its own runs and what is exposed to it). */
const PEER_API: Array<[method: string, path: RegExp]> = [
  ["POST", /^\/a2a$/],
  ["GET", /^\/\.well-known\/agent-card\.json$/],
  ["GET", /^\/api\/me$/],
  ["GET", /^\/api\/pipelines$/],
  ["GET", /^\/api\/pipelines\/\w+\/plan$/],
  ["POST", /^\/api\/pipelines\/\w+\/runs$/],
  ["GET", /^\/api\/runs\/[\w-]+\/result$/],
  ["POST", /^\/api\/runs\/[\w-]+\/stop$/],
];

export const peerMay = (method: string, path: string): boolean => PEER_API.some(([m, re]) => m === method && re.test(path));
