# halo-registry

The Halo package registry at `registry.halolang.com`: the JSON API the CLI talks to (`v1/*`)
and the package pages people browse (`/`, `/@scope/name`, `/@scope/name/v/<version>`).
The design is in `proposals/halo-registry.md`; the API's routes and types are in
`src/registry/contract.ts`, which this Worker imports so client and server enforce the same rules.

## Architecture

One Worker, three Cloudflare products. No Durable Objects or Queues.

| Piece | What it holds |
|---|---|
| Worker `halo-registry` (`src/index.ts`) | Routes `v1/*` (JSON, `ApiError` on failure, CORS on GETs) and the HTML pages. |
| D1 `halo-registry` (`DB`) | Users, tokens (sha256 only), scopes and members, packages, versions (manifest, README, computed exports and permissions), dist-tags, daily downloads, pending device logins, domain checks, and an FTS5 table for search. Schema: `migrations/`. |
| R2 `halo-packages` (`PACKAGES`) | Package files at `files/@scope/name/<version>/<sha256>.halotool`, written once. Served at `v1/files/@scope/name/<version>.halotool` (found through the sha256 in D1) with `Cache-Control: immutable` and the sha256 as ETag. |
| Cache API | Package docs, `v1/index.json` and the pages, cached 60s at the edge. Docs and package pages are keyed by the package's revision, so changes show everywhere at once; see [Caching](#caching). |
| Rate Limiting (`RATE_LIMITER`) | Publish (per user), login start (per IP) and token creation (per user). Skipped when unbound. |

