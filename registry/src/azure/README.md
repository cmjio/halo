# @halo/azure

Azure for agents, through Azure Resource Manager: resource groups, virtual machines, App Service and Function apps, storage accounts, AKS, Container Apps, and the activity log, in one subscription.

```halo
use "@halo/azure" { Azure }

tool Cloud : Azure(subscription: "00000000-0000-0000-0000-000000000000")

// Look first; a person approves anything that changes the subscription.
policy Careful : ApproveEffects(external)

agent Ops [anthropic/claude-sonnet-4-5]
  system "You look after our Azure subscription. Read before you act, and say what you changed."
  equips Cloud
  requires Careful

pipeline Investigate(question: String) -> Result:
  question |> Ops.investigate(tools: [Cloud])
```

## Sign-in

Either of:

- `AZURE_ACCESS_TOKEN`: a token for `https://management.azure.com`. `az account get-access-token --resource https://management.azure.com --query accessToken -o tsv` prints one, good for about an hour.
- A service principal: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET`. Halo fetches a token and renews it.

The subscription is the declaration's `subscription:`, else `AZURE_SUBSCRIPTION_ID`. `Azure(tenant: ..., clientId: Env.X, clientSecret: Env.Y, accessToken: ...)` read other variables.

**Give an agent a service principal with the `Reader` role** (plus `Virtual Machine Contributor` on one resource group if it should start and stop machines). What the principal may do is the real limit; the effects below are a second one.

## Methods

| Method | Effect | What it does |
|---|---|---|
| `list_resource_groups`, `list_resources`, `list_group_resources` | read | What's in the subscription; filter with OData |
| `list_vms`, `get_vm_status` | read | Virtual machines and their power state |
| `start_vm`, `restart_vm`, `deallocate_vm` | external | Change a VM's state |
| `list_web_apps` | read | App Service web apps and Function apps |
| `restart_web_app` | external | Restart one |
| `list_storage_accounts`, `list_aks_clusters`, `list_container_apps` | read | Those resources |
| `activity_log` | read | Who did what to which resource, and whether it worked (up to 30 days back) |

Lists come back as `{ items, next_link }`; pass `next_link` to the same method for the next page.

## Limits

- There is no "call any ARM URL" method, no method is aimed at keys or secrets (Key Vault and storage keys aren't here), and a model can't choose the subscription or the host. Container Apps' environment variable values are redacted, since plain environment variables are where passwords end up; other answers are what Azure sends, so don't put secrets in resource tags or names. The one URL a model can pass, `next_link`, is refused unless it is under your subscription on `management.azure.com`.
- Starting, restarting and deallocating return when Azure accepts the request, not when it finishes: `operation` in the answer is the URL Azure reports progress at.
- Not tested against a live subscription in this repository: each method's request is checked against a stand-in server. Try it on a sandbox subscription first.

## Install

This package runs code inside Halo, with access to every environment variable, so it needs your say-so:

```bash
halo add azure --trust
```

`halo add azure` is short for `halo add @halo/azure`.
