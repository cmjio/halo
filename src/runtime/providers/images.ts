/**
 * Image generation through an OpenAI-compatible endpoint.
 *
 *   tool Art : Images(openai)                                  OPENAI_API_KEY; model: "gpt-image-1"
 *   tool Art : Images(openai, model: "gpt-image-1-mini", quality: "low")
 *   tool Art : Images(openai, baseUrl: "https://api.together.xyz/v1", apiKey: Env.TOGETHER_API_KEY, model: "black-forest-labs/FLUX.1-schnell", price: 0.003)
 *
 *   "a red fox, watercolour" |> Art.generate(size: "1024x1024", n: 2, name: "fox")
 *     ->  { images: [Image, Image], model, size, quality?, cost, revised_prompts? }
 *
 * Each image is stored as a file of the run (see media.ts), so it flows on like any other
 * `Image`: a vision model is shown it, `|! yield` shows it to a person, a later stage takes it.
 * What it costs is added to the run's cost, and an agent that chose the call must be able to
 * afford it under its MaxSpend before anything is sent.
 */

import { HaloError, HttpError } from "../errors.js";
import { fetchMedia, MediaBytes, safeName, sniff } from "../media.js";
import { imagePrice } from "../prices.js";
import type { ProviderInfo, ToolProvider } from "../tools.js";
import { deflateSync } from "node:zlib";

/** The most images one call asks for (what OpenAI's endpoint takes). */
export const MAX_IMAGES = 10;

const DEFAULT_MODEL = "gpt-image-1";
const DEFAULT_SIZE = "1024x1024";
const SIZE = /^(auto|\d{2,5}x\d{2,5})$/;
const MAX_PROMPT_CHARS = 32_000;

/**
 * The quality asked for when none is given. `auto` lets the service choose, so what it costs
 * can't be known beforehand; Halo asks for a fixed one so the cost it records is the cost it was billed.
 */
export const defaultQuality = (model: string): string | undefined => (model.startsWith("gpt-image") ? "medium" : model === "dall-e-3" ? "standard" : undefined);

export interface ImageRequest {
  prompt: string;
  model: string;
  size: string;
  n: number;
  quality?: string;
  /** The base of each file's name: `fox.png`, or `fox-1.png`, `fox-2.png` for several. */
  name: string;
}

/** What a tool's declaration sets for every call. */
export interface ImageDefaults {
  model?: string;
  size?: string;
  quality?: string;
}

const argError = (label: string, message: string) => new HaloError(`${label}: ${message}`, { code: "TOOL_ARGUMENT" });

/** A call's arguments as a request, with every one checked. Shared by the real call and the mock, so `halo test` catches a bad call too. */
export function imageRequest(label: string, positional: unknown[], named: Record<string, unknown>, defaults: ImageDefaults = {}): ImageRequest {
  const prompt = named.prompt ?? positional[0];
  if (typeof prompt !== "string" || !prompt.trim()) throw argError(label, "needs a prompt: the text of the picture to make (a string)");
  if (prompt.length > MAX_PROMPT_CHARS) throw argError(label, `the prompt is ${prompt.length} characters; the most is ${MAX_PROMPT_CHARS}`);
  const text = (key: string, fallback?: string) => {
    const v = named[key];
    if (v === undefined || v === null || v === "") return fallback;
    if (typeof v !== "string") throw argError(label, `${key} must be text, got ${JSON.stringify(v)}`);
    return v.trim();
  };
  const model = text("model", defaults.model ?? DEFAULT_MODEL)!;
  const size = text("size", defaults.size ?? DEFAULT_SIZE)!;
  if (!SIZE.test(size)) throw argError(label, `size must look like "1024x1024" (or "auto"), got "${size.slice(0, 40)}"`);
  const rawN = named.n ?? 1;
  const n = typeof rawN === "number" ? rawN : typeof rawN === "string" && rawN.trim() ? Number(rawN) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_IMAGES) throw argError(label, `n must be a whole number from 1 to ${MAX_IMAGES}, got ${JSON.stringify(rawN)}`);
  const quality = text("quality", defaults.quality ?? defaultQuality(model));
  const name = safeName(text("name", "image")!)?.replace(/\.(png|jpe?g|webp)$/i, "") || "image";
  return { prompt, model, size, n, ...(quality ? { quality } : {}), name };
}

/** The file extension for what the bytes are. */
const extension = (type: string) => (type === "image/jpeg" ? "jpg" : type.split("/")[1] ?? "png");

