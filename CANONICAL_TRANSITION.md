# Canonical Repository and the GSL Node

> **Status: draft for review.** Model A from the 19 November 2026 review of
> how TerraViz updates reach GSL. Nothing below is configured yet unless it
> says so.
>
> **Decided:** `zyra-project/terraviz` stays the canonical repository. The
> transfer to `NOAA-GSL` that earlier versions of this document proposed is
> withdrawn. The git history keeps that proposal.
>
> **Last reviewed:** 2026-12-01
> **Revisit when:** the GSL node goes to production, any open question below
> is answered, the sync or review cadence changes, GSL's fork needs a code
> change that upstream will not take, or 6 months pass.
>
> **Why the file keeps its name.** It answers the question in its title, and
> the answer is now "the canonical repository stays where it is." Keeping the
> name keeps the links into it from [`GOVERNANCE.md`](GOVERNANCE.md),
> [`SECURITY.md`](SECURITY.md) and older permalinks working.

---

## The decision

`zyra-project/terraviz` stays canonical. Development, issues, review, releases
and security reports all stay there.

`NOAA-GSL/terraviz` is GSL's fork. It is already a public fork of
`zyra-project/terraviz`, so it needs no transfer. It relates to upstream the
way every node operator's fork does
([`GOVERNANCE.md`](GOVERNANCE.md) §Downstream forks). GSL runs its node from
that fork through a staging branch and a review gate. That arrangement is
Model A, below.

## What this replaces, and why

The earlier proposal moved canonical development into `NOAA-GSL` and forked
`zyra-project/terraviz` back out of it. It gave three reasons. This is how each
stands under Model A.

**Compliance.** The proposal already said the SHARE IT Act (P.L. 118-187)
does not decide which organization hosts canonical development. It called a
public Apache-2.0 repository, plus an agency-controlled copy, plus a
`code.json` entry in NOAA's inventory, a defensible reading. Model A is that
arrangement: `NOAA-GSL/terraviz` is the agency-controlled copy. What DOC's
implementing policy requires is still unread (open question 6).

**Provenance.** Unchanged. The public history and the Apache-2.0 license
answer where the code came from. Model A adds a record of what GSL accepted:
every change that reaches GSL production arrives by an approved pull request.

**Continuity.** TerraViz has one maintainer. The transfer did not solve that,
and Model A does not either. It does add one thing the transfer did not. A GSL
person reviews every upstream change before it reaches GSL production. That is
a human outside the loop that wrote the change, for GSL's node, though not for
upstream merges ([`GOVERNANCE.md`](GOVERNANCE.md) §Review of AI-assisted
changes).

**What Model A avoids.** Everything the transfer needed and could get wrong:

- reversing the fork network;
- one-way redirects;
- moving outside forks' upstream into a federal organization without asking
  them;
- re-pointing Zenodo;
- choosing an npm scope for the CLI;
- moving the WordPress plugin's default node origin.

Every row of the canonical-status inventory in
[`GOVERNANCE.md`](GOVERNANCE.md) §Transferring canonical status stays where it
is.

## What does not change

- **The license.** Apache-2.0. Contributions made by federal employees in the
  course of official duties are US Government works under 17 U.S.C. § 105 and
  are not subject to domestic copyright. This is stated in
  [`CONTRIBUTING.md`](CONTRIBUTING.md).
- **Attribution.** `CITATION.cff`, the Zenodo concept DOI, `NOTICE` and the
  author list.
- **The contribution path.** DCO sign-off (`git commit -s`), no CLA, and
  outside pull requests welcome, all upstream.
- **Node autonomy.** GSL's node keeps its own catalog, D1, R2 and
  `node_identity`. Upstream has no authority over it, and it has none over
  upstream.

---

## Model A: how updates reach GSL

Upstream changes reach the test site on their own. Production waits for a
person.

| Step | What happens | Who | How |
|---|---|---|---|
| 1 | **A change merges upstream.** Every pull request to `zyra-project/terraviz` needs green CI (type-check, unit tests, CodeQL, visual smoke tests), a DCO sign-off and a maintainer's review. Merges deploy to the reference node, `terraviz.zyra-project.org`, on the upstream maintainer's own Cloudflare account. | Contributors and the upstream maintainer | Checks, then a person |
| 2 | **A scheduled sync merges upstream `main` into the fork's `staging` branch**, and the fork's CI reruns. The one expected conflict, `wrangler.toml`, goes to a person. | GSL's sync workflow | Automatic |
| 3 | **`staging` deploys to `terraviz.test.gsl.noaa.gov`** with its own data stores, so testing never touches production. Catalog migrations run against the staging database first. | Cloudflare Pages | Automatic |
| 4 | **A person reviews the change:** the upstream diff, the release notes in [`CHANGELOG.md`](CHANGELOG.md), CI and security-scan results, and a walk through the test site. | GSL node owner, with ITS | A person |
| 5 | **A pull request from `staging` to `main` is approved and merged.** Branch protection on `main`: no direct pushes, a required approval and required checks. | GSL node owner | A person |
| 6 | **`main` deploys to production.** Catalog migrations apply to the production database just before the deploy. | Cloudflare Pages | Automatic |
| Z | **Zyra schedules publish real-time datasets** through the publisher API with an Access service token, never by writing to the database directly. The fork's `TERRAVIZ_SERVER` secret points the schedules at one node, so they run against staging or production, not both. | The fork's GitHub Actions | Automatic |
| opt | **Fixes go back upstream as pull requests.** ITS writes no code. If the node owner fixes something, sending it upstream keeps the fork from drifting. | GSL node owner | Optional |

