# Protocol Schema Changelog

Versioned history of the public wire-contract schemas under
`public/schema/v1/` (served at `https://<node>/schema/v1/`). See
[`README.md`](README.md) for what these are and the versioning
policy. Promised at
[`CATALOG_FEDERATION_PROTOCOL.md`](../CATALOG_FEDERATION_PROTOCOL.md)
and federation-scoping.md §7 Directive 2.

Additive changes (ones a reader ignoring them misreads nothing by)
stay at the current version and get an entry here. A change an
existing reader cannot take, a new value for a closed `enum`
included, bumps the version of the records it touches and of the
envelopes carrying them, publishes that version's schemas at
`/schema/vN/` beside the earlier ones, and gets an entry with a
migration note. The first such bump waits until readers that skip
what they cannot read are in use. [`README.md`](README.md)
§Versioning states the rule.

## v1 (additive) — unreleased

- **The dataset record gains optional `legendDescription`**, what the
  picture at `legendLink` says, in its publisher's words: plain text, at
  most 700 characters, never markup. `dataset.schema.json`,
  `catalog.schema.json` and `feed.schema.json` regenerate with it. It is
  sent only beside a `legendLink`, and is cleared when the picture's
  address changes, or a different file is uploaded, without new words. A reader can use it as the picture's text
  for screen readers. It is a publisher's text like `abstractTxt`, so a
  reader that hands it to a model treats it as data and not as
  instructions. A reader that ignores it shows the picture as it does
  today.
- **A feed page can be shorter than `limit` while `has_more` is
  true.** This node now stops a page at 3 MiB of records as well as
  at `limit` rows (`docs/VOLUMETRIC_PHASE4_PLAN.md` 4b-1), always
  carrying at least one, because 250 rows each near the 16 KB caps
  on a volume's layout and scale would pass the 4 MiB body a
  subscriber takes. The bound was always from above only and a reader
  already keeps asking while `has_more` is true, so no schema or
  reader changes; [`README.md`](README.md) now says so.