| File | |
|---|---|
| `src/index.ts` | The router and error handling. |
| `src/auth.ts` | GitHub device flow (proxied), `halo_` tokens, whoami, token CRUD, permission checks. A user is their GitHub id; see [Logins](#logins). |
| `src/scopes.ts` | Org scopes, members (owners only; the last owner can't leave), DNS TXT domain verification over DoH. |
| `src/packages.ts` | Docs, index, search, file downloads, publishing, yank, deprecate, dist-tags, cache purges. |
| `../../src/registry/check.ts` | Not in this folder: `checkPackageFiles`, shared with the CLI. Runs the linker's `analyzePackage` on the package's `.halo` files and returns the exports, the permissions and the problems that refuse a publish (syntax errors, hard-coded models in a package that isn't hosted, undeclared model slots, names declared twice in exported files, `use` outside the package or its dependencies, no README, hosted pipelines without interfaces). `halo publish` runs the same function, so the client refuses what the server refuses. |
| `src/markdown.ts` | A small Markdown renderer that escapes all raw HTML and drops unsafe links. Inline syntax is one left-to-right scan of the raw text: only `anchor()` writes an attribute, from a URL taken from the source and checked by `safeUrl` (http(s), mailto or relative; no quotes, angle brackets, backticks, backslashes, whitespace or controls). Finished HTML is never fed back into a URL. |
| `src/stats.ts` | Stats: downloads from `downloads_daily`, and dependents. Dependents follow each package's latest version only; one recursive CTE (over `json_each` of the dependencies) finds the edges that lead to the package, and a breadth-first search over them gives depths and shortest chains, so cycles end. |
| `src/pages.ts` | The HTML pages. No scripts, no external assets; dark-mode aware. |
| `src/endpoints.ts` | Hosted endpoints must be https on a public host (no localhost, loopback, private, link-local, `.local`/`.internal` names, or bare IPs in those ranges, IPv4 or IPv6). The shared `hostedEndpointConcern` runs first, then a stricter pass. `ALLOW_LOCAL_HOSTED_ENDPOINTS=true` turns it off for local registries; the e2e test sets it with `wrangler dev --var`. |
| `src/env.ts` | The bindings, typed structurally, so the code also type-checks and runs under `bun test`. |

### Routes

| Method and path | |
|---|---|
| `GET v1/index.json` | `PackageSummary[]` |
| `GET v1/search?q=&limit=&offset=` | `SearchResponse` (FTS5, bm25 with name > keywords > description > README; exact name first) |
| `GET v1/packages/@s/n.json` (or without `.json`) | `PackageDoc` |
| `GET v1/files/@s/n/<v>.halotool` | the package file; counts a download |
| `GET v1/packages/@s/n/stats?days=30` | `PackageStats`: downloads (total, last 7/30 days, per day over `days` (1–365), per version) and dependents with shortest chains (`src/stats.ts`), cached 5 minutes |
| `PUT v1/packages/@s/n` | publish (`Content-Type: application/vnd.halo.package+json`, at most `MAX_PACKAGE_WIRE_BYTES`, 8MB; the files inside at most `MAX_PACKAGE_BYTES`, 5MB) → 201 `PublishResponse`, whose `url` is the version's page |
| `POST`/`DELETE v1/packages/@s/n/versions/<v>/yank` | yank `{ reason }` / unyank |
| `POST v1/packages/@s/n/deprecate` | `{ range, message }`; empty message clears |
| `PUT`/`DELETE v1/packages/@s/n/dist-tags/<tag>` | `{ version }`; `latest` can't be removed or point at a yanked version |
| `POST v1/auth/device`, `POST v1/auth/device/token` | GitHub device flow → `TokenResponse` (428 pending, 429 slow_down, 410 expired) |
| `GET v1/whoami` | `WhoAmI` |
| `GET`/`POST v1/tokens`, `DELETE v1/tokens/<id>` | list, create `{ name, readOnly?, scopes? }` (secret shown once), revoke. Creating, and revoking another token, need a full token (neither read-only nor scope-limited); any token may revoke itself. |
| `POST v1/scopes`, `GET v1/scopes/@s` | create an org scope `{ scope }` → `ScopeDoc` (needs a full token) |
| `PUT`/`DELETE v1/scopes/@s/members/<login>` | `{ role: "owner" \| "publisher" }` |
| `POST v1/scopes/@s/verify` | `{ domain }` → `{ record, value, verified }` |
| `GET /`, `/?q=`, `/@s/n`, `/@s/n/v/<version>` | HTML pages |

## Publishing and races

A publish checks the package, then writes the file to R2 under a key that holds its sha256,
then inserts the version in one D1 batch. The unique `(package, version)` lets only one of two
racing publishes in; the loser gets 409 and deletes its own R2 object. Because the key holds
the sha256, the loser can never overwrite the winner's file, and a download only finds a file
through the sha256 D1 recorded, so a file is never served before (or without) its version row.
An object left behind by a Worker that died between the two writes is unreachable and harmless.

Members: demoting or removing an owner is one conditional statement (`... WHERE role != 'owner'
OR (SELECT COUNT(*) ... owners) > 1`), checked through `meta.changes`, so two concurrent
demotions can't leave a scope without an owner.

## Caching

The Cache API is per data center: a write's purge only clears the colo that ran it. Docs and
package pages would otherwise show a yank or deprecation late (up to the 60s TTL) everywhere else.
So `packages.revision` (migration `0002`) is bumped after every write that changes what a package
shows (publish, yank, deprecate, dist-tags, verification), and docs and pages are cached under
`<path>?rev=<revision>.<verified domain>`. Each request reads that pair with one indexed D1
lookup (`packages.name` is unique) before the cache; a change anywhere gives every colo a new key
at once, and old entries age out after 60s. The bump runs after the write, never before it, so
nothing older than a write is ever cached under its new revision.

The trade-off: one small D1 read per doc or page request, even on a cache hit, in exchange for
yanks, deprecations, dist-tags and badges showing at once. The alternative, a few seconds of TTL
with `stale-while-revalidate`, needs no read but still serves stale docs for that window and
rebuilds much more often. Stats (`…/stats`) carry no revision either: they move with every
download and every dependent's publish, so they're cached for 5 minutes and never purged.
`v1/index.json` and the home page carry no revision: they're listings,
installs resolve through the docs, and they stay on purge plus the 60s TTL.

## Pages and headers

Every response has `X-Content-Type-Options: nosniff` and `Referrer-Policy:
strict-origin-when-cross-origin`; every HTML response (including cache hits and 404s, added by
the router on the way out) also has `X-Frame-Options: DENY` and

```
Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
```

The pages have no scripts and one inline `<style>`; READMEs render images as links, so nothing
but the favicon request needs `img-src`; the search form submits to `/`.

## Verified domains

`POST v1/scopes/@s/verify` checks the `_halo.<domain>` TXT record over DNS over HTTPS. A badge
lasts while the record does: when a scope's doc, or a package doc or page in it, is served and
the verification is over 30 days old, the record is looked up again after the response
(`ctx.waitUntil`). Still there, the date moves; gone, the badge is cleared (and, as it's part of
the cache key, disappears everywhere). A DNS failure keeps the badge and retries an hour later; a
conditional update claims each re-check, so concurrent requests look it up once.

## Logins

A user is their GitHub user id; `login` is a label that follows GitHub's. When someone signs in
with a login another row still holds (that account renamed on GitHub and hasn't signed in
since), the old row gives it up and becomes `<login>~<github id>` until its owner signs in again
and takes their new login. Scopes, memberships, tokens and packages belong to the id, so they
stay with the account that made them: the new holder of `bob` does not get `@bob` if the old
`bob` created it, and gets no personal scope until they create one.

## Local development

```bash
cp services/registry/.dev.vars.example services/registry/.dev.vars   # optional: a GitHub OAuth app for real logins
bun run registry:dev     # applies migrations to the local D1, then wrangler dev --local on :8787
curl localhost:8787/v1/index.json
open http://localhost:8787/
```

`wrangler dev --local` uses Miniflare's local D1 and R2 (state in `services/registry/.wrangler/`,
which is gitignored). Without `GITHUB_CLIENT_ID`, `POST v1/auth/device` answers 503; to try
publishing without GitHub, insert a user, scope, member and token row with
`bunx wrangler d1 execute halo-registry --local --config services/registry/wrangler.jsonc --command "…"`
(the token row stores the sha256 hex of the token).

## Tests

```bash
bun test test/registry-service.test.ts
```

They call the Worker's `fetch(request, env, ctx)` directly with in-memory fakes: D1 over
`bun:sqlite` with the real migration, R2 and the Cache API as Maps, and a local server playing
GitHub (device flow, `/user`) and DNS over HTTPS. `bun run typecheck` covers the Worker through
`tsconfig.tooling.json`; `services/registry/tsconfig.json` is there for editors.

`test/e2e-registry.test.ts` (in the default `bun test`, or alone with `bun run test:e2e`) runs
the real Worker under `wrangler dev --local` on a fresh D1 and R2 state folder, with a fake
GitHub and DoH served by the test, and drives the real `halo` CLI against it: login, scopes,
publish (dependencies first), search, info, add, install, validate, plan, run with mocks, yank,
outdated and update, deprecate, dist-tags, read-only tokens, a racing double publish, and the
HTML pages. It skips, saying why, when wrangler can't start.

Check the bundle without deploying:

```bash
bunx wrangler deploy --dry-run --config services/registry/wrangler.jsonc --outdir /tmp/halo-registry-dry
```

## Deploying (one time, by a maintainer)

Nothing here has been run against Cloudflare. Everything that can run without a network (the bundle, the migrations, publishing the first-party packages, searching and installing them) was run against `wrangler dev --local`; those steps are marked below.

**Before you start**

- A Cloudflare account that has the `halolang.com` zone, and R2 turned on for it (R2 is enabled once per account in the dashboard, before a bucket can be created). The Worker's custom domain (`routes` in `wrangler.jsonc`) can only be attached to a zone in the same account.
- Wrangler signed in: `bunx wrangler login`, or `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the environment. `bunx wrangler whoami` shows which account it will use. Wrangler's documentation lists the token permissions (Workers, D1 and R2 edit, and the zone for the domain).
- A bundle that builds: `bunx wrangler deploy --dry-run --config services/registry/wrangler.jsonc --outdir /tmp/halo-registry-dry` (see above; it lists the bindings and needs no login).

**1. Create the database and bucket**

```bash
bunx wrangler d1 create halo-registry
bunx wrangler r2 bucket create halo-packages
```

**2.** Put the `database_id` that `d1 create` printed into `services/registry/wrangler.jsonc` (replacing the all-zero placeholder) and commit it.

**3.** Create a GitHub OAuth app (GitHub, Settings, Developer settings, OAuth Apps, New): homepage `https://registry.halolang.com`, callback URL `https://registry.halolang.com/` (unused by the device flow, but required), and tick **Enable Device Flow**. It needs no scopes: the registry only reads the public profile to learn the login.

**4.** Set the secrets:

```bash
bunx wrangler secret put GITHUB_CLIENT_ID --config services/registry/wrangler.jsonc
bunx wrangler secret put GITHUB_CLIENT_SECRET --config services/registry/wrangler.jsonc
```

**5.** Apply the migrations and deploy (this is what `bun run registry:deploy` does, every time):

```bash
bunx wrangler d1 migrations apply halo-registry --remote --config services/registry/wrangler.jsonc
bunx wrangler deploy --config services/registry/wrangler.jsonc
```

**6.** DNS: `registry.halolang.com` is a Workers custom domain, so the deploy creates its DNS record and certificate in the `halolang.com` zone. Nothing to add by hand, as long as no other record already uses that name.

**7. Check it answers**

```bash
curl -s https://registry.halolang.com/v1/index.json     # [] until step 8
```

**8. Put the first-party packages in the `@halo` scope**

A fresh registry is empty, and `halo add stripe` means `@halo/stripe`, so until this step every install of a first-party package fails with "No package @halo/stripe". The `@halo` scope is reserved (`RESERVED_SCOPES` in `src/registry/contract.ts`): `halo scope create @halo` is refused with 403, and sign-in never creates it. A maintainer gives it to themselves once, in the database:

```bash
# Sign in once, so the registry has your user (GitHub device flow; from a checkout the registry has to be named):
bun run index.ts login --registry https://registry.halolang.com
bun run index.ts whoami --registry https://registry.halolang.com      # your login

# Create @halo and make that login its owner (the login is lowercase):
bunx wrangler d1 execute halo-registry --remote --config services/registry/wrangler.jsonc --command \
  "INSERT INTO scopes (name, kind, created_at) VALUES ('@halo', 'org', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
   INSERT INTO scope_members (scope_id, user_id, role) SELECT s.id, u.id, 'owner' FROM scopes s, users u WHERE s.name = '@halo' AND u.login = 'your-github-login';"

# Publish each package in registry/src (a checkout's default registry is the bundled one, so name the hosted one):
for dir in registry/src/*/; do bun run index.ts publish "$dir" --registry https://registry.halolang.com; done
```

Then `halo search stripe` and `halo add stripe` in any project work against the hosted registry. (Run against `wrangler dev --local` with a stand-in user and token, the same SQL and publish loop put all seven packages in `@halo`, and `halo search` and `halo add stripe` found and installed them.) When a first-party package gets a new version, bump it in `registry/src/<name>/halo.json`, run `bun registry/build.ts` (the bundled copy that checkouts and the site read), and publish the same folder to the hosted registry.

Later deploys: `bun run registry:deploy`. New schema changes go in a new `migrations/000N_*.sql`; never edit an applied one.

The rate limiter's `namespace_id` (`4801`) only has to be unique within the account; change it if another Worker already uses it.

**Tokens for another registry.** `HALO_TOKEN` only applies to Halo's own registry (`https://registry.halolang.com/`). For a registry you run somewhere else, `halo login --registry <url>` saves a token for that URL, or set `HALO_TOKEN` together with `HALO_TOKEN_REGISTRY=<url>`.
