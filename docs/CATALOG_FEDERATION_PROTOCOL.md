# Catalog Federation Protocol

The wire protocol two Terraviz nodes use to discover each other,
subscribe, and synchronise catalogs. Companion to
[`CATALOG_BACKEND_PLAN.md`](CATALOG_BACKEND_PLAN.md);
schema referenced from
[`CATALOG_DATA_MODEL.md`](CATALOG_DATA_MODEL.md).

> **Superseded in part (metadata Phase 5).** The handshake, HMAC shared
> secret, request signing, signed Catalog responses, per-row digests,
> key rotation and version negotiation proposed below are not built.
> What is implemented is an
> open feed of public and federated rows, each page signed with the node's Ed25519
> key and pulled by a subscriber that pinned that key out of band —
> see [`protocol/README.md`](protocol/README.md) §The federation feed
> and [`metadata/PHASE5_IMPLEMENTATION.md`](metadata/PHASE5_IMPLEMENTATION.md).
> Read those designs here as deferred proposals, not the protocol.
> §Sync protocol and §Failure modes are superseded too: the implemented
> sync is a full sync with a settle window and a guarded, deferred
> sweep, a hidden or deleted row leaves no tombstone, and per-peer quotas
> are deferred. The README is the reference for all three.
> The feed's v1 key id is the node id; rotation changes node
> identity, and which version marker that moves is decided when it is
> proposed (`docs/protocol/README.md` §Versioning).
> The implementation remains a draft pending the PR's governance and
> deployment gates, not a claim that federation has been enabled.

A node is **discoverable** if it serves a `/.well-known/terraviz.json`
document. A node is **subscribable** if it accepts handshakes at
`/api/v1/federation/handshake`. Subscriptions are explicit, named,
and persisted; there is no implicit fan-out. A node operator adds
or removes peers from the publisher portal.

## The well-known document

```jsonc
{
  "node_id": "01HW...",
  "display_name": "NOAA SOS",
  "base_url": "https://sos.noaa.example",
  "public_key": "ed25519:...",
  "schema_versions_supported": [1],
  "endpoints": {
    "catalog":   "/api/v1/catalog",
    "feed":      "/api/v1/federation/feed",
    "handshake": "/api/v1/federation/handshake"
  },
  "policy": {
    "open_subscription": false,
    "auto_approve": false,
    "max_request_rate_per_minute": 600
  },
  "contact": "ops@noaa.example",
  "abuse_contact": "abuse@noaa.example"
}
```

`open_subscription: false` means handshakes go to "pending" and an
operator approves them via the publisher portal. `auto_approve` is
the soft default for friendly networks (e.g., a constellation of
science museums that trust each other); flipping it on is one
checkbox in the portal. `abuse_contact` is required — deployments
without one do not federate.

## Subscription handshake

Out-of-band exchange of base URLs is fine — it's a low-stakes
operation. Cryptographic identity is inline:

```
Subscriber A                                Publisher B
     │  GET https://B/.well-known/terraviz.json
     ├─────────────────────────────────────────────►
     │                                              │ returns identity + public key
     │◄─────────────────────────────────────────────┤
     │                                              │
     │  POST /api/v1/federation/handshake           │
     │  Body: { base_url, display_name,             │
     │          public_key, webhook_url? }          │
     │  Signed: HMAC-SHA256 with bootstrap secret   │
     │          (out-of-band shared one-time code)  │
     ├─────────────────────────────────────────────►│
     │                                              │ inserts federation_subscribers row,
     │                                              │ status=pending; signs response
     │◄─────────────────────────────────────────────┤
     │  { subscription_id, status: "pending",       │
     │    shared_secret: "<HMAC base64>",           │
     │    node_identity: { ... } }                  │
     │                                              │
     │  ── operator clicks Approve in B's portal ──│
     │                                              │
     │  GET /api/v1/federation/feed                 │
     │  X-Terraviz-Signature: HMAC over request    │
     ├─────────────────────────────────────────────►│
     │                                              │
```

The bootstrap secret is a one-time code the subscribing operator
pastes into a form during the handshake; after that, the
server-issued `shared_secret` is used for all future requests. This
keeps the protocol self-contained — no external CA, no separate
identity service.

`webhook_url` is optional. If the subscriber provides one, the
publisher will POST a small nudge payload to it whenever a new
catalog event lands (publish / retract / grant change), so the
subscriber can pull sooner than its scheduled cadence. If the
field is omitted, the subscriber relies entirely on its own
periodic pull. Webhooks supplement the pull model rather than
replacing it — a subscriber that misses a webhook (network blip,
worker restart) recovers on its next scheduled sync.

