# Security policy

> **Last reviewed:** 2026-12-01
> **Revisit when:** a second maintainer joins, the response targets below
> are missed twice running, a hosting organization asks for reports about
> its nodes to go somewhere else, or the canonical repository moves to
> `NOAA-GSL/terraviz` ([CANONICAL_TRANSITION.md](CANONICAL_TRANSITION.md)):
> the reporting URL moves with it.

TerraViz is the software behind every node that runs it: the web app, the
Cloudflare Pages Functions backend, the GitHub Actions workflows a node runs,
the publisher CLI, and the desktop app. A vulnerability in it can be a
vulnerability on every node that uses that part, so reports come here,
privately, and fixes land here first.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting:
<https://github.com/zyra-project/terraviz/security/advisories/new>, or the
**Report a vulnerability** button on the repository's Security tab.

**Please do not open a public issue, pull request or discussion**, and do
not describe the problem in a commit message. This repository is public, and
so is everything pushed to it, the moment it is pushed.

Reports are visible only to people with admin access to this repository,
and today that is one person. If they are away, nobody else sees your
report. Reporting needs a GitHub account; there is no email channel.

A useful report says:

- **What is affected:** the file, route or workflow, and the commit you read.
- **Who can reach it:** anyone, a signed-in publisher (and which role), or
  someone holding a particular token, and what else they need.
- **What it gets them**, and how sure you are.
- **How you know:** a reproduction, or the reasoning if you read the code
  rather than ran it.

A working exploit is not required. A reasoned reading of the source is a
report. Please don't try anything against a node you do not operate. Phase 1
of [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) runs the backend on your own
machine, and good-faith research there, reported here, is welcome. The
maintainer cannot speak for any node's operator.

## What happens next

TerraViz has one maintainer
([GOVERNANCE.md](GOVERNANCE.md#honest-statement-of-current-state)), so these
are targets, not guarantees:

| Step | Target |
|---|---|
| Acknowledgement | 5 business days from your report |
| Assessment: confirmed, not reproduced, or out of scope, and why | 14 days from your report |
| Fix for a confirmed issue | No fixed target; the assessment says when to expect one. It is developed in the advisory's private fork, where you can be added to review it. |

CI does not run in that private fork, so the full test suite is run locally
before the fix is merged.

Please keep the details private until the advisory is published, or for 90
days from your report if that comes first. If a fix needs longer, the
maintainer will say so before then and agree a date with you.

Disclosure is coordinated:

1. The maintainer develops the fix privately and invites the reporter to
   review it.
2. Operators the maintainer can reach privately are told the merge date.
   There is no list of nodes
   ([GOVERNANCE.md](GOVERNANCE.md#downstream-forks)), so this reaches only
   operators already known.
3. On one day, the fix is merged to `main`, the advisory is published, and
   [CHANGELOG.md](CHANGELOG.md) says what operators must do. The diff is
   public from the merge, so every node should sync and redeploy that day.
4. The reporter is credited unless they ask otherwise. A CVE is requested
   where the issue warrants one.

If the acknowledgement target passes with no reply, add a comment to your
report. Please don't open a public issue to chase it.

## Supported versions

The node software is rolling. Fixes land on `main`, and a node gets them when
its operator syncs their fork and redeploys. Only the current `main` is
supported.

The desktop app is supported at its latest published release, which its
built-in updater delivers. A fix to the desktop app reaches it only in a new
release, so a confirmed issue there is a reason to cut one. A fork's own
desktop build updates from that fork's releases.

## Scope

**In scope:** everything in this repository, including the Pages Functions,
the workflows as a node runs them, the desktop app and the publisher CLI.
Also the default configuration [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md)
prescribes.

**Also report here:** the project's own node, `terraviz.zyra-project.org`,
which the maintainer runs, and the video and caption proxy
(`video-proxy.zyra-project.org`), which is the project's own though its code
is not in this repository.

**Out of scope here:**

- **One node's own configuration**: its Access policy, its edge rules, the
  accounts it has approved. Tell that node's operator: its
  `/.well-known/terraviz.json` names a `contact`, and an `abuse_contact` where
  one is set.
- **Third-party services a node uses**: Cloudflare, GitHub, the NOAA and NASA
  data hosts. Report to them.

If you are unsure, report here and it will be passed on. That includes the
WordPress plugin, which lives in its own repository.

**By design, not a vulnerability:** Orbit's chat and voice endpoints
(`/api/chat/completions`, `/api/voice/*`) need no sign-in, because public
visitors use them, and their built-in rate limits are per isolate. The
operator section below says how to bound them.

## For node operators

Security fixes flow upstream
([GOVERNANCE.md](GOVERNANCE.md#divergence-between-the-canonical-repository-and-downstream-forks)),
but reach your node only when you act. Your part:

- **Hear about fixes.** A fix reaches your node only when you sync your fork
  and redeploy
  ([docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#updating-an-existing-node)).
  Each security fix gets a [CHANGELOG.md](CHANGELOG.md) entry saying what you
  must do, and an advisory on this repository's Security tab. GitHub Releases
  are the desktop app's, not the node's.
- **Create your first admin deliberately.** On a node with no active admin,
  the first person your Access policy admits who opens `/publish` becomes
  admin ([docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#phase-11--sign-in-and-become-admin)).
  Sign in as soon as the node is deployed, then check **/publish/users**
  lists no one else. To close the gap entirely, start the Access policy as
  your own address and widen it after you have signed in.
- **Treat `GITHUB_DISPATCH_TOKEN` as able to deploy code to your node.**
  Repository dispatch needs Contents: write, which also lets the token push.
  Use a fine-grained token on your one repository; a classic `repo` token
  reaches every repository you can push to. A push to your default branch
  deploys. With the Git integration, a push to any other branch builds a
  preview, and the guide gives previews production's bindings and secrets.
  So protect the default branch with no bypass for administrators, and in
  Pages → Settings → Builds → Branch control, limit preview builds to
  branches you name, or turn them off.
- **Bound the public AI endpoints.** Orbit is on unless you turn it off under
  Features at **/publish/node-profile**, and its endpoints need no sign-in, so
  anyone can spend your Workers AI allowance through them. A Cloudflare WAF
  rate-limiting rule on `/api/chat/completions` and `/api/voice/*` limits any
  one source across Cloudflare's network. A ceiling on total spend needs more:
  AI Gateway's rate limiting, or billing notifications. The app's own limits
  count an IPv6 /64 or an IPv4 address as one caller, so kiosks sharing one
  address share one allowance. If you don't use Orbit, turning it off closes
  both.

A hosting organization with its own vulnerability disclosure policy may want
reports about its deployments to follow it. Such a node should say so in a
`/.well-known/security.txt` on its own site.
