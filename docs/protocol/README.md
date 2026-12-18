# Terraviz Protocol Schemas

Machine-readable JSON Schema for the **public wire contract** — the
shapes a non-TypeScript consumer needs to read a Terraviz node
without reading the TypeScript source. This is
[`architecture/federation-scoping.md`](../architecture/federation-scoping.md)
§7 Directive 2 ("pin the wire format publicly") and Phase 0 of
[`WORDPRESS_INTEGRATION_PLAN.md`](../WORDPRESS_INTEGRATION_PLAN.md)
— the WordPress plugin's PHP server-side blocks generate their types
from these instead of hand-rolling them and drifting.

## Where they live and how they're served

The generated schemas are committed under **`public/schema/v1/`**, so
Cloudflare Pages serves them at the stable URL:

```
https://terraviz.zyra-project.org/schema/v1/<file>
```

Committing a generated, served artifact and guarding it with a
drift-check is the same idiom this repo already uses for
`public/privacy.html` (`check:privacy-page`). The canonical location
for **all** protocol schemas, the federation feed's included, is
`public/schema/v1/`.

## The schemas (v1)

| File | Describes | API surface |
|---|---|---|
| [`dataset.schema.json`](../../public/schema/v1/dataset.schema.json) | `WireDataset` — one catalog dataset | `GET /api/v1/datasets/:id`, and each entry of the catalog list |
| [`catalog.schema.json`](../../public/schema/v1/catalog.schema.json) | `CatalogResponseBody` — the catalog envelope | `GET /api/v1/catalog` |
| [`well-known.schema.json`](../../public/schema/v1/well-known.schema.json) | `WellKnownDoc` — node discovery document | `/.well-known/terraviz.json` |
| [`feed.schema.json`](../../public/schema/v1/feed.schema.json) | `FederationFeedBody` — one signed page of the federation feed | `GET /api/v1/federation/feed` |

`catalog.schema.json` and `feed.schema.json` each self-contain the
dataset shape (each `datasets[]` item is the full `WireDataset`
inlined), so every file is independently usable — a consumer needs
only the one it validates against, no cross-file `$ref` resolution.
They describe responses whose records are all version 1. A reader
that may meet a newer record checks each record's `schemaVersion`
before validating it (§Versioning).

## How they're generated

Generated from the authoritative TypeScript interfaces by
[`scripts/build-protocol-schemas.ts`](../../scripts/build-protocol-schemas.ts)
(via the `ts-json-schema-generator` **devDependency** — build-time
only, nothing new ships to the runtime):

```bash
npm run gen:protocol-schemas     # regenerate + commit the JSON
npm run check:protocol-schemas   # CI drift guard (in the type-check chain)
```

`check:protocol-schemas` runs in the `type-check` chain and fails if
the committed schemas drift from the types — so the wire format and
its published contract can never silently diverge. If you change
`WireDataset`, `CatalogResponseBody`, `WellKnownDoc`, or
`FederationFeedBody`, regenerate and commit in the same change (and
add a CHANGELOG entry).

**Forks / non-canonical nodes:** each schema's `$id` base defaults to
the canonical origin (`https://terraviz.zyra-project.org/schema/v1`),
which is what the committed files carry. A fork, staging, or partner
node that serves these from its own origin can regenerate with a
matching `$id` by setting the base:

```bash
SCHEMA_BASE_URL=https://terraviz.example.org/schema/v1 npm run gen:protocol-schemas
```

## Design choices

- **`additionalProperties` is left open (defaults to `true`).** The
  wire format evolves **additively** — a consumer validating a
  response against v1 must not reject a payload that carries a newer,
  unknown field. Strict `additionalProperties: false` would make
  every additive field a breaking change for existing consumers.
- **A field added without a bump is optional in the published schema**,
  even if this node always sends it. That is the same rule from the
  other side: the schema is regenerated in place and the generator
  turns a non-optional TypeScript field into a `required` entry, so a
  field marked required would make every record from a node built
  before it an invalid version-1 record, and a reader validating each
  record against its version's schema would reject it. Type it
  optional on the wire (`foo?:`) and let the reader's own code cope
  with its absence.
- **`dataNotice.icon` is ignored when unknown, not refused.** It is an
  open `string` like any field meant to grow, but the usual rule for
  one (a reader refuses a value it does not know) would drop a notice
  an operator may be legally required to show. So a reader treats an
  unknown `icon` as absent, which draws `notice`, and shows the notice.
  The known values are `research`, `notice` and `info`. The same
  reasoning makes the reader lenient about the rest of the object: it
  enforces none of the producer's length limits, which the schema
  leaves out so they can widen, reads a `label` or `lang` it cannot
  use as absent, removes the characters the display-line rule forbids,
  and drops a notice only when no `text` remains after that
  ([`CHANGELOG.md`](CHANGELOG.md) states the rule;
  [`CATALOG_DATA_MODEL.md`](../CATALOG_DATA_MODEL.md) lists the
  characters). The record's semantics are in
  [`CATALOG_DATA_MODEL.md`](../CATALOG_DATA_MODEL.md).