**Nothing reaches GSL production until a GSL person approves a pull
request.** Row Z is data, not code: Zyra schedules publish datasets without
passing through the review gate.

**The ongoing cost is review time, not development.** The model needs one
named owner for steps 4 and 5, and an agreed cadence. That is the resourcing
question (open question 1).

### What GSL's fork carries

Upstream `main`, plus GSL's configuration: its Cloudflare IDs in
`wrangler.toml`, and its own workflow files (the sync job and the staging
deploy). **No code changes.** A fork that collects its own code changes gets
more expensive with every sync, which is the case
[`GOVERNANCE.md`](GOVERNANCE.md) §Divergence exists to prevent: configuration,
not code.

### Security fixes

Upstream fixes, security patches included, land in staging on their own at
step 2. They reach GSL production only at step 5. So the speed of a security
fix on GSL's node is set by the review cadence, not by upstream. How fast that
must be is open question 2.

A fix that needs operator action comes with a [`CHANGELOG.md`](CHANGELOG.md)
entry saying what to set or redeploy ([`SECURITY.md`](SECURITY.md)
§What happens next). Step 4 reads it. Old Cloudflare Pages deployments keep
running the code they were built with, so the reviewer also checks that none
outlive the fix.

The sync runs in GSL's own Actions, with GSL's own token, and pulls from a
public repository. No outside organization holds credentials into `NOAA-GSL`.
That is the property the `zyra-project/zyra` relay arrangement lacks, since it
keeps a personal access token with push rights into a federal organization in
an outside organization's secrets. Do not reproduce that arrangement here.

---

## Setting it up

For ITS. The repository is GSL's, in `NOAA-GSL`, and ITS writes no code.
Every release takes the same path.

- **Reuse the existing fork.** `NOAA-GSL/terraviz` is already a fork of
  `zyra-project/terraviz`. Before the first sync, check its `main` for commits
  upstream does not have. Send any worth keeping upstream as pull requests and
  drop the rest, so the first sync starts clean.
- **Separate resources per environment.** Staging needs its own D1, KV, R2,
  Vectorize and Analytics Engine. Upstream's `wrangler.toml` points preview and
  production at one D1 database, so the fork has to change that. The two D1
  bindings, `CATALOG_DB` and `FEEDBACK_DB`, share one physical database.
  Select by binding name, and provision a distinct database per environment.
- **Expect one merge conflict on every sync: `wrangler.toml`.** It holds GSL's
  Cloudflare IDs. Keep GSL's lines and take upstream's other changes
  ([`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md) Phase 3).
- **Keep GSL's automation in GSL's own workflow files.** Upstream's `ci.yml`
  deploys and migrates only on `main`. Put the sync job and the staging deploy
  in files upstream does not have, so syncs never conflict with them.
- **Give the sync job the right token.** It needs a GitHub App token with
  workflows permission, or a PAT with workflow scope. The default
  `GITHUB_TOKEN` cannot push commits that touch workflow files, and its pushes
  do not start other workflows.
- **Recreate environments and secrets.** A fork made with GitHub's Fork button
  starts with Actions off and no secrets. Pick one deploy path, the Pages Git
  integration or an Actions upload, not both
  ([`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md) §5.3).
- **Two environments are two nodes.** Each needs its own `node_identity`,
  provisioned by `terraviz init-node`, or test must be excluded from
  federation. Two hosts signing federation responses with the same Ed25519 key
  is a correctness problem, not a cosmetic one.
- **Public fork or private copy.** A true GitHub fork of a public repository
  has to stay public. If GSL's copy must be private, it becomes a separate
  private repository. The sync job works the same, but CodeQL then needs a
  GitHub Code Security license, and Actions minutes come out of the
  organization's quota (open question 5).