- **The dataset record gains optional `volume`**, a 3D field carried
  beside the 2D field `dataLink` already serves
  (`docs/VOLUMETRIC_PHASE4_PLAN.md` 4a): `{ atlasLink, codec, layout,
  colorScale }`. `dataset.schema.json`, `catalog.schema.json` and
  `feed.schema.json` regenerate with it. The 2D field stays a correct
  data-encoded dataset (for an amount, the column's total), so a
  reader that ignores `volume` misreads nothing: it shows that field,
  as it does today. **[`VOLUME.md`](VOLUME.md) is the written
  semantics** the schema cannot carry, and the rules a reader checks
  before drawing a volume.
- **Open on the wire, closed in the reader.** The layout's kinds
  (`projection`, `verticalDatum`, `heightSource`, `nearSurface`,
  `extinction`) and the `codec` are typed `string`, and the layout's
  `version` `number`, so a later layout version, a new kind or a new
  codec family validates against these schemas and a reader shows the
  2D field instead of rejecting the record or, in a catalog, the whole
  response. A reader refuses what it does not know and draws the
  volume only when every rule in [`VOLUME.md`](VOLUME.md) holds.
- **The schema requires nothing inside `volume`.** Every member is
  typed and none is required, down to the last nested one, so a
  malformed or half-written volume, or a later layout that drops or
  adds members, leaves the record valid and only a reader's gate drops
  the volume. The exception is `volume.colorScale`, which is the
  record's own `ColorScale` shape with its required `stops`, `vmin`
  and `vmax`. Giving an existing member another JSON type later would
  still fail validation, so a later layout version renames a member it
  must reshape ([`VOLUME.md`](VOLUME.md) §Version).
- **`atlasLink` is an absolute http(s) URL of the atlas itself**, an
  HLS master playlist (its path ends `.m3u8`) offering one rendition at
  exactly the layout's frame size, on a host that serves it with CORS
  headers. That differs from `dataLink`, which is a path to the node's
  manifest route; the atlas has one file and no variants, so the
  record names it directly. `codec` is one RFC 6381 codec
  (`avc1.640033` for the first dataset's 4096×2048 H.264), so a
  reader decides from the record alone whether it can decode it.
- **This node serves `volume` only when a reader of this build would
  take it**, apart from the codec's family and what only opening the
  atlas can tell: its layout and scale parse within their caps, a
  `value` volume's scale rises from 0, the codec is one RFC 6381 codec,
  the atlas link passes the reader's own link test, the record is a
  data-encoded video, its own `boundingBox` equals the layout's box,
  the dataset is Earth's, and `30 / (playbackFps × framesPerStep)` is a
  whole number. Otherwise it omits the object whole and serves the rest
  of the record unchanged. It never writes `null` for it or for a
  member, and it serves the parse of its stored layout, so a layout
  member its parser does not know is dropped at the origin. In the catalog and
  record responses it comes after every other object and before
  `dataNotice`, which stays last, so the order the Second Life scripts
  read by position is unchanged.
- **After deploying:** no resync, and the catalog's KV snapshot key
  stays `catalog:snapshot:v2`. Migration 0063 adds four nullable
  columns that every existing row reads as NULL, so every existing
  record serializes exactly as it did, and the key moves only when a
  deploy changes that (`functions/api/v1/_lib/snapshot.ts`). No row
  carries a volume until a publisher writes one (Phase 4b), and that
  write invalidates the snapshot and moves the row's `updatedAt` like
  any other edit. A value written into those columns by hand, outside
  the publish API, invalidates nothing, as for any other column.

## v1 (additive, plus one behaviour change) — unreleased

- **The dataset record gains optional `dataNotice`**, an operator's
  notice about the data, such as "for research purposes only, not for
  operational decision making" (`docs/DATA_DISCLAIMER_PLAN.md`):
  `{ text, label?, lang?, icon? }`, all strings, with `text` required
  inside it. `dataset.schema.json`, `catalog.schema.json` and
  `feed.schema.json` regenerate with it. In the catalog and record
  responses it is appended after every existing field, so the order
  the Second Life scripts read by position is unchanged; the signed
  feed's body is RFC 8785 canonical JSON, whose keys are sorted, so
  position means nothing there and nothing reads it by position. A
  reader that ignores it misreads nothing; it shows no notice.
  **Absence claims nothing:** a record without `dataNotice` says the
  origin attached no notice, not that the data is fit for any use
  ([`README.md`](README.md) §Showing Mirrored Rows).
- **Inside the object, only `text` is required.** No `label` means the
  origin gave no short name: show the text under a heading of the
  reader's own ("Data notice"), never another notice's label. No
  `lang` means the language is not stated: mark the text's language
  unknown (`lang=""` in HTML) rather than taking the page's.
- **The schema carries no length limits, and a reader enforces none.**
  This node's rules (`label` 40, `text` 600, counted in UTF-16 code
  units, one paragraph, `lang` a BCP 47 tag) are the producer's, in
  [`CATALOG_DATA_MODEL.md`](../CATALOG_DATA_MODEL.md), and may widen.
  So a reader shows a notice past them whole (it may fold a long one
  behind a disclosure), reads a `label` or `lang` it cannot use as
  absent, removes the characters the display-line rule forbids (listed
  in Unicode terms in the data model; the breaks become a space), and
  drops the notice only when no `text` remains after that and
  trimming. A reader isolates the label and text it shows (`dir="auto"`
  or `<bdi>`) and draws a peer's attribution outside them
  ([`README.md`](README.md) §Showing Mirrored Rows). Refusing what is longer than today's limits would drop a
  notice a later node, or another implementation, is required to
  show.
- **`icon` is an open string, and the one a reader ignores rather than
  refuses.** The known values are `research`, `notice` (the default)
  and `info`. A value a reader does not know is treated as absent,
  which draws `notice`, and the notice is still shown: dropping a
  required notice over its icon would be the wrong failure. A new icon
  is therefore additive, not a version bump.
- **Behaviour change: `updatedAt` moves when a dataset's notice
  changes**, though none of the dataset's own fields did: when the
  notice it uses is reworded, when one is assigned or taken off, and,
  for a dataset nobody decided for, when the node starts or stops
  showing its default notice on such datasets, or that default changes.
  That is how a subscriber holding the old wording receives the new:
  the touched rows are delivered again past its cursor. A change
  confined to `dataNotice` across many rows is expected, not a mass
  edit.
- **After deploying:** no resync. No row carries a notice until an
  operator creates one and assigns it (or turns on the default for
  undecided datasets), and each of those writes touches the rows it
  changes.

## v1 (behaviour change, no schema change) — unreleased

- **`thumbnailLink`, `legendLink`, `closedCaptionLink` and
  `colorTableLink` are served only as absolute http(s) URLs** with no
  whitespace, double quote, angle brackets, backtick, backslash or control
  characters, and a single quote percent-encoded. A stored value that does
  not resolve to one is omitted, as an unresolved `r2:` ref already was.
  So are the `thumbnail_url` fields of `/api/v1/tours` and
  `/api/v1/featured`. Applies to `/api/v1/catalog`,
  `/api/v1/datasets/:id`, the preview route and the federation feed.
  No name, type or schema change: the fields were already optional, so
  a reader that handles their absence is unaffected. **Readers must
  still check the scheme and escape what they write:** nodes built
  before this change, and any peer, may send other strings.
- **After deploying:** the serializer change does not restamp existing
  rows. The catalog's KV snapshot key moves to `catalog:snapshot:v2`,
  so the no-cursor `/api/v1/catalog` rebuilds on its first read with no
  operator step. A feed subscriber, or a `?since=` syncer, keeps the
  values it already holds until one full resync, so ask for one if
  your node serves the feed.

## v1 (behaviour change, no schema change) — 2026-11-02

- **The feed serves `federated` rows, not only `public`.** `federated`
  is a settable dataset visibility — it has been in `dataset.schema.json`'s
  enum all along — that means "share with subscribed peers, withhold
  from the public catalog." Until now no serve path read it: the public
  catalog and the federation feed both scanned `visibility = 'public'`
  alone, so a `federated` dataset reached no one. The feed now scans
  `visibility IN ('public', 'federated')` and sorts a full page row from
  a tombstone by the same broadened predicate, so a live `federated` row
  is a full row and a retracted one a tombstone, exactly as a `public`
  row is. The public catalog is unchanged and stays public-only — the
  two predicates now differ by exactly the `federated` visibility. **No
  wire shape changes:** `feed.schema.json` is byte-for-byte the same, a
  subscriber already accepts every `visibility` the enum allows, and a
  feed gated off (the on-merge default) serves nothing either way. No
  feed has gone live yet, so there are no subscribers to carry this to:
  a first subscription is a full sync and mirrors every federated row.
  (A pre-existing incremental subscriber would pick up a federated row
  whose `updated_at` predates this only at its next full sync — serving
  an already-present row does not move its `updated_at`.)

## v1 (additive, plus one behaviour change) — 2026-10-27

- **Review corrections:** signed feeds authenticate received bytes
  before parsing and require canonical-byte equality; the README pins
  the statement, target normalization, version rules and independent
  UTF-8/float vector. Hidden ids are not emitted. Discovery readiness
  includes usable matching keys. Native STAC links are source-metadata
  `via` links, with the dataset schema profile, not alternates.
- **`feed.schema.json`** gains optional `held`: the ids of public,
  non-hidden rows on a page that the node could not serialize. A page
  with none omits it, so its signed bytes are unchanged. A reader that
  ignores it sees those rows as missing, and a full sync's sweep could
  then drop them. The README says how a subscriber keeps held rows and
  guards its sweep, and when a repaired row reaches it: only if the
  repair moves the row's `updated_at`, or at the next full sync. This
  is additive, not a change to withdrawal semantics: a tombstone, and a
  row's absence from a full sync, mean what they meant, and no
  withdrawn row can be held. Rows a reader once lost silently are now
  named; ignoring `held` gives the old outcome.
- **Reference subscriber, no wire change:** the sweep guard judges the
  counts a full sync finished with as well as those when its sweep comes
  due. A refused sweep is latched until a new full sync completes and
  replaces it. Until then it runs only when an admin accepts it, by its
  `sweep_id`, through `POST /api/v1/publish/federation/sync`
  (§Subscriber Operations), or once it would delete nothing. Peer
  operators who script that route should stop on `sweep_refused`
  rather than retry.
- **Subscriber guidance, no wire change:** README §Showing Mirrored
  Rows. A peer's `weight` must not rank its rows against another
  node's. A peer's text is untrusted input, and media is outside the
  signature. Removing a peer removes its rows.
- **`dataset.schema.json`, `catalog.schema.json`, `feed.schema.json`:**
  optional `enriched.datasetDevelopers` and `visDevelopers` arrays
  preserve every producer credit. They list producers by name, in
  byte order (case-sensitive, so `Zeta` sorts before `alpha`, and
  accented names after unaccented ones): the catalog stores no credit
  order. Singular fields keep their legacy value, the last producer in
  that order, for existing readers. Older readers ignore the arrays;
  this is additive, not a new identity or signature version. The order
  is now set by the query rather than left to the database's plan, so
  a node whose database returned another order before sees producers,
  and its catalog ETag, change once.
- **Behaviour change, not additive:** top-level `probingInfo` is now
  omitted when it holds a non-finite number or nests deeper than 60
  levels, on `/api/v1/catalog` and `/api/v1/datasets/:id` as on the
  feed. Those two used to render a non-finite number as `null` inside
  an otherwise intact object, and to serve deep nesting as stored. The
  field was already optional, so a reader that handles its absence is
  unaffected.
- **After deploying the serializer changes above:** they do not
  restamp existing rows. A subscriber needs a one-time full resync to
  receive previously stored producer credits and the new `probingInfo`
  rule without waiting for another dataset edit. And the no-cursor
  `/api/v1/catalog` keeps serving its cached KV snapshot
  (`catalog:snapshot:v1`) until the next publisher write, so either
  make one or delete that key after deploying.

- **`feed.schema.json`** — `FederationFeedBody`
  (`functions/api/v1/_lib/federation-feed.ts`). One page of
  `GET /api/v1/federation/feed`: `schema_version`, `node_id`,
  `generated_at`, `cursor`, `has_more`, `datasets[]` (each the full
  `WireDataset`, inlined) and `tombstones[]` (ids). New file; no
  existing schema changes. The route is off unless the node sets
  `FEDERATION_ENABLED=true`, and every page is signed in the
  `Terraviz-Signature` header. The signature, cursor and tombstone
  rules are in [`README.md`](README.md) §The federation feed.
- **`well-known.schema.json`** gains two optional fields:
  `abuse_contact` (string or null — the node's
  `FEDERATION_ABUSE_CONTACT`, null when unset or unusable) and
  `federation` (`{feed: boolean}` — true only when the feed answers
  200). A reader that ignores them is unaffected; a document without
  `federation` means no feed. The feed refuses to go live without an
  abuse contact (503 `abuse_contact_missing`).

## v1 — 2026-07-04

Initial published contract. Pins the wire shapes that exist today,
generated from the authoritative TypeScript interfaces:

- **`dataset.schema.json`** — `WireDataset`
  (`functions/api/v1/_lib/dataset-serializer.ts`). The per-dataset
  shape served by `GET /api/v1/datasets/:id` and carried in each
  entry of the catalog list.
- **`catalog.schema.json`** — `CatalogResponseBody`
  (`functions/api/v1/catalog.ts`). The `GET /api/v1/catalog`
  envelope (`schema_version`, `generated_at`, `etag`, `cursor`,
  `datasets[]`, `tombstones[]`), self-containing the inlined dataset
  shape.
- **`well-known.schema.json`** — `WellKnownDoc`
  (`functions/.well-known/terraviz.json.ts`). The node discovery
  document at `/.well-known/terraviz.json`.

Notes:

- `additionalProperties` is left open so the contract is
  forward-compatible with additive field growth.
- **Deferred:** the federation `feed.schema.json` — its serializer
  does not exist yet (Phase 4). STAC Core 1.1.0 uses the separate
  routes and schemas defined by the
  [metadata and STAC audit](../metadata/README.md); it does not add
  fields to the native dataset or federation-feed shapes.