## Sync protocol

Pull-based, cursor-driven. The subscriber does:

1. `GET /api/v1/federation/feed?since={cursor}` (signed).
2. Verify the response signature against the pinned peer public key.
3. For each dataset / tour in the response, upsert into
   `federated_datasets` / `federated_tours` keyed by
   `(peer_id, remote_id)`.
4. For each tombstone, delete or mark expired.
5. Save the new cursor.

Cadence is **subscriber-controlled**: each subscriber's operator
sets a per-peer pull interval (default 15 minutes via Cloudflare
Cron, stored as `federation_peers.sync_interval_minutes`). The
publisher does not enforce a minimum cadence — polite-pull is
the contract — but a publisher can rate-limit a peer that
exceeds reasonable bounds, surfacing the violation in the audit
log.

Two complementary nudge mechanisms exist:

- **Inbound webhook on the subscriber.** If the subscriber
  registered a `webhook_url` at handshake time, the publisher
  POSTs `https://<subscriber>/api/v1/federation/webhook` whenever
  it has news; the subscriber enqueues a Queue message and the
  worker drains it (which then triggers an immediate pull). This
  is the path that lets a subscriber set a long pull cadence
  (e.g., "pull every 6 hours") and still see urgent updates
  promptly.
- **Outbound nudge from a manually-triggered subscriber.** A
  subscriber operator can hit "Sync now" in their portal to
  bypass the schedule for one cycle.

A Durable Object per peer (Phase 4+) can replace the cron + queue
combo with a single coordinator that owns cursor + retry timer +
circuit breaker. Phase 4 starts with cron because it's simpler;
move to DOs only if we hit coordination problems.

## Catalog signing

Every federation response is signed:

```
Signature-Input: ed25519, key_id="<node_id>", timestamp=...
Body: { schema_version, generated_at, datasets: [...], tombstones: [...] }
Signature: <Ed25519 over canonicalized body + headers>
```

Subscribers verify on every fetch. A failed signature halts that
sync and surfaces an alert in the publisher portal. Pinning happens
at handshake — a peer that rotates its key has to either advertise
the new key in the well-known doc with a grace overlap or the
subscriber has to re-handshake.

The signature only protects the catalog row; verifying that the
*bytes* a subscriber later mirrors actually match what the row
claims is a separate concern, handled by content digests
described in
[`CATALOG_ASSETS_PIPELINE.md`](CATALOG_ASSETS_PIPELINE.md) →
"Asset integrity & verification". Every signed row carries a
`content_digest` claim that subscribers verify once at the
mirror-cache boundary.

## Merging into the browse UI

`browseUI.ts` today renders `state.datasets`. With federation, the
state becomes:

```ts
state.datasets = [
  ...localDatasets,        // origin_node === this node
  ...federatedDatasets,    // origin_node !== this node, fetched from peers
];
```

UI affordances:

- An origin badge on each card (own node logo / peer name + favicon).
- A peer filter chip: "All sources / This node / Peer X / Peer Y".
- Federated datasets that are unreachable (peer down, signature
  failure) are dimmed and labelled "temporarily unavailable" rather
  than removed, so a flapping peer doesn't blink datasets in and out.

## Tours that span peers

A tour can `loadDataset` on a federated dataset (id like
`peer:<peer_id>:<remote_id>`). The tour engine resolves the id via
the local federated cache, then calls the peer's
`/api/v1/federation/feed/manifest/{id}` to get a playback URL,
*not* the local node's. Data stays at home; the subscriber just
points its player at the peer's signed URL.

## Image-sequence frames across peers

Image-sequence rows (Phase 3pf ingest → Phase 3pg exposure) ride
the existing feed protocol unchanged. The `WireDataset.frames`
envelope is part of the dataset payload, so a subscriber sees
the count + URL template + frames-digest as soon as it pulls the
parent row:

```json
{
  "id": "01HX...",
  "title": "Daily SST Anomaly",
  "format": "video/mp4",
  "dataLink": "/api/v1/datasets/01HX.../manifest",
  "startTime": "2026-05-16T00:00:00Z",
  "period": "PT1H",
  "frames": {
    "count": 24,
    "urlTemplate": "https://peer.example/uploads/.../frames/{index}.png",
    "framesDigest": "sha256:..."
  }
}
```

`urlTemplate` resolves to the **origin node's** public R2 surface —
data stays at home, same policy the HLS bundle uses. A subscriber
that wants to address individual frames hits the origin's
`/api/v1/datasets/{remote_id}/frames` and
`/api/v1/datasets/{remote_id}/frames/{index}` endpoints directly,
identifying the origin via the `peer:<peer_id>:<remote_id>` id
shape the rest of the federation surface uses.