- **`volume`'s kinds are open strings, and its parser is the gate.**
  A dataset's optional `volume` (a 3D field beside the 2D companion
  `dataLink` serves) types `projection`, `verticalDatum`,
  `heightSource`, `nearSurface`, `extinction` and `codec` as `string`
  and its layout's `version` as `number`, and requires none of its
  members, so a later version, a new kind or a malformed volume
  validates and a reader shows the companion rather than rejecting the
  record, or in a catalog the whole response (the maintainer's
  decision of 3 December 2026, which the maintainer applied to the
  volume's shape on 18 December 2026).
  A reader draws the volume
  only when every rule in [`VOLUME.md`](VOLUME.md) holds, and
  otherwise ignores it. That page is the written semantics the schema
  cannot carry: units, image space, the interleave, the frame header's
  bits, extinction, and the rules the volume shares with its record.
- **No prose descriptions in the schema (`jsDoc: 'none'`).** The
  schema is the machine contract — field names, types, required-ness.
  Field *semantics* live in
  [`CATALOG_DATA_MODEL.md`](../CATALOG_DATA_MODEL.md); keeping them out
  of the JSON keeps the artifact small and stable (a comment edit
  doesn't churn the contract).
- **Deterministic output (`sortProps`)** so the drift diff is stable.
  That orders the *schema's* properties, not the wire's.
- **Except for signed feed pages, key order, whitespace and byte offsets are not part of
  the contract.** A consumer parses the JSON; a producer that orders
  keys differently is conformant. Promising an order would make every
  new field a contract decision for every producer. Three LSL scripts
  in Second Life are **not conformant readers**, and are supported only
  against a node running this codebase's serializer: they can afford
  only the start of a record, so they read by position. The probe
  kit's globe script reads `id`, `slug`, `title` and `format` from the
  first 1,024 bytes (2,048 in its earliest copies, as in the exhibit's
  globe script's, which no longer reads at all). Copies of the exhibit's
  info script from before it read the exhibit's card (below) read
  twelve text and time fields from before `createdAt`, within the first
  9,000 bytes in the earliest copies and 3,072 in later ones, and a
  video manifest's `duration` and, in all but the earliest, its `id`,
  trusting the duration only when that id is the dataset's, which a
  Vimeo row's manifest replaces with Vimeo's. Those reads are of the
  manifest's first 1,024 to 4,096 bytes. Pointed at a node that orders
  keys differently, they can miss fields. They read under `/api/v1/`,
  so they will meet that prefix's 410 one day whatever is pinned.
  [`dataset-serializer.test.ts`](../../functions/api/v1/_lib/dataset-serializer.test.ts)
  and
  [`exhibit.test.ts`](../../scripts/second-life-exhibit/exhibit.test.ts)
  pin the record's order, and
  [`manifest.test.ts`](../../functions/api/v1/datasets/[id]/manifest.test.ts)
  the manifest's leading keys and a Vimeo manifest's own id, so a
  reorder fails a test rather than a globe. Copies once rezzed can't be updated remotely, so these pins
  stay while old copies may still read this way.
- **The exhibit reads are where an LSL script should read instead:**
  `GET /api/exhibit/v1/datasets/{id}`, `GET /api/exhibit/v1/datasets`
  and `GET /api/exhibit/v1/tags`, small replies within byte budgets
  they state, with their own contract for scripts already rezzed:
  additive only, no field changes meaning, a breaking change gets a
  new path, `/api/exhibit/v2/`, and `/api/exhibit/v1/` stays. Their
  version is their own, outside
  `/api/v1/`, so the 410 this protocol's `/api/v1/` answers once a
  later major version has run its window never reaches a script that
  can't be updated ([`exhibit-reads.ts`](../../functions/api/v1/_lib/exhibit-reads.ts),
  [`SECOND_LIFE_COMPAT.md`](../SECOND_LIFE_COMPAT.md) §9 Phase 2). They
  are convenience reads of nodes running this codebase from October
  2026 on, not part of the federation protocol, and not in
  `public/schema/v1/`. A node without them answers their paths with
  the app's page and a 200, which a script has to tell from a reply.

## Versioning

One rule, set by the maintainer on 3 December 2026 and stated the
same way in [`CATALOG_FEDERATION_PROTOCOL.md`](../CATALOG_FEDERATION_PROTOCOL.md)
§Protocol versioning and [`CATALOG_BACKEND_PLAN.md`](../CATALOG_BACKEND_PLAN.md)
§Versioning & deprecation. The maintainer's decisions are marked as
theirs; the rest is how they apply.

- **Two markers.** Every dataset record carries `schemaVersion` (a tour
  record, `schema_version`): the version a reader needs to read that
  record correctly. The catalog, tours and feed envelopes carry
  `schema_version`: the highest record version in them, or 1 when they
  hold no records (an empty catalog, a feed page of only tombstones or
  `held` ids), since nothing in them needs more. They move together,
  and a bump moves only the records it touches (both the maintainer's
  decisions), so after one an envelope can say 2 over records at 1.
  `/schema/vN/` and each `$id` under it describe version N. Everything
  is version 1 today, and `/schema/v1/` is the only version published.
- **The well-known `schema_versions_supported`** lists every record
  version the node reads and may serve: `[1]` today, `[1, 2]` after a
  first bump.
- **Additive changes** need no bump: a change that a reader ignoring
  it misreads nothing by. That is a new field that changes how no
  other field is read, or a new value for a field these schemas leave
  an open `string`, where readers refuse a value they do not know
  rather than map it to a meaning they do. Such a field is published
  as optional (§Design choices), even if this node always sends it,
  or a new reader would reject an older node's records. Note them in
  [`CHANGELOG.md`](CHANGELOG.md).
- **A change an existing reader cannot take** bumps the version. That
  covers a field renamed, removed or retyped, a value whose meaning
  changes, a field that changes how another is read (the
  `colorScale.dataMinLuma` precedent), and **a new value for a field
  the schema closes with `enum` or `const`**: the generator publishes
  a TypeScript literal union as a closed list, and a validating
  reader rejects any value outside it, so such a value is a break
  however small it looks. A field meant to grow (a kind, a mode, a
  datum) is typed as a `string` on the wire instead, with the reader's
  own parser refusing a value it does not know.
- **How a bump ships.** The records the change touches get the new
  version, and their `updated_at` moves with it, so a peer syncing
  with `?since=` sees them. That restamp lands after the deploy whose
  serializer emits the new version: CI applies D1 migrations on a push
  to `main` separately from the Pages deploy, and a restamp that lands
  first sends the rows out in their old form while the cursor passes
  them (nothing is misread, but they stay stale until a full resync).
  The records it does not touch keep their version. It stays at
  `/api/v1/`. The new version's schemas are published at `/schema/vN/`
  beside the earlier ones, with a CHANGELOG entry and a migration note.
- **A reader reads each record by its own version.** A record above
  the version a reader knows is skipped and the rest of the response
  kept (the maintainer's decision); for a dataset fetched on its own,
  that means it is shown as unavailable. A record at an earlier
  version is read by that version's rules, so a version-2 reader of a
  peer still serving version 1 does not give its fields version-2
  meanings. Check `schemaVersion` before validating a record, and
  validate each record against its own version's schema: the envelope
  schemas inline the version-1 record, so validating a whole response
  against one file refuses all of it when one record is newer.
- **A mirror keeps what it can no longer read** (the maintainer's
  decision). A row a subscriber already holds that arrives above its
  version is treated as `held` (§The federation feed): its copy stays
  unchanged and its sweep keeps it, so a peer shows the last version it
  could read until it is updated. Updating is not enough on its own:
  its cursor has already passed the skipped rows, which reach it again
  only through a later edit or a full sync, so an upgraded subscriber
  runs one full sync. A skipped row it has no copy of adds nothing.
  It follows that a bumped row can be taken down from a peer that has
  not upgraded only by retracting it, whose tombstone it reads: an
  edit to the row never reaches it.
- **Only readers built for this rule skip, so the first bump waits for
  them.** None in use today does (below): a peer on today's code
  refuses the whole page and stalls there, never receiving the
  tombstones on later pages, and the app, its desktop build and the
  output page read a newer record as version 1. The first bump waits
  until the skip rule is in use in the apps, the WordPress plugin and
  the peers we know about: gated on evidence, not on a date (the
  maintainer's decision). A bump before then breaks every reader built
  before it, and readers nobody knows about stay broken after it:
  `/schema/v1/` is public, and a plugin install may never update.
- **One version per record.** A bump is a cutover for the records it
  touches: nothing serves one record at two versions, and a reader
  cannot ask for the old shape. The earlier version's schema files
  stay published so data already held can still be validated. Where
  there is a non-breaking path, prefer it: add a new field, keep
  emitting the old one, and deprecate the old one with a date. (Two
  URL prefixes do run side by side while one is retired.)
- **A new URL prefix** (`/api/v2/`) is rarer: for a change to routes
  or envelopes that a client pinned to `/api/v1/` could not be served
  at all, not for a change to the content inside (the maintainer's
  decision).
- **Node identity, signing and withdrawal are outside this rule** (the
  maintainer's decision): which marker moves for a change to node
  identity, key rotation, how a signature is built or what a
  withdrawal means is decided when such a change is proposed.

**Owed before the first bump.** None of this has been exercised, and
the code does not yet do all of it:
- **Schemas.** [`scripts/build-protocol-schemas.ts`](../../scripts/build-protocol-schemas.ts)
  writes only `public/schema/v1/`, and its `--check` compares those
  files with the current types, so a bump would overwrite v1. It needs
  an output per version. The protected-files hook and the STAC `via`
  link (`stac-builders.ts`) name v1 too. The catalog and feed schemas
  inline the version-1 record, so a validating reader refuses a whole
  response holding a newer one: gate each item on its `schemaVersion`
  (`if` / `then`, a loosening of v1 that needs its own CHANGELOG entry),
  or leave the per-record check above to readers.
- **Producers.** The catalog, tours and feed envelopes write a literal
  1 (`catalog.ts`, `tours.ts`, `federation-feed.ts`), and the feed
  schema publishes it as `const 1`. Nothing stamps a record: the
  serializer copies the stored `schema_version`, the D1 default of 1,
  and no write path sets it, so a record edited to use a new feature
  would be served at 1. Working the version out in the serializer from
  the record's own content closes that, whatever order a migration and
  a deploy land in. The metadata readiness check
  (`metadata-readiness.ts`) marks any version but 1 unsupported, so
  touched records would drop out of STAC.
- **Readers.** The reference subscriber (`federation-subscriber.ts`)
  refuses a whole page at another version and checks no row's; it
  needs a per-row check and the `held` treatment above. The app and
  its desktop build (`dataService`), the output page (`webDataset`),
  the CLI and the WordPress plugin do not check `schemaVersion` at
  all. A CHANGELOG entry should announce the skip rule when peers
  can run it, with the one full sync an upgraded subscriber needs and
  the advice to take a bumped dataset down by retracting it.
- **Unmarked surfaces.** The well-known document has no version marker
  of its own. Tours have no published schema. The search and featured
  reads return dataset projections with no marker at either level.
- **STAC.** The extension schema is hand-written, served `immutable`,
  and closes its `fields` with `additionalProperties: false`, so any
  new `terraviz:` property breaks it, not only a `ColorScale` field.

## The federation feed

`GET /api/v1/federation/feed` serves a node's **federated catalog** —
its `public` and `federated` datasets — to other nodes, one page at a
time. A `federated` dataset is shared with subscribed peers but
withheld from the node's own public catalog; `restricted` and `private`
are never served. The schema pins the body; the rest of the contract is
here, because a schema cannot carry it.

- **Off unless the node turns it on.** The route answers 404
  `{"error":"not_found"}` unless `FEDERATION_ENABLED` is exactly
  `true`, so a node that never opted in looks like one that predates
  the route. An older deployment may instead return the SPA HTML with
  status 200; readers must check the media type and JSON shape.
- **No feed without an abuse contact.** A node that turns it on must
  also set `FEDERATION_ABUSE_CONTACT` to one plain email address
  (`abuse@example.org`; no display name, no `mailto:`, no list). Until
  it does, the feed answers 503 `abuse_contact_missing`, because a
  peer that finds a problem in a federated record needs someone to
  tell. The address is published as `abuse_contact` in
  `/.well-known/terraviz.json`.
- **Discovery says whether it is live.** `/.well-known/terraviz.json`
  carries `federation: {"feed": true}` only when the switch, contact
  and matching usable signing-key pair pass the same readiness checks
  as the route. This is not a storage-health or rate-limit guarantee.
  `endpoints.feed` names where the feed lives whether or not it is on.
  Both fields are additive and optional on the wire: a reader treats a
  document without `federation` as a node with no feed. The document
  has `max-age=300, stale-while-revalidate=600`, so a cached readiness
  value can remain visible for up to fifteen minutes after a change.
- **Open, and signed.** Anyone may read it; there is no handshake.
  Every 200 carries a detached Ed25519 signature in
  `Terraviz-Signature: v=1, keyid=<node_id>, created=<unix seconds>,
  sig=<base64url>`. The body is RFC 8785 canonical JSON, and the
  signature covers a domain string, `keyid`, `created`, the request
  target (WHATWG URL `pathname + search`) and the SHA-256 of the
  body, so a page cannot be replayed as the answer to another cursor.
  The operator obtains the id and key out of band and pins them;
  unsigned discovery is only a cross-check, never the source of trust.
  A reader verifies against that pinned key and rejects a
  signature older than five minutes or more than a minute ahead.
  [`federation-signature.ts`](../../functions/api/v1/_lib/federation-signature.ts)
  is the reference.
- **Paged by an opaque cursor.** `?since=<cursor>` resumes after the
  last page; `?limit=` takes 1 to 250 (default 100). Any other
  parameter, a repeated one, a malformed cursor or an out-of-range
  limit is a 400. Omit `since` for a full sync: `since=` is invalid.
  New parameters require discovery advertisement before clients send
  them. A reader stores `cursor` and
  sends it back unchanged; its internal encoding is not part of the
  contract, but its wire alphabet is: `^[A-Za-z0-9._~-]{1,512}$`.
  Standard base64 cursors containing `+`, `/` or `=` are not accepted.
  Node ids (`node_id` and `originNode`), dataset `id` values, and
  tombstone and held ids must match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`
  (1 to 128 characters, starting with an ASCII letter or digit).
  A page's datasets, tombstones and held ids together must not exceed
  the requested `limit`; the subscriber refuses the whole page otherwise.
  A page may hold fewer, and a node may cut one short at any size it
  chooses. This codebase stops a page once its records would pass
  3 MiB, inside the 4 MiB body a subscriber takes (below), and always
  carries at least one row, so the feed always moves forward even past
  a record heavier than that. A short page is not the last one:
  `has_more` alone says whether more is waiting.
- **Settled, not live.** A page holds rows changed up to
  `generated_at`, which trails the clock by 30 seconds so a row
  stamped before commit is unlikely to slip behind the cursor. This
  assumes commits become visible within that settle window; it is not
  a database snapshot or a commit-order cursor. Keep
  asking while `has_more` is true; after that, ask again later with
  the last cursor.
- **Tombstones are ids only.** A feed-visible (`public` or `federated`),
  non-hidden row that is retracted arrives as its id in `tombstones[]`,
  and a reader drops its copy. Hidden rows never enter the scan,
  including rows hidden before their first publication. A hidden row,
  hard delete or move away from feed visibility (to `restricted` or
  `private`) leaves no tombstone. To withdraw a dataset
  from subscribers promptly, retract it while it is still feed-visible
  and not hidden: a tombstone is the only withdrawal an incremental pull
  carries, and it reaches the first pull made after the 30 s settle
  window. Hide it, if at all, only after peers have pulled. To withdraw
  many datasets at once, retract them too: a sweep that drops most of a
  mirror is refused (below), and tombstones are not counted in it. Run
  periodic full syncs
  by omitting `since`. Do not delete unseen rows immediately: finish
  the full scan, wait the 30 s settle period plus 60 s clock-skew
  allowance (`sweep_after`), then finish an incremental pull
  covering that window before sweeping. A row edited in both windows
  can still be temporarily removed; a later pull restores it. Repeated
  full syncs alone do not apply withdrawals because each replaces the
  pending sweep. Local admin `full: true` explicitly restarts even an
  interrupted full sync; use it to recover `invalid_cursor` failures.
- **Errors** are `{error, message?}` with `Cache-Control: no-store`:
  400 `unknown_parameter` / `duplicate_parameter` / `invalid_query`
  (a query not spelled as plain `name=value` pairs) / `invalid_cursor` /
  `invalid_limit`, 503 `abuse_contact_missing` for a node switched on
  without an abuse contact, and 503 `binding_missing` /
  `identity_missing` / `signing_key_unavailable` for a node not yet
  set up to sign, and 503 `feed_unavailable` for publication/storage
  failures. On a 503, keep the cursor you sent and retry later; a page
  is never skipped by a refusal. GET and HEAD are supported; HEAD has no body. Other
  methods return JSON 405 with `Allow: GET, HEAD`. Unimplemented paths
  such as `/federation/handshake` return JSON 404, not SPA HTML.
  500 `unsignable_row` is a page-level canonicalization failure. Lone
  surrogates become U+FFFD and invalid probing metadata is omitted,
  including nesting beyond 60 levels to reserve space for the feed
  envelope. No CORS access is promised.
- **A row that cannot be served is held.** A public, non-hidden row
  the node cannot serialize is left out of `datasets`, and its id goes
  in `held`. The cursor advances past it, however many such rows a
  page has. `held` is optional and appears only on a page that holds a
  row, so other pages are signed exactly as before. Held ids count
  against `limit` with the rest, and none may also appear in
  `datasets` or `tombstones`. A subscriber keeps its copy of each held
  row unchanged, and its sweep keeps it too. A held id it has no copy
  of adds nothing. The cursor has moved past a held row, so a repair
  reaches a subscriber only if it moves the row's `updated_at` (an edit
  through the publisher API), or at the subscriber's next full sync. A
  serializer fixed by a deploy moves no `updated_at`. After one, touch
  the held rows, or ask peers for one full sync. Until then a subscriber
  keeps the copy from before the row broke, so to take content down,
  retract the row: a retraction needs no serializer and arrives as a
  tombstone. The publisher logs one line per page that holds rows: the
  count, the first ten ids, and the first error's name, never its text.
- **A sweep that would empty the mirror is refused.** A feed that does
  not send `held`, or loses rows some other way, serves pages with rows
  missing. A full sync over them would sweep those rows away. So before
  dropping the rows a full sync did not deliver, a subscriber counts
  what the sweep keeps and drops. It refuses one that keeps nothing or
  drops most of the mirror. The reference subscriber refuses one that
  keeps no row, or drops more than half the mirror and more than five
  rows. So it still lets up to five rows go whatever share they are,
  which on a small mirror can be most of it. A subscriber with a guard
  should also follow these rules, which close the ways past it:
  - **Judge the full sync's own counts too.** Count when the full sync
    finishes as well as when its sweep comes due. Rows delivered in
    between are kept, so the later counts alone can be carried past the
    guard. The full sync's counts miss rows the settle window held back,
    so a sweep they fail must still run once it would drop nothing.
  - **Latch a refusal.** Once refused, a sweep runs only on an
    operator's approval, or once it would drop nothing. It never runs
    because later counts look ordinary.
  - **Bind an approval to its sweep.** Name the sweep's run and the most
    rows it may drop, and let the approval lapse once a full sync
    starts. That is enough because within one run the drop set only
    shrinks: delivered, held and new rows are stamped with the run, and
    a retraction only removes rows. A full sync stamps another run, so
    rows the operator saw as kept could join the drop set.

  The reference subscriber refuses the sweep again on every complete
  pull, until a new full sync completes and replaces it (§Subscriber
  Operations). An approval is how a peer that really withdrew most of
  its catalog is applied.
- **Anonymous-read bounds.** A best-effort per-isolate limiter allows
  600 requests per source IP per minute, before D1 work, then returns
  429 `rate_limited` and `Retry-After: 60`. This is not a global quota:
  configure edge/WAF limits for deployment-wide abuse protection. The
  limiter groups IPv6 addresses by /64 (an IPv4-mapped address counts as
  the IPv4 address it carries) and tracks at most 10,000 buckets
  per isolate, evicting the oldest when full. Cloudflare Worker requests
  to another zone share a source IP and therefore a bucket; configure a
  zone rate-limit rule for deployment-wide control. Requests without
  `CF-Connecting-IP` share one `unknown` bucket (notably off Cloudflare).
  The 600/minute limit still permits substantial D1 load; operators
  should set tighter edge limits for their peers' expected pull rate.
  The `(visibility, is_hidden, origin_node, updated_at, id)` index
  bounds the scan range.

### Signature Bytes And Version Rules

Version 1 uses `keyid === node_id`. It has no rotating key-id namespace;
adding one changes node identity, which §Versioning leaves to be
placed when it is proposed. Unknown or repeated signature parameters
are rejected. Public keys are canonical 32-byte Ed25519 points encoded
as `ed25519:<padded standard base64>`; operator input may omit padding
or carry surrounding whitespace. Small-order points are rejected.

The body is UTF-8 RFC 8785 canonical JSON, with no BOM or trailing
newline. Verify the received bytes before parsing, then require byte
equality with the canonicalized parsed value. This rejects duplicate
members, changed whitespace and alternate number spellings even when
ordinary JSON parsing would produce the same object.

The Ed25519 message is exactly these five LF-separated lines, with
no trailing LF. `digest` is SHA-256 of the received body bytes,
unpadded base64url, not hexadecimal:

```text
terraviz-federation-signature-v1
keyid=<node_id>
created=<whole Unix seconds>
target=<WHATWG URL pathname + search>
digest=sha-256:<unpadded base64url>
```

Keep the query order and percent-encoding produced by that URL;
do not decode, sort, add an empty `?` or include a fragment. Fragment
data is never sent in HTTP. Signature freshness uses `created`, not
the feed's `generated_at` watermark.

An unsupported page `schema_version` rejects the whole page today; under
§Versioning a subscriber reads each row by its own `schemaVersion` and
treats a row it cannot read as held instead, a change owed before the
first bump. A row's `schemaVersion` identifies the native dataset shape,
not the page or signature version: v1 readers preserve unknown additive
row fields. A change to identity, withdrawal or signature semantics is
outside §Versioning's rule: which marker it moves is decided when it is
proposed. Relative `dataLink` URLs resolve against the serving
peer's base URL. A v1 origin feed must set each row's `originNode` to
its own node id; relays are not supported. The join key is
`(originNode, id)` within that peer; rows from different pinned peers
are not silently deduplicated or treated as identical claims.

### Fixed Signature Vector

This uses RFC 8032 section 7.1 test 1's seed
`9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60`
and raw public key
`d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a`.
The body below is one line, literal UTF-8 accented characters, no LF:

```json
{"cursor":"opaque","datasets":[{"colorScale":{"units":"kg m-3","vmax":2e-7,"vmin":0},"id":"sample","originNode":"NODE000","probingInfo":{"nested":[true,null,{"label":"Océan"}]},"title":"Aérosol"}],"generated_at":"2026-09-22T14:13:20.000Z","has_more":false,"node_id":"NODE000","schema_version":1}
```

With `keyid=NODE000`, `created=1790086400` and
`target=/api/v1/federation/feed?limit=25`, its digest is
`qBJOVgfc8lKGhbuCyVFWyrYLjjwohaDJWbIT31jfOpM`. The header is:

```text
Terraviz-Signature: v=1, keyid=NODE000, created=1790086400, sig=FcqWiT3nDEmUhyHN0p2w_kvsWa8uuX9Wtuw5rbC6P_WxSqkjV8hckjOv4YtV1SIQJ7bxNeyp9je96oWMlaDbAQ
```

The vector is pinned in `federation-signature.test.ts` against an
independent Node crypto signer. It tests bytes, not signature freshness
at today's clock.

### Subscriber Operations

The manual admin sync is `POST /api/v1/publish/federation/sync` with
`{ peer_id, full?, page_size?, accept_sweep? }`. It reads one page per
invocation, at most 25 entries (`page_size`: integer 1-25, default 25).
A counted endpoint test includes route reads and audit writes and stays
below 50 D1 statements. Continue invoking without `full` until
`complete`, then use incremental pulls to finish deferred
reconciliation. That loop ends at `reconcile_pending: false`, or at a
`sweep_refused`, which needs a person rather than another call.
Core-library defaults are separately 100 entries times 8 pages; they
are not Free-plan endpoint bounds.

A `result` means a pull ran and may have applied a page. A top-level
`error` means none ran, except 500 `sync_failed`: a store failure can
raise it after a page was applied, though not after a sweep this node
saw complete, which is reported even if recording the pull then fails.
If that last write fails, the peer's `last_sync_at` and
`last_sync_error` keep their previous values; the audit row has the
outcome. 409 `sync_in_progress` is another pull holding
the lease: retry once it expires. 409 `peer_not_active` is a paused or
blocked peer: stop. A pull that fails answers 502 when the peer's feed
was unreachable or bad (`http_status` with `upstream_status`,
`bad_signature`, `timeout`, …) — the peer's fault, so do not retry a
permanent one on a loop — and 503 only for `lease_lost`, this node's own
transient fault, which clears once the lease expires. Results are
snake_case, with `upstream_status`, `reconcile_pending` and `held_count`
(how many rows the page held — a count, unlike the feed's `held`, which
is a list of ids). The peer's `last_sync_error` stores the same failure in
kebab-case, with any status appended (`http-status:503`).

A refused sweep answers 409 with `result.error` `sweep_refused` and
`result.sweep_refused: {sweep_id, kept, dropped}`; the page the pull
read is still applied. Do not retry it on a loop. Check the peer first:
compare `kept` with the peer's public catalog, or ask its operator. To
accept, send `sweep_refused` back unchanged as `accept_sweep`:

```text
POST /api/v1/publish/federation/sync
{"peer_id":"<node id>","accept_sweep":{"sweep_id":"<from the 409>","kept":3,"dropped":40}}
```

The sweep runs if it is still that `sweep_id` and would drop at most
`dropped` rows. An audit row naming who accepted which sweep is written
before any pull that could run it, and nothing runs if it cannot be; the
pull's own audit row carries its id as `accept_audit_id`. An accept that
does not name the pending sweep cannot run one, gets no such row, and is
not passed to the pull at all.
`result.accept_sweep_result` says what became of the accept, and the run
is compared first. `stale` means it named a sweep that is not the one
pending, or one a full sync is replacing. That can come with a 200: when
the sweep it named has gone, or while a full sync is under way, which
the call then carries on by a page. For the pending sweep it is `ran` (the
result carries `sweep_accepted`), `not_needed` (the sweep ran without
it), `stale` (it would drop more rows than accepted; the 409 carries the
current counts), or `not_reached`. `not_reached` means the call did not
get to the sweep: the page had more after it, the sweep was not yet due,
or the pull failed first.
Send it again on a call that completes; on a peer changing more than a
page of rows between calls, keep calling until one does. `accept_sweep`
cannot be combined with `full`.

While a sweep is refused, and no full sync is under way, the peer list
shows `sweep_refused: true` and a null `sweep_after`. Once a full sync
starts it shows `sweep_refused: false` and `full_sync_in_progress: true`,
though the old sweep stays latched until that full sync completes.
`sweep_flagged: true` says the pending sweep's own full sync failed the
guard, which is why a sweep can be refused on counts that look ordinary.
Check the peer, then accept, or run a new full sync once the peer has
settled. Every complete pull recounts a refused sweep's rows, so a
scheduler, when one exists, should back off such a peer. A full
sync replaces a refused sweep only when it completes. Until then the
refused sweep cannot be accepted, and a full sync cannot be abandoned,
so start one only for a peer whose feed can be read to its end. Peer lists express `sweep_after`
and `sync_lease_expires` as ISO-8601 instants (like every other time
field), or null. A cancelled invocation
may leave its lease held for up to five minutes. GET `mirrored_count`
counts present rows; DELETE `removed_rows` counts rows actually removed.
Bodies over 4 MiB, individual rows over 1 MiB, or invalid row ids stop
the page without cursor advancement. Recover by repairing the source
or deliberately restarting a full sync. Per-peer storage quotas and a
scheduler remain deferred. On Cloudflare, runtime egress restrictions
complement hostname validation; an off-Cloudflare adapter must add
DNS/address validation and connection pinning to prevent private-IP
resolution and rebinding. The admin routes sit behind the publish
middleware, which refuses a request that a page on another origin
started ([`CATALOG_PUBLISHING_TOOLS.md`](../CATALOG_PUBLISHING_TOOLS.md)
§Authentication). The Access cookie is HttpOnly and SameSite=Lax
([`SELF_HOSTING.md`](../SELF_HOSTING.md) §6.2). Confirm both on the
deployment before enabling admin federation.

### Showing Mirrored Rows

A verified signature proves which node wrote a page, not that what it
says is true. A peer's admin account can be compromised like any
other, so every mirrored row is that peer's claim. A subscriber shows
it on its own terms.

The reference subscriber keeps mirrored rows apart from its own
catalog, in `federated_datasets`, and shows none of them to visitors
yet. A subscriber that does show them follows these rules.

- **A peer's `weight` orders that peer's catalog, not the
  subscriber's.** A subscriber must not use it to rank a peer's rows
  against its own rows or another peer's. Rescaling does not make it
  safe: a compromised peer still chooses which of its rows come
  first. Show mirrored rows in their own section, or below the
  subscriber's own. Order them by signals the subscriber controls,
  such as recency and a per-peer setting the operator chooses. Using
  `weight` to order a list of one peer's rows is fine.
- **A peer's text is untrusted input.** Titles, descriptions,
  keywords and every other string are the peer's words. Render them
  through the same sanitizer as any other untrusted input, never as
  raw HTML. Search relevance is computed from that text, so a peer can
  stuff it with keywords. A peer's match should not rank above a
  local one for that reason alone. Peer text must never reach a
  language model as instructions. If it goes to one at all (Orbit,
  enrichment), it goes as quoted data, per
  [CONTRIBUTING.md §LLM Integrations](../../CONTRIBUTING.md#llm-integrations),
  and only for a peer the operator has chosen.
- **Media is outside the signature.** The signature covers a row's
  URLs, not the bytes they return. A peer can change what a video or
  image shows without changing its row, and the subscriber cannot
  tell. Each visitor's browser also fetches that media from wherever
  the URLs point, usually the peer's servers, which shows the peer the
  visitor's IP address. Until a subscriber proxies or caches peer
  assets (deferred), show a peer's media only for peers the operator
  has vetted. Say on the page which node it comes from. v1 rows carry
  no digest of their media; the `content_digest` claim
  [`CATALOG_FEDERATION_PROTOCOL.md`](../CATALOG_FEDERATION_PROTOCOL.md)
  describes is not implemented.
- **A peer's `dataNotice` is the peer's, and its absence claims
  nothing.** A record without `dataNotice` says the origin attached no
  notice, not that the data is fit for any use, and a subscriber must
  not show a notice of its own in place of a peer's or leave a peer's
  off: a node's default notice never applies to someone else's data.
  Show a peer's notice with the row, attributed to that peer, in its
  words and language (`lang`), as untrusted plain text like the rest
  of the row. The attribution is the subscriber's own text, drawn
  outside the peer's label and never inserted into it, since a label
  can claim anything. Isolate the label and the text from what
  surrounds them (an element of their own with `dir="auto"`, or
  `<bdi>`): right-to-left text, or the RLM and LRM the character rule
  keeps, would otherwise reorder digits and punctuation around the
  attribution.
- **A peer's `volume` is the peer's media.** Its layout, codec and
  `atlasLink` are inside the signed bytes; the atlas they point at is
  not, and each visitor fetches it from the peer. Draw a peer's volume
  only for a vetted peer, under the same gate as your own
  ([`VOLUME.md`](VOLUME.md)), and show its 2D companion otherwise,
  which is what a reader that ignores `volume` does anyway.
- **Removing a peer removes its rows.**
  `DELETE /api/v1/publish/federation/peers/:id` drops every row
  mirrored from that peer in one call. That is the response to a
  compromised peer: stopping pulls alone leaves its last rows in
  place. The stored `paused` and `blocked` statuses stop pulls, but no
  route sets them yet. Once the peer has secured its node, re-add it
  like a new peer. If its signing key may have leaked, pin only its
  new key.
- **Watch for mass edits.** The reference subscriber refuses a sweep
  that would empty the mirror. It has no equivalent for a pull that
  rewrites most of the mirror, such as every title or `weight` at
  once. A subscriber should flag such a pull for an operator to
  check. This is not implemented yet. A pull that changes only
  `dataNotice` on many rows is the expected shape of a peer rewording
  one of its notices ([`CHANGELOG.md`](CHANGELOG.md)), and should not
  be flagged for that alone.

## Deferred

- **The federation handshake** (peer registration, shared secrets,
  request signing by the subscriber). The open signed feed above needs
  none of it, and inventing it before a second operator asks would
  bake in accidents — what Directive 2 warns against.
- **STAC projection.** The repository-grounded
  [metadata and STAC audit](../metadata/README.md) supersedes Directive 3's
  earlier native-wire plan. `WireDataset`, `/api/v1/catalog`, signed
  federation feeds, and their `schema/v1` contracts remain native. Separate
  STAC 1.1.0 routes and schemas project eligible D1 records as explicit
  Collections and Items, so `dataset.schema.json` does not gain STAC fields.

## See also

- [`CATALOG_DATA_MODEL.md`](../CATALOG_DATA_MODEL.md) — field semantics for the dataset shape
- [`VOLUME.md`](VOLUME.md) — the written semantics of the dataset's optional `volume` object
- [`EMBED_URL_GRAMMAR.md`](../EMBED_URL_GRAMMAR.md) — the sibling contract (URL grammar) the embed blocks consume
- [`architecture/federation-scoping.md`](../architecture/federation-scoping.md) §7 — the directives this implements
- [`WORDPRESS_INTEGRATION_PLAN.md`](../WORDPRESS_INTEGRATION_PLAN.md) §7 — the plugin consumer
