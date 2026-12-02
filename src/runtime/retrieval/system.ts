/**
 * `System.Fuse`, `System.Pack` and `System.Rescore`: the retrieval steps that need no tool.
 * Runtime.systemCall hands them their resolved arguments and the flowing value.
 */

import { HaloError } from "../errors.js";
import { fuse, pack, rescore } from "./fusion.js";

export const RETRIEVAL_SYSTEM_METHODS = ["Fuse", "Pack", "Rescore"] as const;

const optNumber = (v: unknown, what: string): number | undefined => {
  if (v === undefined || v === null) return undefined;
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new HaloError(`${what} must be a number`, { code: "TOOL_ARGUMENT" });
  return n;
};

/** The call's own list: its first positional argument, else the value flowing through the pipeline. */
const subject = (positional: unknown[], current: unknown) => (positional.length ? positional[0] : current);

export function retrievalSystem(method: (typeof RETRIEVAL_SYSTEM_METHODS)[number], positional: unknown[], named: Record<string, unknown>, current: unknown): unknown {
  switch (method) {
    case "Fuse":
      return fuse(subject(positional, current), {
        method: named.method as "rrf" | "max" | undefined,
        k: optNumber(named.k, "System.Fuse k"),
        limit: optNumber(named.limit, "System.Fuse limit"),
      });
    case "Pack":
      return pack(subject(positional, current), {
        budget: optNumber(named.budget, "System.Pack budget") as number,
        order: named.order as "score" | "source" | undefined,
        unit: named.unit as "tokens" | "chars" | undefined,
      });
    case "Rescore":
      return rescore(subject(positional.slice(0, 1), current), named.scores ?? positional[1], {
        name: named.name === undefined ? undefined : String(named.name),
        keep: optNumber(named.keep, "System.Rescore keep"),
      });
  }
}
