/**
 * Azure for agents: resource groups, virtual machines, App Service and Functions, storage
 * accounts, AKS, Container Apps and the activity log, through Azure Resource Manager (ARM).
 *
 * A module provider rather than an http package because ARM wants `api-version` on the query
 * string of every request, POST included, and an http package sends a POST's arguments as its
 * body. Running in Halo, it also gets its own token when given a service principal. Installing it
 * needs --trust.
 *
 * Design:
 *   - Every method is named, with an honest `effect`, so `AllowEffects(read)` gives an agent a
 *     read-only view and `ApproveEffects(external)` puts a person in front of anything that changes
 *     the subscription. There is no "call any ARM URL" method.
 *   - Requests go to management.azure.com under the declared subscription only. The one URL a
 *     model can pass (`next_link`, to page through a list) is refused unless it is under that.
 *   - The subscription comes from the declaration (or AZURE_SUBSCRIPTION_ID), never from the model.
 */

type Call = {
  tool: { name: string };
  method: string;
  named: Record<string, unknown>;
  positional: unknown[];
  implicitInput?: boolean;
  config(name: string | number): unknown;
  signal: AbortSignal;
};
type Services = { fetch: typeof fetch; env?: Record<string, string | undefined> };

const ARM = "https://management.azure.com";

const fail = (call: Call, message: string): never => {
  throw new Error(`${call.tool.name}.${call.method}: ${message}`);
};

// ---------------------------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------------------------

const tokens = new Map<string, { token: string; expires: number }>();

/**
 * A bearer token for ARM: AZURE_ACCESS_TOKEN (`az account get-access-token --resource
 * https://management.azure.com --query accessToken -o tsv`), or one fetched with a service
 * principal's AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET and kept until it expires.
 */
async function bearer(call: Call, services: Services): Promise<string> {
  const env = services.env ?? process.env;
  const pick = (setting: string, variable: string) => {
    const given = call.config(setting);
    return typeof given === "string" && given ? given : env[variable] || undefined;
  };
  const direct = pick("accessToken", "AZURE_ACCESS_TOKEN");
  if (direct) return direct;

  const tenant = pick("tenant", "AZURE_TENANT_ID");
  const clientId = pick("clientId", "AZURE_CLIENT_ID");
  const secret = pick("clientSecret", "AZURE_CLIENT_SECRET");
  if (!tenant || !clientId || !secret) {
    throw new Error(
      `Tool "${call.tool.name}" needs an Azure sign-in: set AZURE_ACCESS_TOKEN (az account get-access-token --resource ${ARM}), or AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET for a service principal`,
    );
  }
  if (!/^[A-Za-z0-9.-]{1,253}$/.test(tenant)) throw new Error(`Tool "${call.tool.name}": the tenant must be a tenant id or domain`);

  const key = `${tenant}/${clientId}`;
  const kept = tokens.get(key);
  if (kept && kept.expires > Date.now()) return kept.token;
  const res = await (services.fetch ?? fetch)(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: secret, scope: `${ARM}/.default` }),
    signal: call.signal,
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  // The description can be long and quote the request; the error code and its first line are enough.
  if (!res.ok || !body.access_token) throw new Error(`Azure sign-in failed (${res.status}${body.error ? `, ${body.error}` : ""}): ${String(body.error_description ?? "").split("\n")[0]}`);
  tokens.set(key, { token: body.access_token, expires: Date.now() + Math.max(60, Number(body.expires_in ?? 3600) - 120) * 1000 });
  return body.access_token;
}

// ---------------------------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------------------------

type Args = Record<string, unknown>;

interface Spec {
  name: string;
  description: string;
  effect: "read" | "external";
  verb: "GET" | "POST";
  /** Under /subscriptions/{id}. `{name}` parts are filled from arguments of that name. */
  path: string;
  version: string;
  /** A list: the answer's `value` comes back as `items`, and `next_link` fetches the next page. */
  list?: boolean;
  /** Applied to each item of a list (or to the answer) before it is returned: removes values that are secrets in practice. */
  scrub?: (item: any) => any;
  /** Arguments that become query parameters, by the name ARM uses. */
  query?: Record<string, string>;
  /** Query parameters computed from the arguments. */
  compute?: (a: Args, call: Call) => Record<string, string>;
  properties?: Record<string, object>;
  required?: string[];
}

const group = { resource_group: { type: "string", description: "Resource group name" } };
const vm = { ...group, vm: { type: "string", description: "Virtual machine name" } };
const top = { top: { type: "integer", description: "At most this many items" } };

