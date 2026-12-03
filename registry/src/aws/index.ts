/**
 * AWS for agents: S3, Lambda, CloudWatch Logs, DynamoDB, SQS, resource tags and STS.
 *
 * A module provider, because AWS wants every request signed (Signature Version 4), which a
 * declarative http package can't do. It runs inside Halo, so installing it needs --trust.
 *
 * Design:
 *   - Every method is named, with an honest `effect`, so `AllowEffects(read)` gives an agent a
 *     read-only view and `ApproveEffects(external)` puts a person in front of anything that changes
 *     the account. There is no "call any API" method.
 *   - The region comes from the declaration (or AWS_REGION), never from the model, and hosts are
 *     built from it, so a model can't aim a signed request at another host.
 *   - Lambda environment variables are returned as names only: their values are where secrets live.
 */

import { createHash, createHmac } from "node:crypto";

type Call = {
  tool: { name: string };
  method: string;
  named: Record<string, unknown>;
  positional: unknown[];
  implicitInput?: boolean;
  config(name: string | number): unknown;
  signal: AbortSignal;
  idempotencyKey?: string;
};
type Services = { fetch: typeof fetch; env?: Record<string, string | undefined> };

// ---------------------------------------------------------------------------------------------
// Signature Version 4
// ---------------------------------------------------------------------------------------------

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

const sha256hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
/** RFC 3986 percent-encoding, the way SigV4 wants it (`encodeURIComponent` leaves !'()* alone). */
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SignInput {
  method: string;
  url: URL;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  service: string;
  region: string;
  credentials: Credentials;
  date?: Date;
}

/** The headers to send: those given, plus X-Amz-Date, the session token if any, and Authorization. */
export function sign(r: SignInput): Record<string, string> {
  const amzDate = (r.date ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);

  const signed: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.headers ?? {})) signed[k.toLowerCase()] = String(v).trim().replace(/\s+/g, " ");
  signed.host = r.url.host;
  signed["x-amz-date"] = amzDate;
  if (r.credentials.sessionToken) signed["x-amz-security-token"] = r.credentials.sessionToken;
  const names = Object.keys(signed).sort();
  const canonicalHeaders = names.map((n) => `${n}:${signed[n]}\n`).join("");
  const signedHeaders = names.join(";");

  // S3 takes the path as it is; every other service encodes it a second time.
  const path = r.url.pathname
    .split("/")
    .map((segment) => {
      const once = enc(decodeURIComponent(segment));
      return r.service === "s3" ? once : enc(once);
    })
    .join("/");
  const query = r.url.search
    .slice(1)
    .split("&")
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf("=");
      const [k, v] = i < 0 ? [pair, ""] : [pair.slice(0, i), pair.slice(i + 1)];
      return [enc(decodeURIComponent(k)), enc(decodeURIComponent(v))] as const;
    })
    .sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const payloadHash = signed["x-amz-content-sha256"] ?? sha256hex(r.body ?? "");
  const canonical = [r.method.toUpperCase(), path, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${day}/${r.region}/${r.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${r.credentials.secretAccessKey}`, day), r.region), r.service), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");

  return {
    ...(r.headers ?? {}),
    "X-Amz-Date": amzDate,
    ...(r.credentials.sessionToken ? { "X-Amz-Security-Token": r.credentials.sessionToken } : {}),
    Authorization: `AWS4-HMAC-SHA256 Credential=${r.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

// ---------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------

interface Ctx {
  call: Call;
  fetch: typeof fetch;
  region: string;
  credentials: Credentials;
}

type Query = Record<string, string | number | undefined>;

const fail = (call: Call, message: string): never => {
  throw new Error(`${call.tool.name}.${call.method}: ${message}`);
};

function connect(call: Call, services: Services): Ctx {
  const env = services.env ?? process.env;
  const pick = (setting: string, variable: string) => {
    const given = call.config(setting);
    return typeof given === "string" && given ? given : env[variable] || undefined;
  };
  const accessKeyId = pick("accessKeyId", "AWS_ACCESS_KEY_ID");
  const secretAccessKey = pick("secretAccessKey", "AWS_SECRET_ACCESS_KEY");
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(`Tool "${call.tool.name}" needs AWS credentials: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (and AWS_SESSION_TOKEN for temporary ones), or declare AWS(accessKeyId: Env.NAME, secretAccessKey: Env.NAME)`);
  }
  const region = pick("region", "AWS_REGION") ?? env.AWS_DEFAULT_REGION;
  if (!region) throw new Error(`Tool "${call.tool.name}" needs a region: declare AWS(region: "us-east-1"), or set AWS_REGION`);
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/.test(region)) throw new Error(`Tool "${call.tool.name}": "${region}" is not an AWS region name like us-east-1`);
  return { call, fetch: services.fetch ?? fetch, region, credentials: { accessKeyId, secretAccessKey, sessionToken: pick("sessionToken", "AWS_SESSION_TOKEN") } };
}

function urlOf(host: string, path: string, query: Query = {}): URL {
  const qs = Object.entries(query)
    .filter((e): e is [string, string | number] => e[1] !== undefined && e[1] !== "")
    .map(([k, v]) => `${enc(k)}=${enc(String(v))}`)
    .sort()
    .join("&");
  return new URL(`https://${host}${path}${qs ? `?${qs}` : ""}`);
}

interface Sent {
  status: number;
  headers: Headers;
  text: string;
}

async function send(c: Ctx, r: { service: string; host: string; method: "GET" | "POST" | "PUT" | "DELETE"; path: string; query?: Query; headers?: Record<string, string>; body?: string; accept?: number[] }): Promise<Sent> {
  const url = urlOf(r.host, r.path, r.query);
  const body = r.body ?? "";
  const headers: Record<string, string> = { ...(r.headers ?? {}) };
  if (r.service === "s3") headers["x-amz-content-sha256"] = sha256hex(body);
  const res = await c.fetch(url, {
    method: r.method,
    headers: sign({ method: r.method, url, headers, body, service: r.service, region: c.region, credentials: c.credentials }),
    body: r.body,
    signal: c.call.signal,
  });
  const text = await res.text();
  if (!res.ok && !r.accept?.includes(res.status)) {
    const code = text.match(/<Code>([^<]+)<\/Code>/)?.[1] ?? text.match(/"__type"\s*:\s*"([^"]+)"/)?.[1] ?? "";
    fail(c.call, `AWS ${r.service} returned ${res.status}${code ? ` (${code})` : ""}: ${text.slice(0, 500)}`);
  }
  return { status: res.status, headers: res.headers, text };
}