- **One tracker.** Issues and pull requests belong upstream. The fork turns
  Issues off, or sets `blank_issues_enabled: false` in
  `.github/ISSUE_TEMPLATE/config.yml` with a link upstream. Vulnerabilities in
  the code are reported upstream ([`SECURITY.md`](SECURITY.md)). Testing of
  GSL's node itself falls under the disclosure policy that covers NOAA's
  systems, not upstream's.

Questions for GSL ITS before the fork's workflows can run:

| Question | Answer |
|---|---|
| Is the org Actions policy an allowlist? Which third-party actions are permitted? | |
| Are `actions/checkout@v4` and `actions/setup-node@v4` permitted? | |
| Can the fork hold a GitHub App token or PAT for the sync job (workflows permission) and for `repository_dispatch` (Contents: Read and write)? | |
| Can the fork pull from `ghcr.io/noaa-gsl/*` for `zyra-run.yml`? | |
| Are self-hosted runners required, or is `ubuntu-22.04` available? | |
| Can Cloudflare Pages and Access secrets live in repo or environment secrets? | |
| Is Dependabot, secret scanning or code scanning mandatory, and does any of it block merges? | |

### What runs where on NOAA's Cloudflare account

The last column is the recommended setup for this model, not what exists
today. One service runs outside Cloudflare: NASA GIBS imagery tiles load
straight into the visitor's browser.

| Service | Binding | What TerraViz uses it for | Staging and production |
|---|---|---|---|
| Pages and Pages Functions | none | The web app, plus its `/api` routes: catalog, Orbit chat and the publisher API | Staging deploys from `staging`, production from `main` |
| D1 | `CATALOG_DB`, `FEEDBACK_DB` | Catalog, tours, publishers, audit log and workflow schedules; the feedback form. Both bindings share one physical database. | Separate databases; migrations run on staging first |
| KV | `CATALOG_KV`, `TELEMETRY_KILL_SWITCH` | Catalog snapshot cache; the switch that turns analytics off without a redeploy | Separate namespaces |
| R2 | `CATALOG_R2` | Thumbnails, legends, captions, tour files and video renditions | Separate buckets |
| Vectorize | `CATALOG_VECTORIZE` | Semantic dataset search | Separate indexes |
| Workers AI | `AI` | Orbit chat (the default provider) and search embeddings | Shared account service; nothing stored |
| Analytics Engine | `ANALYTICS` | Usage telemetry under the privacy rules: no IP or User-Agent storage, locations rounded | Separate datasets, so test traffic stays out of production numbers |
| Access (Zero Trust) | `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | Sign-in for `/publish`, and the service token the CLI and Zyra runs use | One Access application per hostname |
| DNS, CDN and WAF | zone | TLS, caching, and bot and rate-limit rules on `gsl.noaa.gov` | Shared zone; rules can target each hostname |

---

## Gates before GSL production

Two gates, carried over from the earlier proposal because they describe GSL's
node rather than where the canonical repository lives. Both must be green
before production is declared live.

### Separate test and production environments

| Environment | Branch | Hostname | Access |
|---|---|---|---|
| Test | `staging` | `terraviz.test.gsl.noaa.gov` (existing) | Internal, behind Cloudflare Access |
| Production | `main` | `gsl.noaa.gov/terraviz` (planned) or its own subdomain | Public |

This is a gate rather than a follow-up because retrofitting environment
separation onto a live public node means downtime and a data migration. The
promotion path has to exist before there is anything to promote.

**Hostname shape** is open question 4, and the two options are not
equivalent:

| Option | What it takes | Trade-off |
|---|---|---|
| A subdomain, such as `terraviz.gsl.noaa.gov` | A DNS record on the GSL zone, and a custom domain on the Pages project | A separate origin, which is how the app is built today. The WordPress embed needs `frame-ancestors`. |
| `gsl.noaa.gov/terraviz` | A Worker route or reverse proxy on the main GSL zone, plus base-path support in the app | Same origin as the WordPress site, so the embed needs no CSP work. But the app serves `/dataset/…`, `/publish/…` and `/api/v1/…` from the root today, with no path prefix. Base-path support is upstream work that would need scoping before this can be committed to. |

**This gate interacts with the embed gate.** If test is behind Access, the
WordPress embed cannot be validated there. Decide explicitly: either embed
validation happens against production, or the embed path is exempted from
Access on test.

- [ ] `staging` branch exists with branch protection; promotion path to `main` documented
- [ ] Test and production have **separate** D1, R2, KV, Vectorize and Analytics Engine resources
- [ ] Bindings confirmed per environment, not shared
- [ ] Distinct `node_identity` per environment, or test excluded from federation
- [ ] The production hostname (open question 4) resolves and serves
- [ ] Cloudflare Access on test only; production unauthenticated
- [ ] A write on test is confirmed absent from the production catalog
- [ ] Deploys route by ref: `staging` to test, `main` to production
- [ ] `TERRAVIZ_SERVER` names the node the Zyra schedules should publish to (open question 3)

### The GSL node embeds in the GSL WordPress site

The embed is the GSL-visible deliverable, and it depends on edge configuration
that does not travel with the code. The repository ships no
Content-Security-Policy for the public app; its only one is
`frame-ancestors 'self'` on the `/publish` portal, from `public/_headers`.
Without a policy that admits the GSL WordPress origin, every block renders its
server-side fallback and the globe never loads. It fails quietly, which is why
it is a checked box rather than an assumption.

**Access collides with the embed.** If the GSL production node is placed
behind Cloudflare Access, the iframe renders a sign-in page instead of the
globe. "Restrict to NOAA-internal access" and "embed in the GSL website"
cannot both be true.

**Plugin configuration.** The WordPress plugin's node origin defaults to the
reference node, `terraviz.zyra-project.org`, and stays that way under Model A.
A GSL install left on the default embeds upstream's node, not GSL's. Point
`Settings → Terraviz` at the GSL node explicitly.

- [ ] Embedding allowed for the GSL WordPress origin. The node's default (**Settings → Node profile**, Embedding card: **Any site can embed**) already allows it. To restrict embedding to that site, choose **Only sites I list** and add its `https://` origin. An edge CSP with `frame-ancestors` also works, on paths outside `/publish`. A Transform Rule that *Sets* a CSP on `/publish` replaces the portal's `frame-ancestors 'self'`, and then the WordPress origin can frame the admin portal: use Add, or exclude `/publish` and `/publish/*`
- [ ] The Embedding card's **What this node sends now** readout shows no `X-Frame-Options` warning. (With the edge-CSP route above it will always report another `frame-ancestors` policy; that one is expected.)
- [ ] No `X-Frame-Options: DENY` or `SAMEORIGIN` on the public app's paths from `_headers`, Cloudflare, or a NOAA security baseline. `_headers` sends `SAMEORIGIN` on `/publish` and `/publish/*` deliberately; leave those
- [ ] Node **not** behind Cloudflare Access, or the embed path explicitly exempted
- [ ] Node serves `/schema/v1/*.schema.json` (the plugin generates its PHP wire types from it)
- [ ] Embed URL grammar `v1` resolves at the GSL origin
- [ ] Plugin `Settings → Terraviz` node origin points at the GSL node, not the default reference node
- [ ] Plugin "test connection" probe passes from the GSL WordPress host
- [ ] GSL WordPress host egress reaches the node (blocks server-render their fallback from the public read API in PHP)
- [ ] `iframe allow="fullscreen"` present, fullscreen toggle appears and works
- [ ] `Dataset`, `Tour` and `Catalog` blocks all render live on a real GSL page
- [ ] If publishing is enabled: R2 CORS allows the GSL WordPress origin (browser uploads go directly to presigned URLs), and a service token is minted against the GSL node