const SPECS: Spec[] = [
  { name: "list_resource_groups", description: "List the subscription's resource groups, with their location and tags.", effect: "read", verb: "GET", path: "/resourcegroups", version: "2021-04-01", list: true, query: { top: "$top" }, properties: top },
  {
    name: "list_resources",
    description: "List every resource in the subscription (id, name, type, location, tags). Narrow it with filter, an OData filter such as \"resourceType eq 'Microsoft.Compute/virtualMachines'\" or \"tagName eq 'env' and tagValue eq 'prod'\".",
    effect: "read",
    verb: "GET",
    path: "/resources",
    version: "2021-04-01",
    list: true,
    query: { filter: "$filter", top: "$top" },
    properties: { filter: { type: "string", description: "OData filter" }, ...top },
  },
  { name: "list_group_resources", description: "List the resources in one resource group.", effect: "read", verb: "GET", path: "/resourceGroups/{resource_group}/resources", version: "2021-04-01", list: true, query: { filter: "$filter", top: "$top" }, properties: { ...group, filter: { type: "string", description: "OData filter" }, ...top }, required: ["resource_group"] },
  {
    name: "list_vms",
    description: "List the subscription's virtual machines. With status_only true each one includes its power state, which is the quickest way to see what is running.",
    effect: "read",
    verb: "GET",
    path: "/providers/Microsoft.Compute/virtualMachines",
    version: "2024-03-01",
    list: true,
    query: { status_only: "statusOnly" },
    properties: { status_only: { type: "boolean", description: "Include power state" } },
  },
  { name: "get_vm_status", description: "A virtual machine's current state: power state, provisioning state, agent status and recent status messages.", effect: "read", verb: "GET", path: "/resourceGroups/{resource_group}/providers/Microsoft.Compute/virtualMachines/{vm}/instanceView", version: "2024-03-01", properties: vm, required: ["resource_group", "vm"] },
  { name: "start_vm", description: "Start a stopped virtual machine. It begins billing for compute again. Returns once Azure accepts the request, before the machine is up.", effect: "external", verb: "POST", path: "/resourceGroups/{resource_group}/providers/Microsoft.Compute/virtualMachines/{vm}/start", version: "2024-03-01", properties: vm, required: ["resource_group", "vm"] },
  { name: "restart_vm", description: "Restart a virtual machine: everything running on it is interrupted. Returns once Azure accepts the request.", effect: "external", verb: "POST", path: "/resourceGroups/{resource_group}/providers/Microsoft.Compute/virtualMachines/{vm}/restart", version: "2024-03-01", properties: vm, required: ["resource_group", "vm"] },
  { name: "deallocate_vm", description: "Stop a virtual machine and release its compute, so it stops billing for compute (disks still bill). Everything running on it stops, and a dynamic public IP may change on the next start. Returns once Azure accepts the request.", effect: "external", verb: "POST", path: "/resourceGroups/{resource_group}/providers/Microsoft.Compute/virtualMachines/{vm}/deallocate", version: "2024-03-01", properties: vm, required: ["resource_group", "vm"] },
  { name: "list_web_apps", description: "List App Service web apps and Function apps in the subscription, with their state, host names and kind.", effect: "read", verb: "GET", path: "/providers/Microsoft.Web/sites", version: "2023-12-01", list: true },
  { name: "restart_web_app", description: "Restart a web app or Function app: requests in flight are dropped. Returns when the restart is accepted.", effect: "external", verb: "POST", path: "/resourceGroups/{resource_group}/providers/Microsoft.Web/sites/{name}/restart", version: "2023-12-01", properties: { ...group, name: { type: "string", description: "App name" } }, required: ["resource_group", "name"] },
  { name: "list_storage_accounts", description: "List the subscription's storage accounts: kind, SKU, location and network rules.", effect: "read", verb: "GET", path: "/providers/Microsoft.Storage/storageAccounts", version: "2023-05-01", list: true },
  { name: "list_aks_clusters", description: "List the subscription's AKS clusters: Kubernetes version, node pools and provisioning state.", effect: "read", verb: "GET", path: "/providers/Microsoft.ContainerService/managedClusters", version: "2024-05-01", list: true },
  {
    name: "list_container_apps",
    description: "List the subscription's Container Apps: environment, ingress, scale, images and provisioning state. Environment variable values are redacted (their names are kept).",
    effect: "read",
    verb: "GET",
    path: "/providers/Microsoft.App/containerApps",
    version: "2024-03-01",
    list: true,
    scrub: scrubContainers,
  },
  {
    name: "activity_log",
    description: "The subscription's management activity log: who did what to which resource, and whether it worked. Defaults to the last 24 hours; since_hours goes back up to 720. Use it to find what changed before an incident.",
    effect: "read",
    verb: "GET",
    path: "/providers/Microsoft.Insights/eventtypes/management/values",
    version: "2015-04-01",
    list: true,
    compute: (a, call) => {
      const hours = a.since_hours === undefined ? 24 : Number(a.since_hours);
      if (!Number.isInteger(hours) || hours < 1 || hours > 720) fail(call, "since_hours must be a whole number from 1 to 720");
      const now = Date.now();
      let filter = `eventTimestamp ge '${new Date(now - hours * 3600_000).toISOString()}' and eventTimestamp le '${new Date(now).toISOString()}'`;
      if (a.resource_group !== undefined) filter += ` and resourceGroupName eq '${name(call, a, "resource_group")}'`;
      return { $filter: filter };
    },
    properties: { since_hours: { type: "integer", description: "1 to 720 (default 24)" }, resource_group: { type: "string", description: "Only this resource group" } },
  },
];

