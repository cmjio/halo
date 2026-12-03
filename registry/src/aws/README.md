# @halo/aws

AWS for agents: S3, Lambda, CloudWatch Logs, DynamoDB, SQS, tagged-resource search, and who you are signed in as. Requests are signed with Signature Version 4.

```halo
use "@halo/aws" { AWS }

tool Cloud : AWS(region: "us-east-1")

// Look, don't touch: the agent is only shown the methods that read.
policy LookOnly : AllowEffects(read)

agent Ops [anthropic/claude-sonnet-4-5]
  system "You investigate problems in our AWS account. Check whoami first."
  equips Cloud
  requires LookOnly

pipeline Investigate(question: String) -> Result:
  question |> Ops.investigate(tools: [Cloud])
```

## Credentials

Set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (and `AWS_SESSION_TOKEN` for temporary credentials, as `aws sts assume-role` or SSO give you). The region is the declaration's `region:`, else `AWS_REGION`. To read other variables: `AWS(region: "eu-west-1", accessKeyId: Env.PROD_KEY_ID, secretAccessKey: Env.PROD_KEY, sessionToken: Env.PROD_TOKEN)`.

**Give an agent a role that can only do what you want it to do.** What the credentials may do is the real limit; the effects below are a second one. A read-only role (`ReadOnlyAccess`, or `SecurityAudit`) makes the `external` methods fail harmlessly.

## Methods

| Method | Effect | What it does |
|---|---|---|
| `whoami` | read | Account id, ARN and region of the credentials |
| `s3_list_buckets`, `s3_list_objects` | read | Buckets; objects under a prefix, with folders |
| `s3_get_object` | read | The start of an object as text (100 KB by default, 1 MB at most) |
| `s3_put_object`, `s3_delete_object` | external | Write or delete an object |
| `lambda_list_functions`, `lambda_get_function` | read | Functions and their configuration. Environment variable **values are redacted** |
| `lambda_invoke` | external | Run a function with a JSON payload |
| `logs_describe_groups`, `logs_filter_events` | read | CloudWatch log groups; search events by pattern and time |
| `dynamodb_list_tables`, `dynamodb_describe_table` | read | Tables and their keys, indexes and size |
| `sqs_list_queues` | read | Queues |
| `sqs_send_message` | external | Send a message (FIFO queues: the call's idempotency key is the deduplication id) |
| `find_resources` | read | Resources of any service, by tag and type, with ARNs |

`halo tools` lists them with their parameters.

## Limits

- There is no "call any AWS API" method, and no method returns secret values (Secrets Manager, Parameter Store, Lambda environment variables). A model can't choose the region or the host.
- EC2, RDS, ECS, CloudFormation and IAM aren't here: they answer in XML shapes this package doesn't parse. `find_resources` still lists them by tag. For the rest, an AWS MCP server (`MCP(...)`) is the way.
- Errors from AWS aren't retried by `@retry`.
- Not tested against a live account in this repository: the signing is checked against AWS's published test vector, and each method's request is checked against a stand-in server. Try it on a sandbox account first.

## Install

This package runs code inside Halo, with access to every environment variable, so it needs your say-so:

```bash
halo add aws --trust
```

`halo add aws` is short for `halo add @halo/aws`.
