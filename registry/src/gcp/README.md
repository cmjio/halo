# @halo/gcp

Google Cloud for agents: Cloud Storage, Cloud Run, Compute Engine, Cloud Logging and BigQuery.

```halo
use "@halo/gcp" { GcpRun, GcpLogging }

tool Run  : GcpRun(project: "my-project", region: "europe-west1")
tool Logs : GcpLogging()

// Look, don't touch: the agent is only shown the methods that read.
policy LookOnly : AllowEffects(read)

agent Ops [anthropic/claude-sonnet-4-5]
  system "You investigate production problems on Google Cloud. Check revisions, then logs."
  equips Run, Logs
  requires LookOnly

pipeline Investigate(question: String) -> Result:
  question |> Ops.investigate(tools: [Run, Logs])
```

Each service is its own provider, so a project can declare only the ones an agent needs: `GcpStorage`, `GcpRun`, `GcpCompute`, `GcpLogging`, `GcpBigQuery`.

## Sign-in

Set `GCP_ACCESS_TOKEN` to an OAuth access token. `gcloud auth print-access-token` prints one for you, and `gcloud auth print-access-token --impersonate-service-account=ops-reader@my-project.iam.gserviceaccount.com` prints one for a service account, good for about an hour. `GcpRun(apiKey: Env.OTHER)` reads another variable.

**Give an agent a service account that can only do what you want it to do** (`roles/viewer` for looking, plus `roles/run.invoker`, `roles/logging.viewer` and so on as needed). What the token may do is the real limit; the effects below are a second one. A `project:` in a declaration chooses where requests go, but only IAM stops a token from reading another project: Cloud Logging's `resourceNames` and BigQuery's table names can name one.

## Methods

| Provider | Read | Changes things (effect `external`) |
|---|---|---|
| `GcpStorage` | `list_buckets`, `list_objects`, `get_object` (metadata only) | `delete_object` |
| `GcpRun` | `list_services`, `get_service`, `list_revisions`, `list_jobs`, `list_executions` | `run_job` |
| `GcpCompute` | `list_instances` (all zones), `get_instance` | `start_instance`, `stop_instance` |
| `GcpLogging` | `list_entries` | |
| `GcpBigQuery` | `list_datasets`, `list_tables`, `get_table` | `query` (bills for bytes scanned; can run DML) |

`halo tools` lists them with their parameters. Lists page with `pageToken`: pass the answer's `nextPageToken` (or `pageToken` for Compute and BigQuery).

## Limits

- Nothing here reads an object's contents, and only named operations are offered. Secret Manager isn't included. But answers are what Google sends: **Cloud Run services, revisions and jobs include their containers' environment variables with plain-text values, and a Compute instance includes its metadata (startup scripts)**. A manifest package can't strip fields, so `AllowEffects(read)` does not keep these from a model. Pass an agent only the fields it needs (`Data.pick` in the pipeline, as `examples/engineering/cloud-run-investigator.halo` does), or don't give it those tools. Runs record the raw answers unless you pass `--no-record`.
- Errors from Google are retried by `@retry` when they are 408, 429 or 5xx.
- Not tested against a live project in this repository: the manifest is checked and each provider's requests are checked against a stand-in server. Try it on a sandbox project first.

## Install

An http package: Halo builds each request from the manifest and nothing from the package runs, so it needs no `--trust`.

```bash
halo add gcp
```

`halo add gcp` is short for `halo add @halo/gcp`.