/**
 * A Container App with the values of its environment variables removed: they are plain text in the
 * answer, and plain environment variables are where passwords end up. A `secretRef` stays, since it
 * only names a secret.
 */
function scrubContainers(app: any): any {
  const template = app?.properties?.template;
  if (!template || typeof template !== "object") return app;
  const clean = (list: unknown) => (Array.isArray(list) ? list.map((c: any) => (c && Array.isArray(c.env) ? { ...c, env: c.env.map((e: any) => (e && "value" in e ? { ...e, value: "<redacted>" } : e)) } : c)) : list);
  return { ...app, properties: { ...app.properties, template: { ...template, containers: clean(template.containers), initContainers: clean(template.initContainers) } } };
}

/** An Azure resource name as it goes in a path or a filter: no quotes, slashes or anything else that could change what is asked for. */
function name(call: Call, args: Args, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !/^[\w.()-]{1,90}$/.test(v)) return fail(call, `${key} must be a name (letters, digits, "-", "_", "." and parentheses; up to 90 characters)`);
  return v;
}

const subscriptionOf = (call: Call, env: Record<string, string | undefined>): string => {
  const given = call.config("subscription");
  const id = typeof given === "string" && given ? given : env.AZURE_SUBSCRIPTION_ID;
  if (!id) throw new Error(`Tool "${call.tool.name}" needs a subscription: declare Azure(subscription: "<subscription id>"), or set AZURE_SUBSCRIPTION_ID`);
  if (!/^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/.test(id)) throw new Error(`Tool "${call.tool.name}": "${id}" is not a subscription id (a GUID)`);
  return id.toLowerCase();
};

export async function provider(call: Call, services: Services) {
  const spec = SPECS.find((s) => s.name === call.method);
  if (!spec) throw new Error(`Azure tool "${call.tool.name}" has no method "${call.method}" (use ${SPECS.map((s) => s.name).join(", ")})`);
  const env = services.env ?? process.env;
  const subscription = subscriptionOf(call, env);
  const args: Args = { ...call.named };
  if (!call.implicitInput && call.positional[0] !== undefined) {
    const first = spec.required?.[0];
    if (first && args[first] === undefined) args[first] = call.positional[0];
  }

  let url: URL;
  const link = args.next_link;
  if (spec.list && link !== undefined && link !== "") {
    // A page's own link, which carries its api-version and skip token. Checked after parsing, so
    // a ".." can't climb out, and only under this subscription on ARM.
    let parsed: URL | null = null;
    try {
      parsed = new URL(String(link));
    } catch {}
    if (!parsed || parsed.origin !== ARM || !parsed.pathname.toLowerCase().startsWith(`/subscriptions/${subscription}/`) || parsed.username || parsed.password) {
      return fail(call, `next_link must be the next_link a previous call returned (a ${ARM}/subscriptions/${subscription}/... URL)`);
    }
    url = parsed;
  } else {
    const path = spec.path.replace(/\{(\w+)\}/g, (_, k: string) => encodeURIComponent(name(call, args, k)));
    url = new URL(`${ARM}/subscriptions/${subscription}${path}`);
    url.searchParams.set("api-version", spec.version);
    for (const [arg, query] of Object.entries(spec.query ?? {})) {
      if (args[arg] !== undefined && args[arg] !== "") url.searchParams.set(query, String(args[arg]));
    }
    for (const [k, v] of Object.entries(spec.compute?.(args, call) ?? {})) url.searchParams.set(k, v);
  }

  const res = await (services.fetch ?? fetch)(url, {
    method: spec.verb,
    headers: { Authorization: `Bearer ${await bearer(call, services)}`, Accept: "application/json", ...(spec.verb === "POST" ? { "Content-Type": "application/json" } : {}) },
    body: spec.verb === "POST" ? "" : undefined,
    signal: call.signal,
  });
  const raw = await res.text();
  let body: any = raw;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {}
  if (!res.ok) {
    const e = body?.error ?? body;
    fail(call, `Azure returned ${res.status}${e?.code ? ` (${e.code})` : ""}: ${String(e?.message ?? raw).slice(0, 500)}`);
  }
  if (spec.verb === "POST") return { ok: true, status: res.status, operation: res.headers.get("azure-asyncoperation") ?? res.headers.get("location") ?? null };
  if (spec.list) return { items: (body.value ?? []).map(spec.scrub ?? ((x: unknown) => x)), next_link: body.nextLink ?? null };
  return spec.scrub ? spec.scrub(body) : body;
}

// ---------------------------------------------------------------------------------------------
// What agents see
// ---------------------------------------------------------------------------------------------

export const info = {
  methods: SPECS.map((s) => ({
    name: s.name,
    description: s.description,
    effect: s.effect,
    params: {
      type: "object",
      properties: { ...(s.properties ?? {}), ...(s.list ? { next_link: { type: "string", description: "next_link from the last page, to get the next one" } } : {}) },
      required: s.required ?? [],
    },
  })),
};