What a subscriber typically does with sequence rows:

- **Browse / search.** No change — the row appears in the feed,
  the SPA renders the same date scrubber, search supports
  `?time_range=ISO/ISO` against the peer's locally-cached `start_time`
  + `period` + `frame_count` without round-tripping to the origin.
- **Per-frame fetch.** A peer that wants offline copies or a
  bulk export pipes
  `terraviz --server=https://peer.example frames list <remote_id>`
  through `jq -r '.frames[].url' | xargs curl -O`. The
  `framesDigest` (sha256 of the canonical source-filenames blob)
  lets the subscriber detect re-uploads without comparing every
  per-frame URL.
- **Orbit `<<LOAD_FRAME:...>>`** markers work the same way across
  federation: the LLM emits the canonical id (the local
  `peer:<peer_id>:<remote_id>` shape), and the client routes to
  the origin's public `/frames/{index}` redirect for the actual
  bytes.

There is no separate signed `/frames` feed. The frames surface
inherits the parent dataset's visibility — a `restricted` row
that travels via the signed manifest path stays restricted at
the origin's `/frames` endpoint too, and presigned-prefix
support for restricted-row frames is a follow-on once the rest
of the restricted-visibility plumbing lands. Public sequence
rows are addressable by any subscriber without further
coordination.

A subscriber's local Vectorize index treats the `frames`
envelope the same as the rest of the row — no separate per-frame
indexing. The structured `?time_range=ISO/ISO` filter on the
search endpoint operates against `start_time + period × frame_count`
locally without re-querying the origin.

## License & attribution propagation

A dataset's license follows it across federation. The
`federated_datasets.payload_json` cache stores the full Dataset
including `license_spdx`, `license_url`, `license_statement`,
`attribution_text`, `rights_holder`, `doi`, and `citation_text`.
A subscriber:

- Renders the attribution next to the dataset in browse cards,
  the info panel, and any tour playback view (no exceptions —
  this is what makes the system safe to use for CC-BY content).
- Refuses to display datasets without a license declaration when
  the operator's policy is "require licenses" (a federation
  setting). Default policy is "permissive" — show with an
  "unspecified license" warning — to ease migration.
- Surfaces `license_spdx` and `attribution_text` in the embed
  snippet and citation export so attribution survives the dataset
  leaving the application.

Per-peer policy (`federation_peers.policy`) extends with
`require_license` and `allowed_license_spdx` (allowlist of
acceptable SPDX IDs). A peer publishing CC-BY content can subscribe
to peers that publish public-domain content without inheriting
license-incompatibility headaches.

