/**
 * @halo/aws, @halo/azure and @halo/gcp: what each method sends, what an agent is told it may do,
 * and what the code refuses to send however a model asks. No network: every request goes to a
 * stand-in `fetch`.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "../src/parser/index";
import { HaloRuntime } from "../src/runtime/runtime";
import { checkProviders } from "../src/registry/manifest";
import { httpProvider } from "../src/registry/providers";
import { pack, publishProblems } from "../src/registry/format";
import * as awsModule from "../registry/src/aws/index";
import * as azureModule from "../registry/src/azure/index";

const quiet = { log() {}, warn() {} };
const repo = resolve(import.meta.dir, "..");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

interface Seen {
  method: string;
  url: string;
  headers: Headers;
  body: string;
}

function standIn(respond: (req: Seen) => Response | Promise<Response> = () => Response.json({})) {
  const seen: Seen[] = [];
  const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
    const req: Seen = { method: init.method ?? "GET", url: String(input), headers: new Headers(init.headers), body: init.body === undefined || init.body === null ? "" : String(init.body) };
    seen.push(req);
    return respond(req);
  }) as unknown as typeof fetch;
  return { seen, fetchFn };
}

/** Run `tool C : <decl>` with one call, as a one-stage pipeline. */
async function run(opts: { provider: string; module: { provider: unknown; info: object }; decl: string; call: string; env: Record<string, string>; input?: Record<string, unknown>; respond?: (req: Seen) => Response | Promise<Response> }) {
  const { seen, fetchFn } = standIn(opts.respond);
  const rt = new HaloRuntime({ env: opts.env, logger: quiet, fetch: fetchFn })
    .load(parse(`tool C : ${opts.decl}\npipeline P(q: String) -> Result:\n  q |> C.${opts.call}`))
    .registerToolProvider(opts.provider, opts.module.provider as never, { description: opts.provider, ...opts.module.info } as never);
  const result = await rt.run("P", { q: "x", ...(opts.input ?? {}) });
  return { out: result.output as any, seen, rt };
}

// ---------------------------------------------------------------------------------------------
// AWS
// ---------------------------------------------------------------------------------------------