const parse = (text: string): any => {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/** A JSON-protocol call (CloudWatch Logs, DynamoDB, SQS, the tagging API): POST / with X-Amz-Target. */
async function rpc(c: Ctx, o: { service: string; prefix?: string; target: string; version: "1.0" | "1.1"; payload: Record<string, unknown> }): Promise<any> {
  const res = await send(c, {
    service: o.service,
    host: `${o.prefix ?? o.service}.${c.region}.amazonaws.com`,
    method: "POST",
    path: "/",
    headers: { "Content-Type": `application/x-amz-json-${o.version}`, "X-Amz-Target": o.target },
    body: JSON.stringify(o.payload),
  });
  return parse(res.text);
}

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

function text(call: Call, name: string, required: true): string;
function text(call: Call, name: string, required?: false): string | undefined;
function text(call: Call, name: string, required = false): string | undefined {
  const v = call.named[name];
  if (v === undefined || v === null || v === "") {
    if (required) fail(call, `needs ${name}`);
    return undefined;
  }
  if (typeof v !== "string") fail(call, `${name} must be text`);
  return v as string;
}

function whole(call: Call, name: string, min: number, max: number, fallback?: number): number | undefined {
  const v = call.named[name];
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) fail(call, `${name} must be a whole number from ${min} to ${max}`);
  return n;
}

const bucketOf = (call: Call) => {
  const b = text(call, "bucket", true);
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(b)) fail(call, `"${b}" is not a bucket name`);
  return b;
};

const keyOf = (call: Call) => {
  const k = text(call, "key", true);
  // The URL parser would fold "." and ".." segments away and so reach a different object.
  if (Buffer.byteLength(k) > 1024 || k.split("/").some((s) => s === "." || s === "..")) fail(call, `"${k}" is not an object key this tool will send (no "." or ".." segments, at most 1024 bytes)`);
  return k;
};

const functionOf = (call: Call) => {
  const f = text(call, "function", true);
  if (!/^(?:arn:aws[\w-]*:lambda:[a-z0-9-]+:\d{12}:function:)?[A-Za-z0-9_-]{1,64}(?::[A-Za-z0-9_$-]{1,128})?$/.test(f)) fail(call, `"${f}" is not a Lambda function name or ARN`);
  return f;
};