For datasets without an SPDX-listed license (most U.S. government
work — "U.S. Government Work" isn't an SPDX identifier),
`license_statement` carries the human-readable terms and
`license_spdx` is null. The frontend treats null SPDX as "see
license_statement" and shows the statement verbatim.

## Data notices across peers

A dataset may carry an operator's **data notice** (`dataNotice`:
`{ text, label?, lang?, icon? }`), such as "for research purposes
only, not for operational decision making"
([`DATA_DISCLAIMER_PLAN.md`](DATA_DISCLAIMER_PLAN.md); the field, its
bounds and its resolution rule are in
[`CATALOG_DATA_MODEL.md`](CATALOG_DATA_MODEL.md#data-notices)). It
travels like the licence: inline in the record, resolved by the origin
from its own notice library, and stored with the rest of the row in
`federated_datasets.payload_json`, so a subscriber needs no table or
migration to keep it.

- **It follows the dataset, not the node showing it.** A subscriber
  shows a peer's notice, attributed to that peer, in its words and
  language, wherever it shows the row, and never puts its own notice
  in place of a peer's. A node's default notice applies only to its
  own datasets.
- **Absence claims nothing.** A record without `dataNotice` says the
  origin attached no notice, not that the data is fit for any use.
- **A rewording reaches peers through `updated_at`.** When an origin
  rewords a notice, assigns one, or changes what its undecided
  datasets show, it moves the `updated_at` of every row whose resolved
  notice changed, so the feed sends those rows again past each
  subscriber's cursor (§Sync protocol). A pull that changes only
  `dataNotice` on many rows is that, not a mass edit.
- **An unknown `icon` is ignored, not refused.** It is an open string,
  and a reader that does not know a value draws the default and still
  shows the notice ([`protocol/README.md`](protocol/README.md)
  §Design choices).
- **A peer's notice is not held to this node's bounds.** They are the
  producer's and may widen, so a subscriber shows a longer notice
  whole, reads a `label` or `lang` it cannot use as absent (its own
  heading; language unknown), removes forbidden characters, and drops
  the notice only when no `text` remains
  ([`protocol/CHANGELOG.md`](protocol/CHANGELOG.md)).

## Failure modes the protocol has to survive

| Failure | Behaviour |
|---|---|
| Peer offline | Sync fails, last-good `federated_datasets` rows remain, UI dims items, operator alert via audit log + (optionally) Slack webhook. |
| Peer rotates key without overlap | All future syncs fail signature check. Operator re-handshakes from the portal. |
| Peer revokes a grant | On next sync, the previously-visible item disappears and a tombstone arrives. UI shows it as "unavailable" until the local cache evicts. |
| Schema drift (peer ships v2) | Subscriber skips rows whose `schemaVersion` is higher than it reads, logs once per sync, and keeps its copy of each as for a held row ([`docs/protocol/README.md`](protocol/README.md) §Versioning). |
| Hostile peer floods with bogus datasets | Per-peer item-count cap (configurable, default 10k). Beyond it, syncs degrade to error and require operator unblock. |
| Subscriber's clock is skewed | Signed timestamps + 5-minute window; persistent failure surfaces a "check your clock" alert. |
| Peer retracts a dataset after publishing | Tombstone delivered next sync; subscriber removes it. The window where a stale subscriber still has the metadata is bounded by sync cadence. |
| Subscriber count exceeds the cron-only ceiling | The Cloudflare Cron Trigger CPU budget caps how many peers a single node can sync per cycle; the working assumption is **≤ 20 peers** at the default 15-minute cadence. Exceeding it surfaces as cron timeouts in the audit log; remediation is either lengthen the cadence (per-peer config) or move that peer to webhook-driven sync. The hard limit is empirical and should be measured against a realistic peer mix before being treated as a fixed number. |

## Why not ActivityPub / Atom / OAI-PMH?

We considered all three:

- **ActivityPub** is overkill — the inbox/outbox model is built
  around social posts and assumes an identity layer (Webfinger) we
  don't need.
- **Atom / RSS** has no signature story and no good cursor model
  for "deletes since."
- **OAI-PMH** is the closest fit conceptually (verbs like
  `ListRecords` with a resumption token), but it's XML-only, has no
  signed payloads, and the auth story is nonexistent.

A small JSON-over-HTTP protocol with Ed25519 signatures and HMAC
auth is the smallest thing that handles the requirements and stays
within the Cloudflare runtime without a third-party dependency.

## Peer discovery

Pairwise out-of-band URL exchange works for the first dozen peers
and stops working past that. The protocol grows two optional
discovery layers — an opt-in directory and a manifest of "peers I
already trust" — without making either mandatory.

### The opt-in directory

A directory is itself a Terraviz node (or a tiny standalone
service that speaks the same protocol) whose only job is to list
member nodes. A node opts in by:

1. Registering its `base_url` and well-known doc with the
   directory operator.
2. Receiving a directory entry in the directory's
   `/api/v1/directory` listing:
   ```jsonc
   {
     "directory_version": 1,
     "name": "SOS Network Directory",
     "operator": "...",
     "members": [
       {
         "node_id": "01HW...",
         "display_name": "NOAA SOS",
         "base_url": "https://sos.noaa.example",
         "tags": ["earth-observation", "education"],
         "joined_at": "2026-04-01T..."
       },
       ...
     ]
   }
   ```
3. Other nodes browsing the directory can subscribe to any
   member through the normal handshake flow.

The directory is a *discovery* tool, not an *authority*. Listing
in a directory does not auto-grant subscriptions, does not
verify identities, and does not propagate revocations. A
directory operator that goes rogue can mislead browsers but can
not actually subscribe anyone to anyone.

Multiple directories can exist; nodes can be listed in many or
none. A registry is "approval by the operator who runs it" —
nothing more. The plan does not propose running an official
directory; that's an ecosystem decision.

### Peer-of-peer browsing

Any active peer's catalog is, by virtue of federation, a list of
nodes that peer trusts. A subscriber can present these to its
operator as suggested next subscriptions:

```
GET /api/v1/federation/feed → returns datasets …
                              each dataset.origin_node points
                              at a base_url the peer trusts
```

The publisher portal's "suggested peers" panel deduplicates
across all current peers, sorts by appearance frequency, and
surfaces the top candidates as one-click handshake targets. This
gives the network organic discovery without any central registry.

### What peer discovery deliberately does not solve

- **Identity verification.** Two nodes claiming the same
  `display_name` or even the same `base_url` (DNS hijack) are not
  distinguished. The handshake's public-key pin is the only
  identity guarantee, and it's pinned at first-handshake time.
- **Search.** The directory lists nodes; finding a *dataset*
  across the network is a separate problem (federate first, then
  search locally, until catalog volume forces a real cross-node
  search index).
- **Reputation.** No upvotes, no scores, no "verified" badges. A
  node operator vouching for a peer is the human-judgement layer.

## Protocol versioning

The protocol is going to change. The plan accepts this and
specifies how change propagates without coordinated upgrades.

### Version numbers in three places

| Field | What it means | Bumped when |
|---|---|---|
| URL prefix `/api/v1/...` | Major protocol version. New URL prefix means none of the old shapes apply. | A change to routes or envelopes that a peer pinned to the old prefix could not be served at all. A body that changes with it bumps `schema_version` too. |
| `schema_version` in payload, `schemaVersion` on each record | Content shape of `Dataset` / `Tour`: a record's is the version needed to read it correctly, the envelope's the highest record version it carries (1 with none). JSON Schemas are published at `/schema/vN/`. | A change older subscribers can ignore without misreading anything = no bump. Changing semantics, removing or retyping a field, a field that changes how another is read, or a value added to a closed `enum` = bump of the records it touches. |
| `protocol_capabilities[]` in well-known | Optional features (e.g., `webhook-push`, `tile-resolution`, `vectorize-search`). | A peer advertises a new capability; subscribers opt in. |

### Negotiation

The well-known document advertises:

```jsonc
{
  ...
  "protocol_versions_supported": ["v1"],
  "schema_versions_supported": [1, 2],
  "capabilities": ["webhook-push", "tile-resolution"]
}
```

A subscriber picks the highest mutually-supported protocol
version at handshake time and pins it in its `federation_peers`
row. Renegotiation is an explicit operator action, not automatic.
Schema versions are not negotiated or pinned: a publisher serves
each record at the one version it has, and a subscriber skips a
record above the versions it reads
([`docs/protocol/README.md`](protocol/README.md) §Versioning).
`schema_versions_supported` lists the record versions a node reads
and may serve.

### Breaking changes

When a new major protocol version ships:

1. The new version is published at `/api/v2/...` alongside the
   existing `/api/v1/...`. Both endpoints serve the same data.
2. The well-known doc adds `v2` to `protocol_versions_supported`.
3. Subscribers re-handshake at their convenience to upgrade.
4. After a stated deprecation window (minimum 12 months),
   `/api/v1/` returns 410 and the well-known doc drops `v1`.

This means the plan commits to running both old and new
endpoints during the overlap window — a bounded but real
maintenance cost.

### Schema-version evolution within a major version

Additive changes within a major version are the common case:

- Add a column / field older subscribers can ignore without
  misreading anything — same version, and they ignore it. The
  published schema marks it optional even if every record carries
  it, so a newer subscriber validating an older peer's records does
  not reject them ([`protocol/README.md`](protocol/README.md)
  §Design choices).
- Add one they would misread by ignoring — bump the records it
  touches. Older subscribers skip those (logged, not crashed) and
  keep their copies.
- Change semantics of an existing field — bump `schema_version`.
  Treat as a breaking change for any consumer that relies on the
  old semantics.
- Remove a field — deprecate it with a date while still emitting
  it, which needs no bump; stopping is a bump of the records it
  leaves, since nothing serves two versions at once.
- Add a value to a field the schema closes with an `enum` — bump
  `schema_version`. A subscriber validating against the published
  schema rejects a value outside the list, so it is not additive.
  A field meant to grow is typed as a `string` on the wire instead,
  and the subscriber's own parser refuses a value it does not know
  ([`docs/protocol/README.md`](protocol/README.md) §Versioning).

Every bump stamps the records it touches with the new version (the
rest keep theirs, and an envelope carries the highest), publishes
that version's JSON Schemas at `/schema/vN/` beside the earlier ones,
and ships with a row in
`docs/protocol/CHANGELOG.md` describing the change in
human-readable terms. Peer operators subscribe to that file
through git history. A subscriber skips a record above the version
it knows and keeps the rest. The first bump waits until subscribers
that do this are in use. This is the one rule the maintainer set
on 3 December 2026; the protocol README and
[`CATALOG_BACKEND_PLAN.md`](CATALOG_BACKEND_PLAN.md) §Versioning &
deprecation state it the same way.

### Protocol conformance test

The federation contract test (described in
[`CATALOG_BACKEND_DEVELOPMENT.md`](CATALOG_BACKEND_DEVELOPMENT.md))
tests two Wrangler instances against each combination of
`(protocol_version, schema_version)` in the support matrix. A
PR that breaks the matrix has to either expand the matrix
explicitly or fail.