const AWS_ENV = { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const aws = (call: string, respond?: (req: Seen) => Response, extra: { env?: Record<string, string>; decl?: string; input?: Record<string, unknown> } = {}) =>
  run({ provider: "AWS", module: awsModule, decl: extra.decl ?? `AWS(region: "us-east-1")`, call, env: extra.env ?? AWS_ENV, input: extra.input, respond });
const xml = (body: string, init: ResponseInit = {}) => new Response(body, { headers: { "content-type": "application/xml" }, ...init });

describe("AWS request signing", () => {
  // From AWS's Signature Version 4 test suite (aws4_testsuite): same credentials and scope.
  const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
  const date = new Date("2015-08-30T12:36:00Z");

  test("get-vanilla", () => {
    const headers = awsModule.sign({ method: "GET", url: new URL("https://example.amazonaws.com/"), service: "service", region: "us-east-1", credentials, date });
    expect(headers.Authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
    expect(headers["X-Amz-Date"]).toBe("20150830T123600Z");
  });

  test("post-x-www-form-urlencoded", () => {
    const headers = awsModule.sign({
      method: "POST",
      url: new URL("https://example.amazonaws.com/"),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "Param1=value1",
      service: "service",
      region: "us-east-1",
      credentials,
      date,
    });
    expect(headers.Authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a",
    );
  });

  test("a session token is sent and signed", () => {
    const headers = awsModule.sign({ method: "GET", url: new URL("https://example.amazonaws.com/"), service: "service", region: "us-east-1", credentials: { ...credentials, sessionToken: "tok" }, date });
    expect(headers["X-Amz-Security-Token"]).toBe("tok");
    expect(headers.Authorization).toContain("SignedHeaders=host;x-amz-date;x-amz-security-token");
  });
});

describe("AWS", () => {
  test("whoami signs a form POST to STS in the declared region", async () => {
    const { out, seen } = await aws(
      "whoami()",
      () => xml("<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::123456789012:user/ops</Arn><UserId>AIDAEXAMPLE</UserId><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>"),
    );
    expect(out).toEqual({ account: "123456789012", arn: "arn:aws:iam::123456789012:user/ops", user_id: "AIDAEXAMPLE", region: "us-east-1" });
    expect(seen[0]).toMatchObject({ method: "POST", url: "https://sts.us-east-1.amazonaws.com/", body: "Action=GetCallerIdentity&Version=2011-06-15" });
    expect(seen[0]!.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/sts\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
  });

  test("credentials come from the environment or the declaration, and a session token is sent", async () => {
    const temporary = await aws("whoami()", () => xml("<Account>1</Account>"), { env: { ...AWS_ENV, AWS_SESSION_TOKEN: "session-1" } });
    expect(temporary.seen[0]!.headers.get("x-amz-security-token")).toBe("session-1");
    const declared = await aws("whoami()", () => xml("<Account>1</Account>"), { env: { OTHER_ID: "AKIAOTHER", OTHER_KEY: "k" }, decl: `AWS(region: "eu-west-1", accessKeyId: Env.OTHER_ID, secretAccessKey: Env.OTHER_KEY)` });
    expect(declared.seen[0]!.url).toBe("https://sts.eu-west-1.amazonaws.com/");
    expect(declared.seen[0]!.headers.get("authorization")).toContain("Credential=AKIAOTHER/");
  });

  test("it says what's missing, and never sends a region a model could have chosen", async () => {
    await expect(aws("whoami()", undefined, { env: {} })).rejects.toThrow(/needs AWS credentials/);
    await expect(aws("whoami()", undefined, { decl: "AWS()" })).rejects.toThrow(/needs a region/);
    await expect(aws("whoami()", undefined, { decl: `AWS(region: "evil.example.com/x")` })).rejects.toThrow(/not an AWS region name/);
  });

  test("s3_list_objects reads the XML, escapes the query, and uses the bucket's own host", async () => {
    const { out, seen } = await aws(
      `s3_list_objects(bucket: "my-bucket", prefix: "logs/", delimiter: "/")`,
      () =>
        xml(
          "<ListBucketResult><Name>my-bucket</Name><Prefix>logs/</Prefix><KeyCount>1</KeyCount><IsTruncated>true</IsTruncated><NextContinuationToken>tok-2</NextContinuationToken>" +
            "<Contents><Key>logs/a &amp; b.txt</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified><Size>12</Size><StorageClass>STANDARD</StorageClass></Contents>" +
            "<CommonPrefixes><Prefix>logs/2026/</Prefix></CommonPrefixes></ListBucketResult>",
        ),
    );
    expect(seen[0]!.url).toBe("https://my-bucket.s3.us-east-1.amazonaws.com/?delimiter=%2F&list-type=2&max-keys=100&prefix=logs%2F");
    expect(seen[0]!.headers.get("x-amz-content-sha256")).toBe(sha256(""));
    expect(out).toEqual({
      bucket: "my-bucket",
      prefix: "logs/",
      objects: [{ key: "logs/a & b.txt", size: 12, last_modified: "2026-01-01T00:00:00.000Z", storage_class: "STANDARD" }],
      folders: ["logs/2026/"],
      truncated: true,
      next_token: "tok-2",
    });
  });

  test("a bucket with a dot in its name is addressed by path, since a TLS wildcard stops at the dot", async () => {
    const { seen } = await aws(`s3_list_objects(bucket: "my.bucket")`, () => xml("<ListBucketResult></ListBucketResult>"));
    expect(seen[0]!.url).toStartWith("https://s3.us-east-1.amazonaws.com/my.bucket/?");
  });

  test("s3_list_buckets", async () => {
    const { out } = await aws("s3_list_buckets()", () => xml("<ListAllMyBucketsResult><Buckets><Bucket><Name>a</Name><CreationDate>2026-01-01T00:00:00.000Z</CreationDate></Bucket><Bucket><Name>b</Name><CreationDate>2026-02-01T00:00:00.000Z</CreationDate></Bucket></Buckets></ListAllMyBucketsResult>"));
    expect(out.buckets).toEqual([
      { name: "a", created: "2026-01-01T00:00:00.000Z" },
      { name: "b", created: "2026-02-01T00:00:00.000Z" },
    ]);
  });

  test("s3_get_object asks for a range, encodes the key, and says when it cut the object off", async () => {
    const { out, seen } = await aws(`s3_get_object(bucket: "my-bucket", key: "a b/ü.txt", max_bytes: 5)`, () => new Response("hello", { status: 206, headers: { "content-range": "bytes 0-4/1000", "content-type": "text/plain" } }));
    expect(seen[0]!.url).toBe("https://my-bucket.s3.us-east-1.amazonaws.com/a%20b/%C3%BC.txt");
    expect(seen[0]!.headers.get("range")).toBe("bytes=0-4");
    expect(out).toEqual({ bucket: "my-bucket", key: "a b/ü.txt", content_type: "text/plain", size: 1000, truncated: true, text: "hello" });
  });

  test("an empty object isn't an error", async () => {
    const { out } = await aws(`s3_get_object(bucket: "my-bucket", key: "empty")`, () => new Response("", { status: 416 }));
    expect(out).toMatchObject({ size: 0, truncated: false, text: "" });
  });

  test("s3_put_object signs the body it sends", async () => {
    const { out, seen } = await aws(`s3_put_object(bucket: "my-bucket", key: "notes/today.txt", body: "héllo")`, () => new Response("", { headers: { etag: '"abc"' } }));
    expect(seen[0]).toMatchObject({ method: "PUT", url: "https://my-bucket.s3.us-east-1.amazonaws.com/notes/today.txt", body: "héllo" });
    expect(seen[0]!.headers.get("x-amz-content-sha256")).toBe(sha256("héllo"));
    expect(out).toEqual({ bucket: "my-bucket", key: "notes/today.txt", bytes: 6, etag: '"abc"' });
  });

  test("what a model can't make it send: odd bucket names, keys that climb, a queue in another place", async () => {
    const never = () => {
      throw new Error("a request was sent");
    };
    await expect(aws(`s3_list_objects(bucket: "../etc")`, never)).rejects.toThrow(/not a bucket name/);
    await expect(aws(`s3_get_object(bucket: "my-bucket", key: "a/../../b")`, never)).rejects.toThrow(/no "\." or "\.\." segments/);
    await expect(aws(`s3_delete_object(bucket: "my-bucket", key: "..")`, never)).rejects.toThrow(/no "\." or "\.\." segments/);
    await expect(aws(`lambda_get_function(function: "x/../../y")`, never)).rejects.toThrow(/not a Lambda function name/);
    await expect(aws(`sqs_send_message(queue_url: "https://evil.example.com/123456789012/q", body: "hi")`, never)).rejects.toThrow(/queue_url must look like https:\/\/sqs\.us-east-1\.amazonaws\.com/);
    await expect(aws(`sqs_send_message(queue_url: "https://sqs.eu-west-1.amazonaws.com/123456789012/q", body: "hi")`, never)).rejects.toThrow(/queue_url must look like/);
    await expect(aws(`bogus()`, never)).rejects.toThrow(/no method "bogus"/);
  });

  test("Lambda configuration comes back without the values of its environment variables", async () => {
    const config = { FunctionName: "billing", Runtime: "nodejs22.x", Environment: { Variables: { DB_PASSWORD: "hunter2", REGION: "eu" } } };
    const one = await aws(`lambda_get_function(function: "billing")`, () => Response.json(config));
    expect(one.seen[0]!.url).toBe("https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/billing/configuration");
    const many = await aws(`lambda_list_functions(max_items: 10)`, () => Response.json({ Functions: [config], NextMarker: "m" }));
    expect(many.seen[0]!.url).toBe("https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/?MaxItems=10");
    for (const out of [one.out, many.out]) {
      expect(JSON.stringify(out)).not.toContain("hunter2");
      expect(JSON.stringify(out)).toContain("DB_PASSWORD");
    }
    expect(many.out.next_marker).toBe("m");
  });

  test("lambda_invoke posts the payload and reports a function error", async () => {
    const { out, seen } = await aws(`lambda_invoke(function: "billing:live", payload: context.input.event, invocation: "RequestResponse")`, () => new Response(JSON.stringify({ errorMessage: "boom" }), { status: 200, headers: { "x-amz-function-error": "Unhandled" } }), { input: { event: { id: 7 } } });
    expect(seen[0]).toMatchObject({ method: "POST", url: "https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/billing%3Alive/invocations", body: '{"id":7}' });
    expect(seen[0]!.headers.get("x-amz-invocation-type")).toBe("RequestResponse");
    expect(out).toMatchObject({ status: 200, function_error: "Unhandled", payload: { errorMessage: "boom" } });
    await expect(aws(`lambda_invoke(function: "billing", invocation: "Maybe")`)).rejects.toThrow(/invocation is RequestResponse, Event or DryRun/);
  });

  test("logs_filter_events searches back from now, and cuts long messages", async () => {
    const before = Date.now();
    const { out, seen } = await aws(`logs_filter_events(log_group: "/aws/lambda/billing", filter_pattern: "ERROR", since_minutes: 5, limit: 10)`, () =>
      Response.json({ events: [{ timestamp: 1767225600000, logStreamName: "s1", message: "x".repeat(5000) }], nextToken: "n2" }),
    );
    expect(seen[0]!.url).toBe("https://logs.us-east-1.amazonaws.com/");
    expect(seen[0]!.headers.get("x-amz-target")).toBe("Logs_20140328.FilterLogEvents");
    expect(seen[0]!.headers.get("content-type")).toBe("application/x-amz-json-1.1");
    const body = JSON.parse(seen[0]!.body);
    expect(body).toMatchObject({ logGroupName: "/aws/lambda/billing", filterPattern: "ERROR", limit: 10 });
    expect(body.startTime).toBeGreaterThanOrEqual(before - 5 * 60_000);
    expect(body.startTime).toBeLessThanOrEqual(Date.now() - 5 * 60_000 + 1000);
    expect(out.events[0]).toMatchObject({ time: "2026-01-01T00:00:00.000Z", stream: "s1" });
    expect(out.events[0].message).toHaveLength(2000);
    expect(out.next_token).toBe("n2");
  });

  test("DynamoDB, SQS and tagged-resource search use their JSON protocols", async () => {
    const tables = await aws(`dynamodb_list_tables(limit: 5)`, () => Response.json({ TableNames: ["orders"] }));
    expect(tables.seen[0]!.url).toBe("https://dynamodb.us-east-1.amazonaws.com/");
    expect(tables.seen[0]!.headers.get("x-amz-target")).toBe("DynamoDB_20120810.ListTables");
    expect(tables.seen[0]!.headers.get("content-type")).toBe("application/x-amz-json-1.0");
    expect(JSON.parse(tables.seen[0]!.body)).toEqual({ Limit: 5 });

    const queues = await aws(`sqs_list_queues()`, () => Response.json({ QueueUrls: ["https://sqs.us-east-1.amazonaws.com/123456789012/jobs"] }));
    expect(queues.seen[0]!.url).toBe("https://sqs.us-east-1.amazonaws.com/");
    expect(queues.out.queues).toEqual(["https://sqs.us-east-1.amazonaws.com/123456789012/jobs"]);

    const sent = await aws(`sqs_send_message(queue_url: "https://sqs.us-east-1.amazonaws.com/123456789012/jobs.fifo", body: "go", message_group_id: "g")`, () => Response.json({ MessageId: "m-1" }));
    expect(JSON.parse(sent.seen[0]!.body)).toMatchObject({ QueueUrl: "https://sqs.us-east-1.amazonaws.com/123456789012/jobs.fifo", MessageBody: "go", MessageGroupId: "g" });
    expect(sent.out.message_id).toBe("m-1");

    const found = await aws(`find_resources(tags: context.input.tags, resource_types: ["lambda:function"])`, () => Response.json({ ResourceTagMappingList: [{ ResourceARN: "arn:aws:lambda:us-east-1:1:function:billing", Tags: [{ Key: "env", Value: "prod" }] }] }), { input: { tags: { env: "prod", team: ["a", "b"] } } });
    expect(found.seen[0]!.url).toBe("https://tagging.us-east-1.amazonaws.com/");
    expect(JSON.parse(found.seen[0]!.body)).toEqual({ TagFilters: [{ Key: "env", Values: ["prod"] }, { Key: "team", Values: ["a", "b"] }], ResourceTypeFilters: ["lambda:function"], ResourcesPerPage: 100 });
    expect(found.out.resources).toEqual([{ arn: "arn:aws:lambda:us-east-1:1:function:billing", tags: { env: "prod" } }]);
  });

  test("an AWS error says its status and code", async () => {
    await expect(aws(`s3_list_buckets()`, () => xml("<Error><Code>AccessDenied</Code><Message>nope</Message></Error>", { status: 403 }))).rejects.toThrow(/AWS s3 returned 403 \(AccessDenied\)/);
    await expect(aws(`dynamodb_describe_table(table: "x")`, () => Response.json({ __type: "com.amazonaws.dynamodb.v20120810#ResourceNotFoundException", message: "gone" }, { status: 400 }))).rejects.toThrow(/returned 400 \(com\.amazonaws\.dynamodb\.v20120810#ResourceNotFoundException\)/);
  });

  test("effects: only what changes the account is external", () => {
    const external = awsModule.info.methods.filter((m) => m.effect === "external").map((m) => m.name);
    expect(external.sort()).toEqual(["lambda_invoke", "s3_delete_object", "s3_put_object", "sqs_send_message"]);
    for (const m of awsModule.info.methods) {
      expect(["read", "external"]).toContain(m.effect);
      expect(m.description.length).toBeGreaterThan(20);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Azure
// ---------------------------------------------------------------------------------------------

const SUB = "11111111-2222-3333-4444-555555555555";
const ARM = `https://management.azure.com/subscriptions/${SUB}`;
const AZURE_ENV = { AZURE_ACCESS_TOKEN: "arm-token", AZURE_SUBSCRIPTION_ID: SUB };
const azure = (call: string, respond?: (req: Seen) => Response, extra: { env?: Record<string, string>; decl?: string; input?: Record<string, unknown> } = {}) =>
  run({ provider: "Azure", module: azureModule, decl: extra.decl ?? "Azure()", call, env: extra.env ?? AZURE_ENV, input: extra.input, respond });

describe("Azure", () => {
  test("a list sends api-version and the bearer token, and comes back as items and next_link", async () => {
    const { out, seen } = await azure(`list_vms(status_only: true)`, () => Response.json({ value: [{ name: "web-1" }], nextLink: `${ARM}/providers/Microsoft.Compute/virtualMachines?api-version=2024-03-01&$skiptoken=abc` }));
    expect(seen[0]!.method).toBe("GET");
    expect(seen[0]!.url).toBe(`${ARM}/providers/Microsoft.Compute/virtualMachines?api-version=2024-03-01&statusOnly=true`);
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer arm-token");
    expect(out).toEqual({ items: [{ name: "web-1" }], next_link: `${ARM}/providers/Microsoft.Compute/virtualMachines?api-version=2024-03-01&$skiptoken=abc` });
  });

  test("the subscription can be declared instead", async () => {
    const { seen } = await azure(`list_resource_groups(top: 5)`, undefined, { env: { AZURE_ACCESS_TOKEN: "t" }, decl: `Azure(subscription: "${SUB.toUpperCase()}")` });
    expect(seen[0]!.url).toBe(`${ARM}/resourcegroups?api-version=2021-04-01&%24top=5`);
  });

  test("a POST carries api-version in its query, not its body", async () => {
    const { out, seen } = await azure(`restart_vm(resource_group: "rg-1", vm: "web-1(a)")`, () => new Response("", { status: 202, headers: { location: "https://management.azure.com/operations/1" } }));
    expect(seen[0]).toMatchObject({ method: "POST", url: `${ARM}/resourceGroups/rg-1/providers/Microsoft.Compute/virtualMachines/web-1(a)/restart?api-version=2024-03-01`, body: "" });
    expect(out).toEqual({ ok: true, status: 202, operation: "https://management.azure.com/operations/1" });
  });

  test("names that could change what is asked for are refused", async () => {
    const never = () => {
      throw new Error("a request was sent");
    };
    await expect(azure(`start_vm(resource_group: "rg/../other", vm: "x")`, never)).rejects.toThrow(/resource_group must be a name/);
    await expect(azure(`get_vm_status(resource_group: "rg", vm: "x?y=1")`, never)).rejects.toThrow(/vm must be a name/);
    await expect(azure(`activity_log(resource_group: "rg' or 1 eq 1 or x eq '")`, never)).rejects.toThrow(/resource_group must be a name/);
    await expect(azure(`activity_log(since_hours: 5000)`, never)).rejects.toThrow(/since_hours must be a whole number from 1 to 720/);
    await expect(azure(`get_vm_status(resource_group: "rg")`, never)).rejects.toThrow(/vm must be a name/);
  });

  test("next_link is followed only under this subscription on ARM", async () => {
    const own = `${ARM}/providers/Microsoft.Compute/virtualMachines?api-version=2024-03-01&$skiptoken=abc`;
    const { seen } = await azure(`list_vms(next_link: context.input.next)`, undefined, { input: { next: own } });
    expect(seen[0]!.url).toBe(own);
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer arm-token");
    const never = () => {
      throw new Error("a request was sent");
    };
    for (const next of [
      "https://evil.example.com/steal",
      `https://management.azure.com.evil.example.com/subscriptions/${SUB}/x`,
      "https://management.azure.com/subscriptions/99999999-2222-3333-4444-555555555555/providers/Microsoft.Compute/virtualMachines",
      `${ARM}/../99999999-2222-3333-4444-555555555555/x`,
      `https://user:pw@management.azure.com/subscriptions/${SUB}/x`,
      "not a url",
    ]) {
      await expect(azure(`list_vms(next_link: context.input.next)`, never, { input: { next } })).rejects.toThrow(/next_link must be the next_link a previous call returned/);
    }
  });

  test("activity_log filters by time, and by resource group when asked", async () => {
    const { seen } = await azure(`activity_log(since_hours: 2, resource_group: "rg-1")`);
    const url = new URL(seen[0]!.url);
    expect(url.pathname).toBe(`/subscriptions/${SUB}/providers/Microsoft.Insights/eventtypes/management/values`);
    expect(url.searchParams.get("api-version")).toBe("2015-04-01");
    expect(url.searchParams.get("$filter")).toMatch(/^eventTimestamp ge '[\d\-T:.]+Z' and eventTimestamp le '[\d\-T:.]+Z' and resourceGroupName eq 'rg-1'$/);
  });

  test("a service principal gets a token once, and it is kept until it expires", async () => {
    const { seen, fetchFn } = standIn((req) => (req.url.startsWith("https://login.microsoftonline.com/") ? Response.json({ access_token: "minted", expires_in: 3600 }) : Response.json({ value: [] })));
    const rt = new HaloRuntime({ env: { AZURE_TENANT_ID: "tenant-once.onmicrosoft.com", AZURE_CLIENT_ID: "client-once", AZURE_CLIENT_SECRET: "s3cret", AZURE_SUBSCRIPTION_ID: SUB }, logger: quiet, fetch: fetchFn })
      .load(parse(`tool C : Azure()\npipeline P(q: String) -> Result:\n  q |> C.list_resource_groups()`))
      .registerToolProvider("Azure", azureModule.provider as never, { description: "Azure", ...azureModule.info } as never);
    await rt.run("P", { q: "x" });
    await rt.run("P", { q: "x" });
    const logins = seen.filter((r) => r.url.startsWith("https://login.microsoftonline.com/"));
    expect(logins).toHaveLength(1);
    expect(logins[0]!.url).toBe("https://login.microsoftonline.com/tenant-once.onmicrosoft.com/oauth2/v2.0/token");
    expect(new URLSearchParams(logins[0]!.body).get("scope")).toBe("https://management.azure.com/.default");
    expect(new URLSearchParams(logins[0]!.body).get("grant_type")).toBe("client_credentials");
    expect(seen.filter((r) => r.url.startsWith("https://management.azure.com/")).map((r) => r.headers.get("authorization"))).toEqual(["Bearer minted", "Bearer minted"]);
  });

  test("it says what's missing, and what Azure said", async () => {
    await expect(azure(`list_vms()`, undefined, { env: { AZURE_SUBSCRIPTION_ID: SUB } })).rejects.toThrow(/needs an Azure sign-in/);
    await expect(azure(`list_vms()`, undefined, { env: { AZURE_ACCESS_TOKEN: "t" } })).rejects.toThrow(/needs a subscription/);
    await expect(azure(`list_vms()`, undefined, { env: { AZURE_ACCESS_TOKEN: "t", AZURE_SUBSCRIPTION_ID: "../x" } })).rejects.toThrow(/not a subscription id/);
    await expect(azure(`list_vms()`, () => Response.json({ error: { code: "AuthorizationFailed", message: "The client does not have authorization" } }, { status: 403 }))).rejects.toThrow(/Azure returned 403 \(AuthorizationFailed\): The client does not have authorization/);
    await expect(azure(`bogus()`)).rejects.toThrow(/no method "bogus"/);
  });

  test("effects: only what changes the subscription is external, and every method is described", () => {
    expect(azureModule.info.methods.filter((m) => m.effect === "external").map((m) => m.name).sort()).toEqual(["deallocate_vm", "restart_vm", "restart_web_app", "start_vm"]);
    for (const m of azureModule.info.methods) {
      expect(m.description.length).toBeGreaterThan(20);
      expect(m.params.type).toBe("object");
      for (const need of m.params.required) expect(Object.keys(m.params.properties)).toContain(need);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// GCP
// ---------------------------------------------------------------------------------------------

const gcpManifest = JSON.parse(readFileSync(join(repo, "registry/src/gcp/halo.json"), "utf8"));

/** Run one call of a GCP provider the way an installed package would be. */
async function gcp(provider: string, decl: string, call: string, respond?: (req: Seen) => Response, input: Record<string, unknown> = {}) {
  const built = httpProvider(provider, gcpManifest.providers[provider]);
  const { seen, fetchFn } = standIn(respond);
  const rt = new HaloRuntime({ env: { GCP_ACCESS_TOKEN: "ya29.token" }, logger: quiet, fetch: fetchFn })
    .load(parse(`tool C : ${provider}(${decl})\npipeline P(q: String) -> Result:\n  q |> C.${call}`))
    .registerToolProvider(provider, built.provider, built.info);
  const out = (await rt.run("P", { q: "x", ...input })).output as any;
  return { out, seen };
}

describe("GCP", () => {
  test("the manifest is valid, and every provider uses the one token variable", () => {
    const problems: string[] = [];
    checkProviders(gcpManifest.providers, [], (m) => problems.push(m));
    expect(problems).toEqual([]);
    expect(Object.keys(gcpManifest.providers)).toEqual(["GcpStorage", "GcpRun", "GcpCompute", "GcpLogging", "GcpBigQuery"]);
    for (const p of Object.values<any>(gcpManifest.providers)) expect(p.auth).toEqual({ type: "bearer", env: "GCP_ACCESS_TOKEN" });
  });

  test("effects: only what changes things or spends money is external", () => {
    const external: string[] = [];
    for (const p of Object.values<any>(gcpManifest.providers)) for (const m of p.methods) if (m.effect === "external") external.push(m.name);
    expect(external.sort()).toEqual(["delete_object", "query", "run_job", "start_instance", "stop_instance"]);
    for (const p of Object.values<any>(gcpManifest.providers)) {
      for (const m of p.methods) {
        if (m.http.method === "DELETE" || (m.http.method === "POST" && m.name !== "list_entries")) expect(m.effect).toBe("external");
      }
    }
  });

  test("Cloud Run: the project and region come from the declaration; run_job's path has its own colon", async () => {
    const service = await gcp("GcpRun", `project: "p-1", region: "europe-west1"`, `get_service(service: "api")`);
    expect(service.seen[0]).toMatchObject({ method: "GET", url: "https://run.googleapis.com/v2/projects/p-1/locations/europe-west1/services/api" });
    expect(service.seen[0]!.headers.get("authorization")).toBe("Bearer ya29.token");
    const job = await gcp("GcpRun", `project: "p-1", region: "europe-west1"`, `run_job(job: "nightly")`);
    expect(job.seen[0]).toMatchObject({ method: "POST", url: "https://run.googleapis.com/v2/projects/p-1/locations/europe-west1/jobs/nightly:run" });
    await expect(gcp("GcpRun", `project: "p-1/../x", region: "r"`, `list_services()`)).rejects.toThrow(/can only contain letters, digits/);
  });

  test("Cloud Storage: an object name keeps its slashes as %2F", async () => {
    const { seen } = await gcp("GcpStorage", "", `get_object(bucket: "bkt", object: "logs/2026 01/a.txt")`);
    expect(seen[0]!.url).toBe("https://storage.googleapis.com/storage/v1/b/bkt/o/logs%2F2026%2001%2Fa.txt");
    const listed = await gcp("GcpStorage", "", `list_objects(bucket: "bkt", prefix: "logs/", delimiter: "/")`);
    expect(listed.seen[0]!.url).toBe("https://storage.googleapis.com/storage/v1/b/bkt/o?prefix=logs%2F&delimiter=%2F");
  });

  test("Compute Engine, Logging and BigQuery", async () => {
    const stop = await gcp("GcpCompute", `project: "p-1"`, `stop_instance(zone: "europe-west1-b", instance: "web-1")`);
    expect(stop.seen[0]).toMatchObject({ method: "POST", url: "https://compute.googleapis.com/compute/v1/projects/p-1/zones/europe-west1-b/instances/web-1/stop" });

    const logs = await gcp("GcpLogging", "", `list_entries(resourceNames: ["projects/p-1"], filter: "severity>=ERROR", orderBy: "timestamp desc", pageSize: 20)`);
    expect(logs.seen[0]).toMatchObject({ method: "POST", url: "https://logging.googleapis.com/v2/entries:list" });
    expect(JSON.parse(logs.seen[0]!.body)).toEqual({ resourceNames: ["projects/p-1"], filter: "severity>=ERROR", orderBy: "timestamp desc", pageSize: 20 });

    const query = await gcp("GcpBigQuery", `project: "p-1"`, `query(query: "SELECT 1", useLegacySql: false, dryRun: true, maximumBytesBilled: "1000000")`);
    expect(query.seen[0]).toMatchObject({ method: "POST", url: "https://bigquery.googleapis.com/bigquery/v2/projects/p-1/queries" });
    expect(JSON.parse(query.seen[0]!.body)).toEqual({ query: "SELECT 1", useLegacySql: false, dryRun: true, maximumBytesBilled: "1000000" });
  });

  test("it tells a model to send useLegacySql: false, since BigQuery's own default is true", () => {
    const query = gcpManifest.providers.GcpBigQuery.methods.find((m: any) => m.name === "query");
    expect(query.params.required).toContain("useLegacySql");
    expect(query.params.properties.useLegacySql.enum).toEqual([false]);
  });
});

// ---------------------------------------------------------------------------------------------
// The packages themselves
// ---------------------------------------------------------------------------------------------

describe("the packages", () => {
  for (const name of ["aws", "azure", "gcp"]) {
    test(`@halo/${name} packs, with no problems the registry would refuse it for`, () => {
      const { pkg } = pack(join(repo, "registry/src", name));
      expect(pkg.name).toBe(`@halo/${name}`);
      expect(publishProblems(pkg)).toEqual([]);
    });
  }
});
