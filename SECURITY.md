# Security policy

> **Last reviewed:** 2026-12-01
> **Revisit when:** a second maintainer joins (the response targets), the
> canonical repository moves (the reporting link, see
> [`CANONICAL_TRANSITION.md`](CANONICAL_TRANSITION.md)), TerraViz reaches 1.0
> (supported versions), or 12 months pass.

Thank you for looking. This page says how to report a vulnerability in
TerraViz, what happens after you do, and which problems are this project's to
fix and which belong to someone else.

## Reporting a vulnerability

**Report privately through GitHub:
[open a private security advisory](https://github.com/zyra-project/terraviz/security/advisories/new).**
It is the **Report a vulnerability** button on the repository's **Security**
tab. Only you and the maintainers can see the report, and the discussion and
the fix stay in one place.

Please don't put any details in a public issue, pull request, discussion,
commit message or Weblate comment. If you can't use GitHub's form, open a
public issue that says only that you have a security report and need another
way to send it. A maintainer will reply with one. The project has no security
mailbox yet, which is why none is listed here.

A useful report says:

- **What it affects.** The web app, a Pages Function route, the desktop app
  (with its version and OS), the publisher CLI, the setup tool, or a workflow.
- **Where you tested it.** The commit or release, and whether it was your own
  local build, a node you run, or the project's node (see [Testing](#testing)).
- **How to reproduce it.** The steps, and the smallest input that shows it.
- **What an attacker gains**, and what they need first: a publisher account, a
  feed they control, a page the victim visits.
- **Who else knows**, and how you would like to be credited.

Findings from scanners and AI tools are welcome once you have confirmed that
they reproduce and can say what an attacker gains. Unconfirmed output is closed
with a request for that.

## What happens next

TerraViz has one maintainer (see [`GOVERNANCE.md`](GOVERNANCE.md) §Honest
statement of current state). The times below are targets one person can keep.
They are not a service-level agreement.

| Step | Target |
|---|---|
| Acknowledge the report | 5 business days |
| First assessment: confirmed, not reproduced or out of scope, with a severity | 10 business days |
| Progress updates while a fix is in work | At least every 14 days |
| Public disclosure | When the fix ships, or 90 days after the report, whichever comes first, unless we agree a different date with you |

If a step slips past its target, add a comment to the advisory. If that gets no
answer either, open a public issue saying you have an unanswered security
report, with no details. If we learn that an issue is being exploited, we may
disclose sooner, and we will tell you before we do.

A confirmed issue is fixed in the advisory's private fork and released, and
then these are published together:

- **A GitHub Security Advisory** on this repository. We request a CVE through
  GitHub where the issue warrants one, and credit you unless you would rather
  not be named.
- **A [`CHANGELOG.md`](CHANGELOG.md) entry written for node operators.** It
  says what changed, anything an operator must set or redeploy, and whether
  there was past exposure and how to look for it. The entry "Feedback admin
  routes verify the Access token" is the model.
- **A desktop release**, when the desktop app is affected. The app's updater
  offers it.

## Supported versions

TerraViz is pre-1.0 and keeps no maintenance branches. Fixes land on `main`.

| Component | Supported | How a fix reaches you |
|---|---|---|
| Web app, backend and migrations (`src/`, `functions/`, `migrations/`) | `main` | The node's operator merges `main` and redeploys. |
| Desktop app (`src-tauri/`) | The latest published release | The app's updater, or the [Releases](https://github.com/zyra-project/terraviz/releases) page. |
| Publisher CLI and setup tool (`cli/`, `scripts/`) | `main` | Pull and run it again. |

**There is no hosted service that a fix updates for everyone.** Every node runs
the commit its operator last deployed. A Cloudflare Pages deployment keeps
running the code it was built with until it is deleted. That includes old
preview deployments, which read the production database on a node built by
`npm run setup`. A fix on `main` protects a node only once its operator
redeploys and removes old deployments.

**Node operators:** published advisories are listed under **Security →
Advisories** on this repository. Check that list and read the changelog
whenever you upgrade
([`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md#what-else-an-upgrade-can-need)).
Watching the repository's releases (**Watch → Custom → Releases**) catches
desktop fixes.

## Scope

**In scope: the code, configuration and instructions in this repository**, as
built and deployed the way its docs describe.

- The web app and the output page (`src/`), and the headers and routes it ships
  (`public/_headers`, `public/_routes.json`).
- The Pages Functions backend (`functions/`): the publisher API, telemetry
  ingest, the chat and voice proxies, feedback, and the federation and
  `.well-known` routes.
- D1 migrations and the catalog schema.
- The desktop app (`src-tauri/`): its IPC commands and capability files, the
  updater, the keychain, and the local asset protocol.
- The publisher CLI, the setup tool (`npm run setup`) and the GitHub Actions
  workflows (`.github/workflows/`).
- The setup instructions. If following
  [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md) or running `npm run setup`
  leaves a node exposed, that is ours to fix, not the operator's.
- A credential committed to the repository or its history, even one you think
  has been revoked.

Some kinds of report are particular to TerraViz:

- **Publisher authorization.** Using a capability your role does not grant
  (`src/types/publisher-roles.ts`) is a vulnerability, and so is getting past
  the Cloudflare Access token check. So is a cross-origin request that the
  publisher API accepts when it should refuse it. So is a preview token that
  opens more than the one dataset or tour it was minted for, or still works
  after it expires.
- **Untrusted content reaching the page.** Dataset text, tour JSON, blog posts,
  feed items and anything else that a publisher or an outside source supplies
  is untrusted where it is rendered. Script that runs from any of it is a
  vulnerability.
- **Framing the admin portal.** The public app is meant to be embedded, and by
  default any site may frame it, so framing the public app is not a finding.
  The portal under `/publish` allows only same-origin framing
  (`public/_headers`). Framing it from another origin is a finding, and so is
  a stored embedding policy that allows more framing than the operator saved.
- **Telemetry privacy.** Telemetry has invariants it must never break, listed
  in [`docs/ANALYTICS_CONTRIBUTING.md`](docs/ANALYTICS_CONTRIBUTING.md). They
  include no IP addresses, no User-Agent strings, free text hashed, errors
  sanitized, coordinates rounded, and a session id that is never persisted.
  Making an event carry what an invariant forbids is a vulnerability. So is
  making a page report when its address says `telemetry=0`, or when Global
  Privacy Control or the user's Off setting says it must not. Report these
  privately.
- **LLM output crossing a trust boundary.** Under
  [`CONTRIBUTING.md`](CONTRIBUTING.md) §LLM Integrations, outside content an
  LLM reads is data, and model output reaches the world only through a
  validated contract. A prompt injection that gets model output executed,
  published, written somewhere, or into another user's session is in scope.
  Getting Orbit to say something wrong or off-topic is not, so please file an
  ordinary issue for that. Orbit's system prompt is in the source tree, so
  extracting it is not a finding.
- **The desktop app's process boundary.** Web content reaching an IPC command,
  the keychain or the filesystem, or an update that installs without a valid
  signature.
- **Node identity.** Exposure of a node's private signing key, or a way to get
  the node to sign something outside the federation contract
  ([`docs/protocol/README.md`](docs/protocol/README.md#the-federation-feed)).
  The federation feed signs every response it serves, so fetching it is not a
  finding.

### Report these elsewhere

- **A particular node's configuration.** Nodes are run independently by their
  operators, and this project has no access to them and cannot change them. A
  node with no edge Content-Security-Policy, a path that no Access application
  covers, or a forgotten `*.pages.dev` deployment is for that node's operator.
  If the gap comes from our docs or our setup tool, it is ours as well, so
  report it here too.
- **Dependencies and platforms.** MapLibre, hls.js, Three.js, Tauri,
  Cloudflare and the rest have their own reporting channels. If a published
  advisory in a dependency is reachable through TerraViz, report that here
  privately. If it is not reachable, an ordinary issue or a pull request that
  bumps the version is fine.
- **Services TerraViz reads from but this repository does not contain**: NASA
  GIBS, NOAA and other data providers, the video proxy, news feeds.
- **Related projects with their own repositories**: Zyra, Zyra Editor, Depot
  Explorer and the WordPress plugin.

### Not vulnerabilities on their own

- Public data being public: the published catalog and its `/api/v1` reads, the
  federation feed, dataset metadata, the analytics schema, Orbit's system
  prompt.
- Missing headers, version strings or scanner warnings, with no demonstrated
  way to use them.
- Self-XSS, or anything that needs the victim to paste code into their own
  browser console.
- Volumetric denial of service. A single request whose cost is out of all
  proportion to it, or an input that breaks the page for every visitor, is a
  good report.
- Weaknesses that this repository's own docs already record as open. Check the
  relevant plan doc first. A report is still useful if it shows a path or an
  impact the doc does not describe.

## Testing

- **Test against your own copy.** Run the backend with `npm run dev:functions`,
  then set `VITE_DEV_API_TARGET=http://localhost:8788` in `.env.local` before
  you start the app with `npm run dev`
  ([`docs/CATALOG_BACKEND_DEVELOPMENT.md`](docs/CATALOG_BACKEND_DEVELOPMENT.md)).
  **Without that setting, the dev server forwards every `/api` request to the
  project's live node**, so your probes land there instead. A desktop build,
  `npm run dev:desktop` included, calls the live node too unless it was built
  with `VITE_API_ORIGIN` naming your own. `npm run setup` provisions a node on
  your own Cloudflare account ([`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md)).
- **Don't test nodes other people run** without their permission. A node run by
  a U.S. federal agency is covered by that agency's own vulnerability
  disclosure policy, not this one.
- **On the project's own node, `terraviz.zyra-project.org`,** only confirm by
  hand something you have already found elsewhere. Don't run automated
  scanners or load tests, and don't read, change or delete data that isn't
  yours. Stop as soon as the issue is confirmed, and say in the report what you
  did there.
- **No social engineering, phishing or physical access**, and no attacks on
  other people's accounts or devices.

### Good faith

Research done in good faith within these rules is welcome. The project will not
pursue or support legal action over it, and will say so if anyone asks. That
covers this repository and the project's own node only. The project cannot
authorize testing of anything someone else operates.

## If the canonical repository has moved

[`CANONICAL_TRANSITION.md`](CANONICAL_TRANSITION.md) proposes moving canonical
development to `NOAA-GSL/terraviz`, with `zyra-project/terraviz` becoming a
fork of it. Until that happens, report here. Once it has, report to the
canonical repository, and this file will be updated to point there.
