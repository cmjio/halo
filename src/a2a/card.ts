/**
 * The agent card (section 4.4): who this instance is to an A2A client, and the pipelines it may call as
 * skills. The card anyone can fetch says as little as the operator allows (no skills unless
 * `publicSkills`, and never what a pipeline does or costs); the extended card, for a caller with a
 * token, lists the skills that caller may call and what each can do.
 */

import { parseTypeExpr } from "../parser/type-expr.js";
import { ACCEPTED_MEDIA, MEDIA_TYPES, type MediaKind } from "../runtime/media.js";
import type { ManifestPipeline, ManifestPlan } from "../remote/types.js";
import { A2A_PATH, A2A_VERSION, type AgentCard, type AgentSkill } from "./types.js";

export interface CardOptions {
  name: string;
  description?: string;
  /** Where this instance is reached, without a trailing slash. */
  url: string;
  version: string;
  streaming: boolean;
  provider?: { organization: string; url: string };
  documentationUrl?: string;
}

const TEXT_MODES = ["text/plain", "application/json"];

/** The media kinds a type names (`Image`, `Array<Document>`, `Image?`), in order. */
function mediaKinds(type: string | undefined): MediaKind[] {
  if (!type) return [];
  const found: MediaKind[] = [];
  const visit = (t: ReturnType<typeof parseTypeExpr>) => {
    for (const term of t.terms) {
      if (term.kind !== "named") continue;
      const kind = MEDIA_TYPES[term.name];
      if (kind && !found.includes(kind)) found.push(kind);
      term.args.forEach(visit);
    }
  };
  visit(parseTypeExpr(type.replace(/\[\]/g, "")));
  return found;
}

const modes = (types: Array<string | undefined>): string[] => [...new Set([...TEXT_MODES, ...types.flatMap((t) => mediaKinds(t).flatMap((k) => ACCEPTED_MEDIA[k]))])];

/** A parameter's value in an example: a placeholder of its type. */
function placeholder(type: string): unknown {
  const term = parseTypeExpr(type).terms[0];
  const name = term?.kind === "named" ? term.name.toLowerCase() : "string";
  if (name === "number" || name === "float" || name === "integer" || name === "int") return 0;
  if (name === "boolean" || name === "bool") return false;
  if (name === "array" || name === "list") return [];
  if (term?.kind === "named" && !["string", "text"].includes(name)) return {};
  return "...";
}

/** Dollars: cents, or (for small amounts) up to four decimals. */
const dollars = (n: number) => `$${n >= 1 ? n.toFixed(2) : n.toFixed(4).replace(/0{1,2}$/, "")}`;

/** One sentence on what a pipeline can do: for an authenticated caller deciding whether to call it. */
export function capabilitySentence(plan: ManifestPlan): string {
  const parts: string[] = [];
  const kinds = new Set(plan.effects.map((e) => e.effect));
  if (kinds.has("unknown")) parts.push("What it can do isn't known in advance");
  else if (!plan.effects.length) parts.push("It calls no tools");
  else {
    const verbs = [kinds.has("read") && "read", kinds.has("write") && "write", kinds.has("external") && "reach outside services", kinds.has("wallet") && "spend from a wallet"].filter(Boolean);
    const targets = [...new Set(plan.effects.map((e) => e.target))];
    parts.push(`It can ${verbs.join(", ")}${targets.length ? ` (${targets.slice(0, 6).join(", ")}${targets.length > 6 ? ", ..." : ""})` : ""}${plan.effects.some((e) => e.approval) ? ", and some of that asks a person first" : ""}`);
  }
  parts.push(plan.maxCost === null ? "its worst-case cost per run is unknown" : `its worst-case cost per run is about ${dollars(plan.maxCost)}`);
  if (plan.pauses) parts.push("it can pause for a person at this instance, whose answer the calling agent can't give");
  return `${parts.join("; ")}.`;
}

export function skillOf(p: ManifestPipeline, extended: boolean): AgentSkill {
  const files = p.params.map((x) => x.type);
  const given = p.params.filter((x) => !mediaKinds(x.type).length);
  const description = p.description ?? `Runs the ${p.name} pipeline.`;
  return {
    id: p.name,
    name: p.name,
    description: extended ? `${description} ${capabilitySentence(p.plan)}` : description,
    tags: ["halo", ...(extended && p.plan.pauses ? ["human-in-the-loop"] : [])],
    ...(given.length ? { examples: [JSON.stringify(Object.fromEntries(given.map((x) => [x.name, placeholder(x.type)])))] } : {}),
    inputModes: modes(files),
    outputModes: modes([p.returns]),
  };
}

/** The agent card. `pipelines` are the skills to list: none, for the card anyone may fetch (unless the operator opted in). */
export function buildCard(o: CardOptions, pipelines: ManifestPipeline[], extended: boolean): AgentCard {
  return {
    name: o.name,
    description: o.description ?? `Pipelines served by ${o.name}, each a skill: send a message to run it as a task.`,
    supportedInterfaces: [{ url: `${o.url}${A2A_PATH}`, protocolBinding: "JSONRPC", protocolVersion: A2A_VERSION }],
    ...(o.provider ? { provider: o.provider } : {}),
    version: o.version,
    ...(o.documentationUrl ? { documentationUrl: o.documentationUrl } : {}),
    capabilities: { streaming: o.streaming, pushNotifications: false, extendedAgentCard: true },
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: TEXT_MODES,
    defaultOutputModes: TEXT_MODES,
    skills: [...pipelines].sort((a, b) => a.name.localeCompare(b.name)).map((p) => skillOf(p, extended)),
  };
}