---

## Open questions

1. **Who owns steps 4 and 5?** The dedicated resource discussed on
   19 November 2026. ______________________
2. **How often does the sync run, and how fast must a security fix reach
   GSL production?** ______________________
3. **Which environment do the Zyra schedules publish to?** ________________
4. **Is production `gsl.noaa.gov/terraviz` or its own subdomain?** The path
   form needs base-path support upstream does not have. ________________
5. **Public fork, or a separate private repository?** A true fork cannot be
   made private, and a private copy needs a Code Security license for CodeQL.
   ______________________
6. **What does DOC's implementing CIO policy for the SHARE IT Act and M-16-21
   require?** Specifically, whether an agency-controlled fork plus a
   `code.json` entry satisfies it. Peer agencies read the requirement as
   "stored in accessible repositories, public and private," which a fork
   satisfies. Until DOC's policy is read, compliance is an open question and
   not a reason. ______________________
7. **Ethics office position** on § 105 and on continued operation of the
   `zyra-project` organization, which now hosts the canonical repository
   indefinitely rather than until a transfer. ______________________
8. **Does GSL ITS require a security review of the fork before production,**
   and what is its scope and duration? ______________________

Three questions from the earlier proposal do not depend on where the
canonical repository lives, so they are tracked elsewhere:

- the second maintainer, in [`MAINTAINERS.md`](MAINTAINERS.md);
- the name, in [`GOVERNANCE.md`](GOVERNANCE.md) §Name and marks;
- review of AI-assisted changes, in [`GOVERNANCE.md`](GOVERNANCE.md)
  §Review of AI-assisted changes.

---

## Sign-off

| Role | Name | Date | Notes |
|---|---|---|---|
| Upstream technical lead | Eric Hackathorn | | |
| GSL node owner (steps 4 and 5) | | | |
| GSL supervisor | | | |
| GSL ITS | | | |

*This document is not an agreement until this block is complete. If a gate
cannot be met, record why here rather than dropping it.*