// ---------------------------------------------------------------------------------------------
// XML (S3 and STS answer in XML; these are the few shapes read here)
// ---------------------------------------------------------------------------------------------

const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const blocks = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => m[1]!);
const field = (xml: string, tag: string) => {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? unxml(m[1]!) : undefined;
};

// ---------------------------------------------------------------------------------------------
// S3
// ---------------------------------------------------------------------------------------------

/** Virtual-hosted style when the bucket name allows it, path style when it has dots (TLS wildcards stop at a dot). */
function s3Target(c: Ctx, bucket: string | undefined, key?: string): { host: string; path: string } {
  const root = `s3.${c.region}.amazonaws.com`;
  const object = key === undefined ? "" : key.split("/").map(enc).join("/");
  if (!bucket) return { host: root, path: "/" };
  if (bucket.includes(".")) return { host: root, path: `/${bucket}/${object}` };
  return { host: `${bucket}.${root}`, path: `/${object}` };
}

// ---------------------------------------------------------------------------------------------
// Lambda
// ---------------------------------------------------------------------------------------------

/** A function's configuration with its environment variables' values removed. */
function scrub(fn: any): any {
  if (fn?.Environment?.Variables && typeof fn.Environment.Variables === "object") {
    return { ...fn, Environment: { ...fn.Environment, Variables: Object.fromEntries(Object.keys(fn.Environment.Variables).map((k) => [k, "<redacted>"])) } };
  }
  return fn;
}

const CAP = 100_000;

// ---------------------------------------------------------------------------------------------
// The provider
// ---------------------------------------------------------------------------------------------