export interface GenerateOptions {
  fetch: typeof fetch;
  /** Sent as a Bearer token; none for a local server that takes no key. */
  apiKey?: string;
  baseUrl?: string;
  signal?: AbortSignal;
}

export interface Generated {
  images: MediaBytes[];
  revisedPrompts: string[];
}

/** Ask the endpoint for the images, and read what it sends back as files. */
export async function generateImages(req: ImageRequest, o: GenerateOptions): Promise<Generated> {
  const body: Record<string, unknown> = { model: req.model, prompt: req.prompt, n: req.n, size: req.size, ...(req.quality ? { quality: req.quality } : {}) };
  // The gpt-image models always answer with base64 and refuse the parameter; the others (and compatible servers) are asked for it, so no link has to be followed.
  if (!req.model.startsWith("gpt-image")) body.response_format = "b64_json";
  const url = `${(o.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "")}/images/generations`;
  const res = await o.fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(o.apiKey ? { Authorization: `Bearer ${o.apiKey}` } : {}) }, body: JSON.stringify(body), signal: o.signal });
  const raw = await res.text();
  if (!res.ok) throw new HttpError(`Generating with ${req.model} failed (${res.status}): ${raw.slice(0, 500)}`, res.status, raw);
  let parsed: { data?: Array<{ b64_json?: unknown; url?: unknown; revised_prompt?: unknown }> };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HaloError(`${req.model} answered with something that is not JSON: ${raw.slice(0, 200)}`, { code: "TOOL_RESPONSE" });
  }
  const items = Array.isArray(parsed.data) ? parsed.data : [];
  if (!items.length) throw new HaloError(`${req.model} returned no images`, { code: "TOOL_RESPONSE" });
  const images: MediaBytes[] = [];
  const revisedPrompts: string[] = [];
  for (const [i, item] of items.entries()) {
    let bytes: Uint8Array;
    if (typeof item?.b64_json === "string" && item.b64_json) bytes = new Uint8Array(Buffer.from(item.b64_json, "base64"));
    else if (typeof item?.url === "string") bytes = (await fetchMedia(item.url, { fetch: o.fetch, signal: o.signal })).bytes;
    else throw new HaloError(`${req.model} returned image ${i + 1} with neither b64_json nor url`, { code: "TOOL_RESPONSE" });
    const found = sniff(bytes);
    if (found?.kind !== "image") throw new HaloError(`${req.model} returned image ${i + 1} as something that is not a PNG, JPEG, GIF or WebP image`, { code: "TOOL_RESPONSE" });
    images.push(new MediaBytes(bytes, { name: `${req.name}${items.length > 1 ? `-${i + 1}` : ""}.${extension(found.type)}` }));
    if (typeof item.revised_prompt === "string" && item.revised_prompt.trim()) revisedPrompts.push(item.revised_prompt.trim());
  }
  return { images, revisedPrompts };
}

export const IMAGES_INFO: ProviderInfo = {
  description: "Image generation (OpenAI, or an OpenAI-compatible endpoint). Images(openai); model:, quality:, size:, price: (USD an image), baseUrl:, apiKey:. Each image is a file of the run, and what it costs is added to the run's cost.",
  methods: [
    {
      name: "generate",
      description: "Make one or more pictures from a text description. Returns { images: [Image, ...], model, size, cost }. Costs money for every image.",
      params: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "What the picture shows." },
          size: { type: "string", description: `Width x height, like "1024x1024" (default), "1536x1024" or "1024x1536". The sizes a model takes are its own.` },
          n: { type: "integer", minimum: 1, maximum: MAX_IMAGES, description: "How many pictures (default 1)." },
          model: { type: "string", description: `The image model (default the tool's, else "${DEFAULT_MODEL}").` },
          quality: { type: "string", description: `"low", "medium" or "high" for gpt-image models; "standard" or "hd" for dall-e-3.` },
          name: { type: "string", description: "A name for the files, which shows in their labels: fox.png, or fox-1.png, fox-2.png." },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      effect: "external",
      spends: true,
      produces: "image",
    },
  ],
};

const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** The price of one image the tool or the table gives, or undefined: nothing here can say what the call costs. */
function unitPrice(declared: unknown, req: ImageRequest, label: string): number {
  if (declared !== undefined && declared !== null && declared !== "") {
    const n = typeof declared === "number" ? declared : Number(declared);
    if (!Number.isFinite(n) || n < 0) throw new HaloError(`Tool "${label}": price: must be a number of USD an image (0 or more), got ${JSON.stringify(declared)}`, { code: "TOOL_CONFIG" });
    return n;
  }
  const known = imagePrice(req.model, req.size, req.quality);
  if (known === undefined) {
    throw new HaloError(
      `Halo has no price for ${req.model} at ${req.size}${req.quality ? `, ${req.quality}` : ""}, so it can't keep a budget or count what this costs. Add the price in USD an image to the tool: Images(openai, price: 0.04) (price: 0 for a free server)`,
      { code: "NO_PRICE" },
    );
  }
  return known;
}

