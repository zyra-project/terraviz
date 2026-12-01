# Security policy

> **Last reviewed:** 2026-12-01
> **Revisit when:** a second maintainer joins, the response targets below
> are missed twice running, or a hosting organization asks for reports
> about its nodes to go somewhere else.

TerraViz is the software behind every node that runs it: the web app, the
Cloudflare Pages Functions backend, the GitHub Actions workflows a node
runs, and the desktop app. A vulnerability in it is a vulnerability on every
node, so reports come here, privately, and fixes land here first.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting:
<https://github.com/zyra-project/terraviz/security/advisories/new>, or the
**Report a vulnerability** button on the repository's Security tab.

**Please do not open a public issue, pull request or discussion**, and do
not describe the problem in a commit message. This repository is public, and
so is everything pushed to it, the moment it is pushed.

A useful report says:

- **What is affected:** the file, route or workflow, and the commit you read.
- **Who can reach it:** anyone, a signed-in publisher (and which role), or
  someone holding a particular token, and what else they need.
- **What it gets them**, and how sure you are.
- **How you know:** a reproduction, or the reasoning if you read the code
  rather than ran it.

A working exploit is not required. A reasoned reading of the source is a
report. Please don't try anything against a node you do not operate.

## What happens next

TerraViz has one maintainer ([GOVERNANCE.md](GOVERNANCE.md)), so these are
targets, not guarantees:

| Step | Target |
|---|---|
| Acknowledgement | 5 business days |
| Assessment: confirmed, not reproduced, or out of scope, and why | 14 days |
| Fix for a confirmed issue | Developed in the advisory's private fork. You can be added to review it. |

Disclosure is coordinated:

1. The fix is developed and reviewed privately, by the reporter too if they
   are willing.
2. Operators of the nodes the maintainers know of are told the merge date.
3. The fix is merged to `main`, which every node deploys from. The diff is
   public from that moment, so nodes are asked to update the same day.
4. The advisory is published, crediting the reporter unless they ask
   otherwise. A CVE is requested where the issue warrants one.

If the acknowledgement target passes with no reply, add a comment to your
report. Please don't open a public issue to chase it.

## Supported versions

The node software is rolling. Fixes land on `main`, and a node gets them by
deploying `main` or syncing its fork. Only the current `main` is supported.
The desktop app is supported at its latest release, which its built-in
updater delivers.

## Scope

**In scope:** this repository's code; the Pages Functions under
`functions/`; the workflows under `.github/workflows/`, as a node runs them;
the desktop app under `src-tauri/`; and the default configuration
[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) prescribes.

**Out of scope here:**

- **One node's own configuration**: its Access policy, its edge rules, the
  accounts it has approved. Tell that node's operator.
- **Third-party services a node uses**: Cloudflare, GitHub, the video
  proxy, the NOAA and NASA data hosts. Report to them.
- **The WordPress plugin**, which lives in its own repository and takes
  reports there.

If you are unsure, report here and it will be passed on.

## For node operators

Security fixes flow upstream and reach every node
([GOVERNANCE.md](GOVERNANCE.md#divergence-between-the-canonical-repository-and-downstream-forks)).
Your part:

- **Hear about fixes.** Watch this repository's releases and its published
  security advisories, and deploy `main` (or sync your fork) promptly after
  one is published.
- **Create your first admin deliberately.** On a node with no active admin,
  the first person through sign-in becomes one
  ([docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#phase-11--sign-in-and-become-admin)).
  Sign in yourself before you open the Access policy to anyone else.
- **Treat `GITHUB_DISPATCH_TOKEN` as able to push code.** GitHub grants
  repository dispatch only with Contents: write. Scope the token to your one
  repository, and consider requiring pull requests on your default branch.
- **Rate-limit the public AI endpoints at the edge** if your node runs
  Orbit: `/api/chat/completions` and `/api/voice/*` need no sign-in by
  design, and the app's own limits are per isolate. A Cloudflare WAF
  rate-limiting rule on those paths is enough.

A hosting organization with its own vulnerability disclosure policy may want
reports about its deployments to follow that policy too. Such a node should
say so on its own site.