export async function provider(call: Call, services: Services) {
  const c = connect(call, services);
  switch (call.method) {
    case "whoami": {
      const res = await send(c, {
        service: "sts",
        host: `sts.${c.region}.amazonaws.com`,
        method: "POST",
        path: "/",
        headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
        body: "Action=GetCallerIdentity&Version=2011-06-15",
      });
      return { account: field(res.text, "Account"), arn: field(res.text, "Arn"), user_id: field(res.text, "UserId"), region: c.region };
    }

    case "s3_list_buckets": {
      const { host, path } = s3Target(c, undefined);
      const res = await send(c, { service: "s3", host, method: "GET", path });
      return { buckets: blocks(res.text, "Bucket").map((b) => ({ name: field(b, "Name"), created: field(b, "CreationDate") })) };
    }

    case "s3_list_objects": {
      const bucket = bucketOf(call);
      const { host, path } = s3Target(c, bucket);
      const res = await send(c, {
        service: "s3",
        host,
        method: "GET",
        path,
        query: {
          "list-type": 2,
          prefix: text(call, "prefix"),
          delimiter: text(call, "delimiter"),
          "max-keys": whole(call, "max_keys", 1, 1000, 100),
          "continuation-token": text(call, "continuation_token"),
        },
      });
      const folders = blocks(res.text, "CommonPrefixes").map((p) => field(p, "Prefix"));
      const rest = res.text.replace(/<CommonPrefixes>[\s\S]*?<\/CommonPrefixes>/g, "");
      return {
        bucket,
        prefix: field(rest.replace(/<Contents>[\s\S]*?<\/Contents>/g, ""), "Prefix") ?? "",
        objects: blocks(rest, "Contents").map((o) => ({ key: field(o, "Key"), size: Number(field(o, "Size")), last_modified: field(o, "LastModified"), storage_class: field(o, "StorageClass") })),
        folders,
        truncated: field(rest, "IsTruncated") === "true",
        next_token: field(rest, "NextContinuationToken"),
      };
    }

    case "s3_get_object": {
      const bucket = bucketOf(call);
      const key = keyOf(call);
      const max = whole(call, "max_bytes", 1, 1_000_000, CAP)!;
      const { host, path } = s3Target(c, bucket, key);
      const res = await send(c, { service: "s3", host, method: "GET", path, headers: { Range: `bytes=0-${max - 1}` }, accept: [416] });
      if (res.status === 416) return { bucket, key, size: 0, truncated: false, text: "" };
      const total = Number(res.headers.get("content-range")?.split("/")[1] ?? res.headers.get("content-length") ?? res.text.length);
      return { bucket, key, content_type: res.headers.get("content-type"), size: total, truncated: total > Buffer.byteLength(res.text), text: res.text };
    }

    case "s3_put_object": {
      const bucket = bucketOf(call);
      const key = keyOf(call);
      const body = call.named.body;
      if (typeof body !== "string") return fail(call, "needs body (the text to store)");
      const { host, path } = s3Target(c, bucket, key);
      const res = await send(c, { service: "s3", host, method: "PUT", path, headers: { "Content-Type": text(call, "content_type") ?? "text/plain; charset=utf-8" }, body });
      return { bucket, key, bytes: Buffer.byteLength(body), etag: res.headers.get("etag") };
    }

    case "s3_delete_object": {
      const bucket = bucketOf(call);
      const key = keyOf(call);
      const { host, path } = s3Target(c, bucket, key);
      await send(c, { service: "s3", host, method: "DELETE", path });
      return { bucket, key, deleted: true };
    }

    case "lambda_list_functions": {
      const res = await send(c, {
        service: "lambda",
        host: `lambda.${c.region}.amazonaws.com`,
        method: "GET",
        path: "/2015-03-31/functions/",
        query: { MaxItems: whole(call, "max_items", 1, 50, 50), Marker: text(call, "marker") },
      });
      const body = parse(res.text);
      return { functions: (body.Functions ?? []).map(scrub), next_marker: body.NextMarker ?? null };
    }

    case "lambda_get_function": {
      const res = await send(c, { service: "lambda", host: `lambda.${c.region}.amazonaws.com`, method: "GET", path: `/2015-03-31/functions/${enc(functionOf(call))}/configuration` });
      return scrub(parse(res.text));
    }

    case "lambda_invoke": {
      const kind = text(call, "invocation") ?? "RequestResponse";
      if (!["RequestResponse", "Event", "DryRun"].includes(kind)) fail(call, `invocation is RequestResponse, Event or DryRun`);
      const res = await send(c, {
        service: "lambda",
        host: `lambda.${c.region}.amazonaws.com`,
        method: "POST",
        path: `/2015-03-31/functions/${enc(functionOf(call))}/invocations`,
        headers: { "Content-Type": "application/json", "X-Amz-Invocation-Type": kind },
        body: JSON.stringify(call.named.payload ?? {}),
      });
      const out = res.text.length > CAP ? res.text.slice(0, CAP) : res.text;
      return { status: res.status, function_error: res.headers.get("x-amz-function-error"), truncated: out.length < res.text.length, payload: parse(out) };
    }

    case "logs_describe_groups": {
      const r = await rpc(c, {
        service: "logs",
        target: "Logs_20140328.DescribeLogGroups",
        version: "1.1",
        payload: { logGroupNamePrefix: text(call, "prefix"), limit: whole(call, "limit", 1, 50, 50), nextToken: text(call, "next_token") },
      });
      return { groups: (r.logGroups ?? []).map((g: any) => ({ name: g.logGroupName, stored_bytes: g.storedBytes, retention_days: g.retentionInDays ?? null, created: g.creationTime })), next_token: r.nextToken ?? null };
    }

    case "logs_filter_events": {
      const now = Date.now();
      const since = whole(call, "since_minutes", 1, 60 * 24 * 14);
      const start = whole(call, "start_time", 0, Number.MAX_SAFE_INTEGER) ?? now - (since ?? 60) * 60_000;
      const r = await rpc(c, {
        service: "logs",
        target: "Logs_20140328.FilterLogEvents",
        version: "1.1",
        payload: {
          logGroupName: text(call, "log_group", true),
          filterPattern: text(call, "filter_pattern"),
          startTime: start,
          endTime: whole(call, "end_time", 0, Number.MAX_SAFE_INTEGER),
          limit: whole(call, "limit", 1, 200, 50),
          nextToken: text(call, "next_token"),
        },
      });
      return {
        events: (r.events ?? []).map((e: any) => ({ time: new Date(e.timestamp).toISOString(), stream: e.logStreamName, message: String(e.message ?? "").slice(0, 2000) })),
        next_token: r.nextToken ?? null,
      };
    }

    case "dynamodb_list_tables":
      return rpc(c, { service: "dynamodb", target: "DynamoDB_20120810.ListTables", version: "1.0", payload: { Limit: whole(call, "limit", 1, 100, 100), ExclusiveStartTableName: text(call, "start_after") } });

    case "dynamodb_describe_table":
      return rpc(c, { service: "dynamodb", target: "DynamoDB_20120810.DescribeTable", version: "1.0", payload: { TableName: text(call, "table", true) } });

    case "sqs_list_queues": {
      const r = await rpc(c, { service: "sqs", target: "AmazonSQS.ListQueues", version: "1.0", payload: { QueueNamePrefix: text(call, "prefix"), MaxResults: whole(call, "max_results", 1, 1000, 100), NextToken: text(call, "next_token") } });
      return { queues: r.QueueUrls ?? [], next_token: r.NextToken ?? null };
    }

    case "sqs_send_message": {
      const queue = text(call, "queue_url", true);
      // Only this region's queues: the URL is signed for it, and a model must not choose the host.
      if (!new RegExp(`^https://sqs\\.${c.region}\\.amazonaws\\.com/\\d{12}/[A-Za-z0-9_-]{1,80}(?:\\.fifo)?$`).test(queue)) fail(call, `queue_url must look like https://sqs.${c.region}.amazonaws.com/<account>/<name>`);
      const group = text(call, "message_group_id");
      const r = await rpc(c, {
        service: "sqs",
        target: "AmazonSQS.SendMessage",
        version: "1.0",
        payload: {
          QueueUrl: queue,
          MessageBody: text(call, "body", true),
          DelaySeconds: whole(call, "delay_seconds", 0, 900),
          MessageGroupId: group,
          // A FIFO queue drops a repeat of the same id, which makes a retried call harmless.
          MessageDeduplicationId: text(call, "message_deduplication_id") ?? (group ? call.idempotencyKey : undefined),
        },
      });
      return { message_id: r.MessageId, sequence_number: r.SequenceNumber ?? null };
    }

    case "find_resources": {
      const tags = call.named.tags;
      if (tags !== undefined && (typeof tags !== "object" || tags === null || Array.isArray(tags))) fail(call, "tags is an object like {\"env\": \"prod\"}");
      const types = call.named.resource_types;
      if (types !== undefined && (!Array.isArray(types) || types.some((t) => typeof t !== "string"))) fail(call, `resource_types is a list like ["ec2:instance", "s3"]`);
      const r = await rpc(c, {
        service: "tagging",
        target: "ResourceGroupsTaggingAPI_20170331.GetResources",
        version: "1.1",
        payload: {
          TagFilters: tags ? Object.entries(tags as Record<string, unknown>).map(([Key, v]) => ({ Key, Values: [v].flat().map(String) })) : undefined,
          ResourceTypeFilters: types,
          ResourcesPerPage: whole(call, "limit", 1, 100, 100),
          PaginationToken: text(call, "pagination_token"),
        },
      });
      return {
        resources: (r.ResourceTagMappingList ?? []).map((x: any) => ({ arn: x.ResourceARN, tags: Object.fromEntries((x.Tags ?? []).map((t: any) => [t.Key, t.Value])) })),
        pagination_token: r.PaginationToken || null,
      };
    }

    default:
      throw new Error(`AWS tool "${call.tool.name}" has no method "${call.method}" (use ${info.methods.map((m) => m.name).join(", ")})`);
  }
}