export const imagesProvider: ToolProvider = async (call, services) => {
  if (call.method !== "generate") throw new HaloError(`${call.tool.name} has no method "${call.method}" (use generate)`, { code: "TOOL_METHOD" });
  const service = call.config(0) ?? call.config("service");
  if (service !== "openai") throw new HaloError(`Tool "${call.tool.name}": Images(${String(service ?? "")}) names no service; use Images(openai) (any OpenAI-compatible endpoint, with baseUrl:)`, { code: "TOOL_CONFIG" });
  const label = `${call.tool.name}.${call.method}`;
  const req = imageRequest(label, call.positional, call.named, { model: text(call.config("model")), size: text(call.config("size")), quality: text(call.config("quality")) });
  const unit = unitPrice(call.config("price"), req, call.tool.name);

  const baseUrl = text(call.config("baseUrl"));
  const declared = text(call.config("apiKey"));
  const env = services.env ?? Bun.env;
  // OpenAI's key goes only to OpenAI: another endpoint gets the key written for it, or none.
  const apiKey = declared ?? (baseUrl ? undefined : env.OPENAI_API_KEY || undefined);
  if (!apiKey && !baseUrl) throw new HaloError(`Tool "${call.tool.name}" needs OPENAI_API_KEY (or apiKey: in its declaration)`, { code: "NO_API_KEY" });
  if (apiKey) services.secret?.(declared ? `${call.tool.name}_API_KEY` : "OPENAI_API_KEY", apiKey);

  // The most it can cost is what is asked for: held against the run's budget while the request is out.
  const release = services.hold?.(unit * req.n);
  try {
    const out = await generateImages(req, { fetch: services.fetch, apiKey, baseUrl, signal: call.signal });
    const cost = unit * out.images.length;
    services.spend?.(cost);
    return {
      images: out.images,
      model: req.model,
      size: req.size,
      ...(req.quality ? { quality: req.quality } : {}),
      cost,
      ...(out.revisedPrompts.length ? { revised_prompts: out.revisedPrompts } : {}),
    };
  } finally {
    release?.();
  }
};

// ── Stand-ins for halo test ──

/** The result `generate` has, with a small picture of its own for each image, and nothing sent or spent. */
export function mockGenerate(label: string, positional: unknown[], named: Record<string, unknown>, defaults: ImageDefaults = {}) {
  const req = imageRequest(label, positional, named, defaults);
  const images = Array.from({ length: req.n }, (_, i) => new MediaBytes(placeholderImage(`${req.model}\n${req.size}\n${req.prompt}\n${i}`), { name: `${req.name}${req.n > 1 ? `-${i + 1}` : ""}.png` }));
  return { images, model: req.model, size: req.size, ...(req.quality ? { quality: req.quality } : {}), cost: 0 };
}

const CRC = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/**
 * A small valid PNG that looks different for each seed (a mirrored 5 by 5 pattern in two colours),
 * so the stand-ins for generated pictures are distinct files that Studio can show and a gate can read.
 */
export function placeholderImage(seed: string): Uint8Array {
  const h = new Bun.CryptoHasher("sha256").update(seed).digest();
  const cell = 12;
  const side = cell * 5 + cell; // a margin of half a cell all round
  const ink = [60 + (h[0]! % 160), 60 + (h[1]! % 160), 60 + (h[2]! % 160)];
  const paper = [235, 235, 235];
  const on = (cx: number, cy: number) => {
    const x = cx < 3 ? cx : 4 - cx;
    return (h[6 + cy * 3 + x]! & 1) === 1;
  };
  const raw = new Uint8Array((side * 3 + 1) * side);
  for (let y = 0; y < side; y++) {
    const row = y * (side * 3 + 1);
    for (let x = 0; x < side; x++) {
      const cx = Math.floor((x - cell / 2) / cell);
      const cy = Math.floor((y - cell / 2) / cell);
      const lit = cx >= 0 && cx < 5 && cy >= 0 && cy < 5 && on(cx, cy);
      raw.set(lit ? ink : paper, row + 1 + x * 3);
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, side);
  view.setUint32(4, side);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB, no interlace
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", new Uint8Array(deflateSync(raw))), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) (out.set(p, at), (at += p.length));
  return out;
}