// ---------------------------------------------------------------------------------------------
// What agents see
// ---------------------------------------------------------------------------------------------

const str = (description: string, extra: object = {}) => ({ type: "string", description, ...extra });
const int = (description: string) => ({ type: "integer", description });
const params = (properties: Record<string, object>, required: string[] = []) => ({ type: "object", properties, required });

export const info = {
  methods: [
    { name: "whoami", description: "Who the credentials belong to: account id, ARN and region. Use it to check you are in the account you expect.", effect: "read", params: params({}) },
    { name: "s3_list_buckets", description: "List the account's S3 buckets.", effect: "read", params: params({}) },
    {
      name: "s3_list_objects",
      description: "List objects in a bucket under a prefix. With delimiter \"/\" it lists one folder level (the folders come back separately). Pass next_token to get the next page.",
      effect: "read",
      params: params({ bucket: str("Bucket name"), prefix: str("Only keys starting with this"), delimiter: str("Usually /"), max_keys: int("1 to 1000 (default 100)"), continuation_token: str("next_token from the last page") }, ["bucket"]),
    },
    {
      name: "s3_get_object",
      description: "Read the start of an object as text (100,000 bytes unless max_bytes says otherwise, up to 1,000,000). Says whether the object was cut off. For text files; binary comes back garbled.",
      effect: "read",
      params: params({ bucket: str("Bucket name"), key: str("Object key"), max_bytes: int("1 to 1000000") }, ["bucket", "key"]),
    },
    {
      name: "s3_put_object",
      description: "Write text to an object, replacing any object already at that key.",
      effect: "external",
      params: params({ bucket: str("Bucket name"), key: str("Object key"), body: str("The text to store"), content_type: str("Default text/plain; charset=utf-8") }, ["bucket", "key", "body"]),
    },
    { name: "s3_delete_object", description: "Delete an object. In a bucket without versioning it is gone for good.", effect: "external", params: params({ bucket: str("Bucket name"), key: str("Object key") }, ["bucket", "key"]) },
    {
      name: "lambda_list_functions",
      description: "List the region's Lambda functions: runtime, memory, timeout, last modified. Environment variable values are redacted.",
      effect: "read",
      params: params({ max_items: int("1 to 50"), marker: str("next_marker from the last page") }),
    },
    { name: "lambda_get_function", description: "A Lambda function's configuration. Environment variable values are redacted.", effect: "read", params: params({ function: str("Name or ARN, optionally with :qualifier") }, ["function"]) },
    {
      name: "lambda_invoke",
      description: "Run a Lambda function with a JSON payload and return its result. It runs your code with whatever that code can do, so treat it as acting on the world. invocation \"DryRun\" only checks permissions; \"Event\" returns at once without a result.",
      effect: "external",
      params: params({ function: str("Name or ARN, optionally with :qualifier"), payload: { description: "The event, as JSON" }, invocation: str("RequestResponse (default), Event or DryRun", { enum: ["RequestResponse", "Event", "DryRun"] }) }, ["function"]),
    },
    { name: "logs_describe_groups", description: "List CloudWatch log groups, with their size and retention.", effect: "read", params: params({ prefix: str("Only groups whose name starts with this"), limit: int("1 to 50"), next_token: str("next_token from the last page") }) },
    {
      name: "logs_filter_events",
      description: "Search a log group's events. Give since_minutes (default 60), or start_time and end_time in epoch milliseconds. filter_pattern uses CloudWatch filter syntax (\"ERROR\", \"{ $.level = \\\"error\\\" }\"). Messages are cut at 2,000 characters.",
      effect: "read",
      params: params(
        { log_group: str("Log group name, e.g. /aws/lambda/my-fn"), filter_pattern: str("CloudWatch filter pattern"), since_minutes: int("How far back, up to 20160"), start_time: int("Epoch ms"), end_time: int("Epoch ms"), limit: int("1 to 200 (default 50)"), next_token: str("next_token from the last page") },
        ["log_group"],
      ),
    },
    { name: "dynamodb_list_tables", description: "List the region's DynamoDB tables.", effect: "read", params: params({ limit: int("1 to 100"), start_after: str("A table name, to continue a list") }) },
    { name: "dynamodb_describe_table", description: "A DynamoDB table's keys, indexes, size, item count, billing mode and status.", effect: "read", params: params({ table: str("Table name") }, ["table"]) },
    { name: "sqs_list_queues", description: "List the region's SQS queues (their URLs).", effect: "read", params: params({ prefix: str("Only queues whose name starts with this"), max_results: int("1 to 1000"), next_token: str("next_token from the last page") }) },
    {
      name: "sqs_send_message",
      description: "Send a message to an SQS queue in this region. Whatever reads the queue will act on it. For a FIFO queue give message_group_id; a repeat of the same call is then dropped.",
      effect: "external",
      params: params({ queue_url: str("The queue's URL"), body: str("The message"), delay_seconds: int("0 to 900"), message_group_id: str("FIFO queues only"), message_deduplication_id: str("FIFO queues only") }, ["queue_url", "body"]),
    },
    {
      name: "find_resources",
      description: "Find resources across all services by tag and type, with their ARNs and tags: the fastest way to see what belongs to an app or environment. Only tagged (or once-tagged) resources show up.",
      effect: "read",
      params: params({
        tags: { type: "object", description: "Tags to match, e.g. {\"env\": \"prod\", \"team\": [\"a\", \"b\"]} (a list matches any of its values)" },
        resource_types: { type: "array", items: { type: "string" }, description: "e.g. [\"ec2:instance\", \"s3\", \"lambda:function\"]" },
        limit: int("1 to 100"),
        pagination_token: str("pagination_token from the last page"),
      }),
    },
  ],
};
