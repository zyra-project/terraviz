# Operator data notice (disclaimer) — implementation plan

**Status: draft for review.** Plan for
[#547](https://github.com/zyra-project/terraviz/issues/547), a notice
an operator can switch on and word themselves. The NOAA GSL node
needs one: its research and experimental products may not be used for
decisions about the safety of life and property, and nothing in the
app says so today. Written 2026-12-06 against `main` at `48337e7`.

The issue calls it a *disclaimer*. This plan calls the feature a
**data notice** in code and on the wire. The term covers notices that
don't disclaim anything (USGS's standard "provisional data, subject to
revision" statement is one), and it keeps the new module from being
confused with `disclosureBanner.ts`, the privacy banner, one letter
away. Where this plan says "notice", read "disclaimer".

---

## Summary

- **The notice belongs to the dataset, and the node supplies the
  default.** Each dataset either *inherits* the node's notice, which
  is the default, uses its own, or (with an editor's authority) has
  none. Inheriting rather than copying the text onto new datasets is
  the main refinement of the issue thread's proposal. The reasons are
  under [Where it lives](#where-it-lives-the-dataset-with-the-node-as-the-default).
- **Ship the node half first.** Phase 1 delivers everything #547
  requires: the operator enables one notice, and every dataset on the
  node inherits it with no per-dataset work. Phase 2 adds per-dataset
  wording and opt-outs. The data model supports both from the start,
  so Phase 2 adds no new concept.
- **The server puts the resolved notice on each dataset record**
  (`WireDataset.dataNotice`). Every entry point already fetches the
  dataset to show it, so the notice arrives with the data. There is no
  second read to fail, race or time out, and federation peers and API
  consumers get it for free.
- **On screen it is a one-line strip on the dataset's info panel**,
  showing an icon, a short label and a "Read notice" control, and it
  expands in place to the full text. It is never fully dismissible. It
  opens expanded the first time a visitor meets each wording, and is
  compact after that. It is not a top banner, a modal or a lone icon;
  the reasons are in [the UI section](#ui-design).
- **Orbit's caveat is written by the app, not by the model.** It is a
  fixed, translated line under any answer that offers, loads or
  measures a dataset with a notice. The operator's and peers' text
  stays out of the prompt.

---

## The request, and where each part lands

| #547 asks for | How this plan meets it | Phase |
|---|---|---|
| Operator-supplied text, not hard-coded | A label and text, set on the node, shown verbatim (`textContent`, never markup) | 1 |
| Enabled per node without a rebuild | Stored in D1 (`node_settings`) and read at request time | 1 |
| Default off; existing nodes see no change | Absent or disabled means no notice on any wire record or screen | 1 |
| Visible on the default globe, `?catalog=true`, embed mode, direct dataset links | One code path: the notice rides on the dataset record, and the strip renders wherever the info panel does. Embed mode keeps the info panel today, and no URL parameter can turn the notice off | 1 |
| Cannot be permanently dismissed | Collapsing it is allowed; removing it is not. The "Dataset info" view preference can't hide it either | 1 |
| Full text readable without leaving the page | An in-place disclosure, with no link-out and no modal | 1 |
| Accessible like the first-launch banner | A disclosure button announced once per wording through `#a11y-announcer`; spec below | 1 |
| Must not stack with the privacy banner or cover the catalog tabs or playback controls | Different regions (bottom-start versus top-centre). #133 is fixed first as Phase 0 | 0, 1 |
| *Nice:* text in the public node-profile response | `dataNotice` beside `features` in `GET /api/v1/node-profile`, and per dataset on the wire | 1 |
| *Nice:* VR | A label on the in-VR HUD, with the full text on a press | 3 |
| *Nice:* publisher portal | A live preview in the settings card and markers in the dataset list, rather than a visitor banner on every portal page (see [Portal](#publisher-portal)) | 1, 2 |
| *Nice:* a caveat in chat answers | An app-authored line under the answer, not a prompt instruction | 3 |
| *(Thread)* Minimise to a warning icon | Icon plus label by default, icon-only below ~400 px, always with an accessible name | 1 |
| *(Thread)* Vary per dataset, beside licensing | Per-dataset override or opt-out, in the dataset form's licensing section | 2 |

---

## Where it lives: the dataset, with the node as the default

The thread asked whether this is a dataset-level setting with a node
default. **Yes, with one change of mechanism:** the node default
should be *inherited* at read time, not *copied* into each new
dataset.

The notice describes the data, not the website. A node can host
operational and experimental products side by side, and GSL may well
carry SOS educational datasets beside its HRRR runs. A notice fixed to
the node either over-warns on those or can't be expressed per product.
So the dataset is where the truth lives, and the wire record is where
it travels.

There are three ways to give a dataset its notice:

| Approach | When the legal wording changes | Datasets that existed before the switch | Per-dataset nuance | Workflow-published datasets | Verdict |
|---|---|---|---|---|---|
| **Node only** | Takes effect everywhere at once | Covered | None: an educational dataset can't be exempted | Covered | Too blunt once a node mixes products |
| **Populate on create** (copy the node default into each new dataset, as the thread suggests) | Every existing dataset keeps the old text until someone edits it | Not covered without a backfill | Yes | Every Zyra workflow template has to carry the text | Fixes the wording at whatever it was on each dataset's creation date |
| **Inherit, with override and opt-out** *(recommended)* | Takes effect at once for every inheriting dataset | Covered | Yes | Covered with no template change | Recommended |

Copying fits licences well enough, since a licence is chosen once per
product and rarely revised in bulk. A legal notice is the opposite: an
organisation's counsel revises one paragraph and expects it everywhere
by Monday. The copy model turns that into editing 300 datasets, and
the first one missed shows last year's wording to the public.

The workflow point is specific to GSL. Its real-time products are
published by Zyra workflows (`src/types/zyra-workflow-constants.ts`
lists the metadata template fields a workflow may set, `license_statement`
among them). Under inheritance, a workflow re-publish picks up the
notice with nothing added to the template.

> **A finding along the way.** Licence and attribution are stored,
> validated in the portal, and serialized on the wire
> (`licenseSpdx`, `licenseStatement`, `attributionText`, `rightsHolder`
> in `dataset-serializer.ts`), but `dataService.wireToDataset` drops
> them, so **no rights information reaches visitors today**. Putting
> the notice "beside licensing" therefore means building a new path to
> the screen, not joining an existing one. Showing licence and
> attribution in the info panel's credits is a natural follow-up on
> the same path. It is out of scope here and recorded under
> [Non-goals](#non-goals).

---

## Data model

### The shared rules: `src/types/data-notice.ts` (new)

The module is shared by the publish API, the portal form, the
serializer and the SPA's inbound copy. That's the pattern
`node-profile-lines.ts` and `color-scale.ts` follow, so the form never
sends what the API refuses and the SPA never shows what the API would
have refused.

```ts
export interface DataNotice {
  /** Short label for the collapsed strip, shown verbatim. `null` means
   *  the app's translated default ("Data notice"). ≤ 40 characters. */
  label: string | null
  /** The full notice, shown verbatim as one paragraph. ≤ 600 characters. */
  text: string
  /** BCP 47 tag for the text, so a screen reader on a Spanish UI reads
   *  English wording in an English voice. `null` writes `lang=""`. */
  lang: string | null
}
```

- **Characters.** It reuses `DISPLAY_LINE_FORBIDDEN_CHARS` (control,
  format and bidi characters, blank-drawing letters and lone
  surrogates). The text is one paragraph: a pasted line break becomes
  a space through `cleanDisplayLineInput`, as the display lines
  already do. The rapidrefresh wording is about 270 characters, so
  600 leaves room for a second organisation's longer statement
  without inviting an essay into a strip.
- **Widen only.** As with the display lines, a stored value is
  re-checked on every read, and the portal sends the whole notice on
  every save. Tightening a rule later would let the next save quietly
  clear a legally required notice.
- **Plain text.** No markdown and no links in v1. Links in operator
  text are a phishing surface on a page visitors trust, and plain
  text goes through `textContent` with no sanitizer involved. An
  optional "learn more" URL (NWS links each experimental product to
  its product description document) is a reasonable later field. It
  is recorded as an open question.
- **`parseDataNotice(value): DataNotice | null`** is fail-closed: a
  malformed value is no notice, never a partial one. The SPA runs the
  same parse on what arrives, because a static snapshot or a peer may
  send anything (the stance `parseColorScale` takes).

### The node: `node_settings.data_notice_json` (migration `0062`)

```sql
ALTER TABLE node_settings ADD COLUMN data_notice_json TEXT;
-- { "enabled": bool, "label": str|null, "text": str, "lang": str|null }
-- NULL (every existing row) = no notice. Additive only.
```

It goes in `node_settings`, not `node_profile`, for the reasons
migration 0057 put the embedding policy there:

- **Who may write it.** `node-settings` writes are admin-only, and
  `node-profile` writes need only `isPrivileged`. A legally required
  notice is an admin's decision, as framing policy is.
- **Independent saves.** A settings PUT replaces only the sections it
  names. The profile PUT replaces every text column 0028 created and
  requires `orgName`, so a notice riding on it would be bound to
  profile saves.
- **An audit trail of the wording.** `node_settings.update` already
  writes to `audit_events`. Recording the previous and the new text
  gives the operator a dated record of exactly which wording visitors
  were shown when. That record is worth more to a federal lab than
  the feature itself.

`enabled` sits apart from `text`, so switching off keeps the wording
for when it is switched back on.

The 0057 lesson applies: the feature-toggle hot path must never
select the new column. A fork that deploys before applying 0062 must
keep its toggles, and the serializer's read of the notice gets its
own cached accessor (below).

### The dataset: two columns (migration `0063`, Phase 2)

```sql
ALTER TABLE datasets ADD COLUMN data_notice_mode TEXT;  -- NULL|'inherit' | 'custom' | 'none'
ALTER TABLE datasets ADD COLUMN data_notice_json TEXT;  -- DataNotice when mode = 'custom'
```

`NULL` reads as `inherit`, so every existing row, every workflow
publish and every import inherits without a backfill. Phase 1 needs
neither column: with no dataset setting, every local row inherits.

### Resolution: what ends up on the wire

| Dataset setting | Node notice | Row's origin | `dataNotice` on the wire |
|---|---|---|---|
| `inherit` (the default; every row before Phase 2) | enabled | this node | the node's notice |
| `inherit` | disabled or absent | this node | absent |
| `custom` | either | this node | the dataset's notice (its label, or the node's, or the app default) |
| `none` | either | this node | absent. Setting it while the node notice is enabled needs editor authority (see [Phase 2](#phase-2--per-dataset-wording-and-opt-out)) |
| mirrored from a peer, carrying a notice | either | peer | the origin's notice *(open question: also show this node's?)* |
| mirrored from a peer, carrying none | enabled | peer | the node's notice: a row this node serves never shows less than this node requires |

`custom` works with the node notice off, so a node with no node-wide
notice can still mark one experimental product. That is per-dataset
value for nodes that never enable the node switch.

---

## Wire and API

### `WireDataset.dataNotice` (additive, schema v1)

`serializeDataset` gains a resolved-notice parameter rather than a
read of its own, which keeps it pure. Its four callers each pass it:
the catalog, `datasets/:id`, the preview route and the federation
feed. The field is an object so a later `url` is additive, and it is
omitted when absent, as the licence fields are.

- `public/schema/v1/dataset.schema.json`: an optional `dataNotice`
  with `label`, `text` (`maxLength` 600) and `lang`.
- `docs/protocol/CHANGELOG.md`: an **additive** v1 entry. A reader
  that ignores it misreads nothing; it just shows no notice, which is
  the one property an old reader can't be blamed for.
- `docs/CATALOG_FEDERATION_PROTOCOL.md` and `docs/CATALOG_DATA_MODEL.md`:
  the field and its resolution rule, cross-linked in the same commit.
- The WordPress plugin regenerates `src/Contract/*` (CLAUDE.md's rule
  for any `public/schema/v1/**` change).
- **Metadata crosswalk (parked).** The standard field for this is ISO
  19115 `MD_Constraints/useLimitation` ("not to be used for
  navigation"). A STAC or ISO export could map `dataNotice.text`
  there. That is the Scientific Data Steward's call, and not needed
  for #547.

### `GET /api/v1/node-profile`

The response becomes `{ profile, features, dataNotice }`, with
`dataNotice` set to `DataNotice | null` (null when disabled). The KV
key moves to `node-profile:v5`, since the payload's shape changes. A
failed settings read already answers uncached with defaults, and
`dataNotice: null` joins that. This field is for API consumers, the
portal preview and one SPA fallback (a node building with
`VITE_CATALOG_SOURCE=legacy` gets no serializer, so the SPA applies
the node's notice to every dataset). It is not the main delivery path.

### `PUT /api/v1/publish/node-settings`

A `dataNotice` section joins `features` and `embedding`. It is
replaced whole when sent and untouched when omitted, so the portal's
cards keep saving independently. Writes are admin-only. A refused
field comes back field-shaped (`dataNotice.text`), and a write to a
database without 0062 is a 503 `migration_missing`, as 0057's is. The
audit row records the previous notice and the new one, read in the
same D1 batch as the write.

Every save busts the features, public node-profile **and catalog
snapshot** (`catalog:snapshot:v2`) caches, since the resolved notice
is baked into every catalog row.

### How fast a change reaches visitors

| Step | Bound |
|---|---|
| Save → public node-profile | Immediate (cache busted) |
| Save → catalog snapshot | Rebuilt on the first read after the bust |
| Catalog → a newly loaded page | ≤ 60 s `max-age`, plus up to 300 s `stale-while-revalidate`. The ETag is a hash of the body (`snapshot.computeEtag`), so a changed notice can't be held by a 304 |
| An already open page | On reload, or when `dataService`'s in-memory cache expires (≤ 1 h; sooner for real-time rows) |

That meets "changing the text takes effect without a rebuild" with
**about five minutes** for a new page load. A kiosk tab that never
reloads takes up to an hour. If that matters, the Orbit availability
re-check (`watchForOrbitWithdrawal`) is a ready periodic read to
extend.

### Two federation subtleties

1. **A node-notice change doesn't change any row's `updated_at`**, so
   an incremental feed subscriber, or a `?since=` syncer, keeps the
   old resolved text until its next full sync. The no-cursor catalog
   is fine, since its snapshot is rebuilt. The options are to touch
   `updated_at` on every inheriting row when the node notice changes
   (honest, since the row's metadata did change, but it may wake jobs
   keyed on it), or to document a full resync, the pattern the
   CHANGELOG already uses. The feed is gated off in production
   (federation-scoping.md, 2026-11-02 amendment), so this can be
   settled with the Federation Reviewer before it goes live. It is
   recorded as an open question.
2. **Mirrored rows.** Phase 1 treats a peer's row as inheriting this
   node's notice, which is conservative. Phase 2's dataset columns
   give the mirror step somewhere to store the origin's notice (as
   `custom`), and the resolution table above then applies.

### Failure modes, honestly

- **The dataset path can't drop the notice on its own.** The notice
  is a field of the record that draws the data, so the data can't
  arrive without it.
- **A failed read of `node_settings` while the catalog is built.**
  The catalog is served *uncached* (the stance `node-profile.ts`
  takes), so an outage costs the notice for one request, not for an
  hour of snapshot. The residual is that rows served during the
  failure carry no notice. Failing closed has no text to show, and
  refusing to serve the catalog would be worse.
- **A peer that strips the field** before re-serving a mirrored row
  defeats it. That is out of any node's control and is the reason the
  local default applies to peer rows that arrive without a notice.

---

## UI design

### Principles

1. **Attach the notice to the data, not to the app.** A notice sitting
   beside the dataset's name reads as being about that dataset. That's
   the convention operational meteorology uses: NWS puts
   "Experimental" in the product's own title and header, not in the
   site chrome. It matters most in multi-globe layouts, where one
   panel may need a notice and the next may not.
2. **Persistent, quiet, conspicuous on first contact.** It is always
   on screen while noticed data is, small most of the time, and
   unmistakable the first time each wording is met.
3. **Reveal more in place.** The full text is one activation away, in
   the same spot, so it survives a narrow embed and needs no focus
   management. This is the compact-attribution pattern web maps use
   (MapLibre's collapsed ⓘ that expands to its credits). This app
   turned MapLibre's stock control off in favour of Tools → Credits,
   which embed mode hides, so the notice can't live there.
4. **Never on a timer.** It doesn't auto-collapse or pulse
   indefinitely (WCAG 2.2.1, 2.2.2). The visitor collapses it.
5. **No preference, URL parameter or embedder can switch it off.**
   Collapsing is the only reduction available.

### The notice strip

A slim row, the first child of `#info-panel`, above `#info-header`.
It is a **sibling** of the header, not inside it: `#info-header` is
itself `role="button"` (it toggles the info body), and a button
nested in a button is invalid markup, unreachable for many assistive
technologies.

Desktop, data loaded, collapsed (the steady state):

```
┌──────────────────────────────────────────────────────────────────────┐
│ ⌂  40.0°N 105.3°W                               2026-12-06 12Z    ?  │
│                                                                      │
│                              ( globe )                               │
│                                                                      │
│  ◉ Orbit                                              ┌───────────┐  │
│ ┌──────────────────────────────────────────┐          │ ⏮ ⏪ ▶ ⏩ ⏭ │  │
│ │ ⚠ Research use only        Read notice ▸ │          │ ━━━●━━━━━ │  │
│ │ HRRR Smoke — Near Surface              ▼ │          └───────────┘  │
│ └──────────────────────────────────────────┘                         │
└──────────────────────────────────────────────────────────────────────┘
```

Expanded (on first contact with this wording, or on activation):

```
 ┌──────────────────────────────────────────┐
 │ ⚠ Research use only        Hide notice ▾ │
 │   PLEASE NOTE: The information on this   │
 │   website is for RESEARCH PURPOSES ONLY. │
 │   No data from this site should be used  │
 │   to make decisions related to the       │
 │   safety of life and property. There is  │
 │   no guarantee that data will be …       │
 │ HRRR Smoke — Near Surface              ▼ │
 └──────────────────────────────────────────┘
```

- **Anatomy.** An inline SVG caution glyph (not the ⚠ emoji, whose
  presentation varies by platform, the reason the transport buttons
  carry `︎`), the operator's label (or "Data notice"), and a
  "Read notice" / "Hide notice" toggle. Amber for caution rather than an error red, so it doesn't read as
  a broken dataset.
- **Growth is already handled.** The chat trigger and, in portrait,
  the playback controls track the info panel's height through the
  existing `ResizeObserver`s (`chatUI.updateTriggerForInfoPanel`,
  `playbackController.initPlaybackPositioning`), so the expanded
  strip pushes them rather than covering them. The expanded text gets
  a `max-height` and scrolls, so the strip plus an open info body
  can't run off a short screen.
- **Small viewports.** At ≤ 600 px or in a short embed, the label
  truncates. Below ~400 px wide it drops to the glyph and "Notice ▸",
  with the full label in the button's accessible name. Icon-only, as
  the thread suggested, is the floor, not the default (see the table
  below).

### Why not the alternatives

| Form | Screen cost | Tied to the dataset | Survives embed | Verdict |
|---|---|---|---|---|
| Persistent top banner | A permanent band across the most valuable strip of the screen; stacks with the privacy banner and the catalog tabs (#133) | No | Yes | Rejected: this is the "takes over the screen" outcome |
| Modal on load | Blocks everything | Per load | A non-dismissible modal makes an embed unusable | Rejected |
| Icon only | Minimal | Depends | Yes | Rejected as the default. A lone ⚠ reads as "something is broken"; a sighted visitor can't tell what it means without trying it; and it is unlikely to satisfy "conspicuous" in counsel's sense. Kept as the narrow-viewport floor |
| Watermark on the canvas | Covers data; not text to a screen reader | Yes | Yes | Rejected on screen. Reconsidered for **screenshots**, where it is the only form that travels (Phase 4) |
| Tools → Credits entry | None | No | Hidden by embed mode | Not always visible, and needs navigation |
| **Strip on the info panel** *(recommended)* | One line collapsed | Yes | Yes (embed keeps the info panel) | Recommended |

### First contact and returning visitors

- **Expanded once per wording per browser.** On a disclaimed dataset's
  first load, the strip opens expanded if this browser hasn't seen
  this exact wording. A hash of label, text and language is kept in
  `localStorage`, the versioned-key pattern `voiceNotice.ts` uses per
  engine, so a reworded notice is shown in full again everywhere.
  After that it is compact.
- **Returning visitors always see the strip**, which meets #547's
  "including for returning visitors". The full text is one click away.
- **Locked-down storage** (private mode, some school devices): it
  opens expanded on every first dataset load of the page's life. This
  errs the opposite way to the privacy banner, which treats unwritable
  storage as "seen" so as not to nag. Here, over-showing is the safe
  failure.

### The "Dataset info" preference

The Tools menu's *Dataset info* toggle (`viewPreferences.infoPanelVisible`)
hides the info panel today. When the dataset on screen carries a
notice, switching it off hides the header and body but **keeps the
strip**, with the dataset's title in the strip's accessible name. The
preference still declutters; it just isn't a way to hide a required
notice. The tooltip on that toggle says so.

### Multi-globe layouts

- The strip shows while **any** visible panel's dataset carries a
  notice, not only the panel the info panel is describing. With a
  node default every notice is the same text, so the strip reads
  "Research use only · panels 2, 3".
- Each panel with a notice carries the glyph on its viewport
  indicator, and `globeLabel` adds the label to the globe's accessible
  name ("Panel 2 of 4: HRRR Smoke, Research use only").
- Distinct notices across panels (a peer's row beside a local one) are
  listed one per line in the expanded strip, each naming its panels.
  This is rare, but the resolution table makes it possible.

### Catalog mode, the hero panel, and Map/Timeline

In `?catalog=true` the globe is hidden until a dataset is chosen, so
what is on screen is the catalog itself. Each dataset with a notice
shows the label as a small text marker in the browse card's metadata
row, not over the thumbnail, where it would compete with the picture
the visitor is choosing by. The card's detail view shows the full text. The
"Right now" hero card gets the same marker, which matters on a node
like GSL's, where the hero can be a real-time experimental run. The Map
and Timeline views show it in their per-dataset tooltips.

Telling visitors before they load is the better experience as well as
the compliant one: the label is information they can use to choose.

### Embed mode and direct links

Both load the dataset through the same path, and `embed.css` hides the
tools, help, home and chat but not the info panel, so the strip
appears with no embed-specific code. `docs/EMBED_URL_GRAMMAR.md` gets
a sentence: embed mode keeps the data notice, and no parameter removes
it. One honest limit: a host page can crop its `<iframe>` so the
bottom-start corner is off-screen. No node can prevent that, and the
grammar says so.

### Coexisting with the privacy banner (and #133)

The privacy banner sits top-centre and the strip bottom-start, so
they don't overlap. On a first visit both may appear. The strip's
announcement is queued behind the banner's (`announcePolite` gathers
announcements made in one frame, a line each), and the strip doesn't
move focus. #133, the banner covering the catalog tabs, is unrelated
to the notice but named in #547, and its fix is small enough to land
first ([Phase 0](#phase-0--fix-133)).

### Accessibility specification

| Concern | Decision |
|---|---|
| Role | A disclosure: `<button aria-expanded aria-controls="data-notice-text">`. The full text is a plain region, not a live region |
| Name | "Research use only. Show the full notice", from the translated template and the operator's label |
| Text | Written with `textContent`, carrying `dir="auto"` and `lang` from the notice (`""` when unset), the way `writeNodeLine` writes the tagline |
| Announcement | Once per wording per page, with the dataset-loaded announcement: "HRRR Smoke carries a notice: <full text>". After that, the label alone is appended. Never repeated on repaint |
| Focus | Never moved by the strip. Expanding and collapsing keep focus on the button |
| Timing | No timers and no auto-collapse; any pulse respects `prefers-reduced-motion` and stops after first show |
| Contrast | Label ≥ 4.5:1 on the glass surface, glyph ≥ 3:1, `forced-colors` mapped to `CanvasText` / `ButtonText` |
| Target size | ≥ 24×24 CSS px (WCAG 2.5.8), 44 on coarse pointers |
| Reflow | At 320 CSS px or 400% zoom, the text wraps and scrolls inside its `max-height`; nothing clips horizontally |
| RTL | Logical properties throughout (`check:css-logical`); the operator's text takes its own direction from `dir="auto"` |
| Operator text in capitals | Shown as entered (#547). The portal hint notes that sentence case is easier to read and is read more naturally by some screen readers. A hint, never an edit |

### Localisation

The app's own strings go through `t()`: the default label, "Read
notice" and "Hide notice", the accessible-name and announcement
templates, the panel list, the catalog marker's name, the Orbit
caveat, and the portal card. Each template with a placeholder gets an
`_explanations.json` entry. The operator's label and text are shown
verbatim in every locale, like the tagline. `lang` exists so a
translated UI still voices the notice in its own language.

---

## Orbit (Phase 3)

#547 asks for a short caveat in chat answers. **The caveat should be
a fixed line rendered by `chatUI`, not an instruction to the model.**

- **Reliable.** A model told to add a caveat will sometimes not. A
  line rendered under every assistant message that *offers*, *loads*
  or *measures* a dataset with a notice is always there. That covers
  the `<<LOAD:…>>` action buttons and the analysis tools
  (`probe_value`, `summarize_region`, `find_extremum`). Reading values
  off experimental data is the closest Orbit comes to "a decision
  about life and property".
- **Safe.** A dataset's notice can come from a federated peer, which
  makes it external content. CONTRIBUTING.md §LLM Integrations: "external
  content in model input is data, never instructions." Keeping the
  text out of the prompt removes the injection surface entirely.
- **Covers the fallback.** The local keyword engine goes through the
  same rendering, so the caveat survives quota exhaustion and a
  disabled LLM, which a prompt instruction would not.
- **Needs no clearance route.** Orbit's system prompt is unchanged, so
  the Communications Clearance route that a prompt change triggers
  doesn't fire.

The line itself: "*Research use only* — this dataset carries a notice.
**Read it**", where the button expands the strip. No new LLM call is
made, so `docs/AGENT_SDK_EVALUATION.md` and
`docs/LLM_INTEGRATION_OPPORTUNITIES.md` are unaffected.

## VR (Phase 3)

`vrHud` already draws a warning `notice` under the title (for a
dataset that didn't load). The data notice takes a second line, the
label with the glyph. A press on it opens the full text on a
`CanvasTexture` panel, the pattern `vrTourOverlay` uses. The
dataset-missing notice keeps priority on its line, since a grey
placeholder globe is not the data the notice describes.

## Publisher portal

- **Phase 1: the "Data notice" card on `/publish/node-profile`.** It
  follows the Embedding card's precedent: stored in `node_settings`,
  shown on the profile page, with its own Save that PUTs
  `{ dataNotice }` alone, editable by admins and read-only for others.
  It has an Enable switch, a label (counter at 40), the text (counter
  at 600), an optional language, and a **live preview rendered by the
  SPA's own module**, collapsed and expanded, so what the admin
  approves is pixel-for-pixel what visitors get. The hint carries the
  sentence-case advice and says the change reaches visitors within
  about five minutes.
- **Phase 2: markers.** The dataset list and dataset detail show which
  notice applies (*node*, *custom* or *none*).
- **Not a visitor banner on every portal page**, as #547's
  nice-to-have imagines. The portal's audience writes the notice, and
  a permanent strip across their working surface would be noise they
  learn to ignore. The preview and the markers answer the question an
  author actually has ("what will visitors see on this dataset?").
  Shannon may see it differently; recorded as an open question.

---

## Phases

Each phase is shippable and reviewable on its own. Phase 1 alone
closes #547's acceptance criteria.

### Phase 0 — fix #133

`disclosureBanner.ts` adds `body.disclosure-banner-visible` on show
(banner and badge) and removes it on dismiss and dispose.
`browse.css` offsets `.catalog-tabs` below the banner while it is set,
with the existing portrait-mobile split. This is the remediation #133
itself recommends.

- **Tests:** banner unit tests assert the class lifecycle; a first-launch
  `?catalog=true` screenshot scene, desktop and mobile.
- **Review:** `Section 508 Accessibility Specialist`.

### Phase 1 — the node notice, end to end

Three PRs, in this order. The first can merge dark, since nothing
renders until the second.

**1a. Data, API and wire.**
- `src/types/data-notice.ts`: type, limits, `parseDataNotice`, and a
  test.
- `migrations/catalog/0062_node_data_notice.sql` and
  `schema/catalog-schema.sql`.
- `node-settings-store.ts`: read and write the section, a KV-cached
  accessor for the serializer kept off the features hot path, and
  validation.
- `publish/node-settings.ts`: the section, the 503 without 0062, the
  audit row with previous and new text, and cache busts including the
  catalog snapshot.
- `node-profile.ts`: `dataNotice`, and KV key `v5`.
- `dataset-serializer.ts` and its four callers: the resolved-notice
  parameter, and an uncached catalog when the notice read fails.
- `public/schema/v1/dataset.schema.json`, `docs/protocol/CHANGELOG.md`,
  `docs/CATALOG_FEDERATION_PROTOCOL.md`, `docs/CATALOG_DATA_MODEL.md`,
  `docs/BACKEND_MODULES.md` rows, `scripts/build-protocol-schemas.ts`
  if the schema is generated there.
- **Tests:** validator edge cases (limits, forbidden characters,
  widen-only reads); serializer resolution (enabled, disabled, absent);
  the PUT (admin-only, field errors, migration missing, audit, busts);
  the public profile shape and the degraded path; and that the catalog
  is not cached after a failed notice read.

**1b. The public SPA.**
- `src/types/index.ts`: `Dataset.dataNotice`. `dataService.wireToDataset`:
  re-parse on the way in. A `legacy` catalog source falls back to the
  node-profile notice.
- `src/ui/dataNoticeUI.ts` (new): strip, disclosure, versioned memory
  and announcement. `datasetLoader.ts` mounts it, and the info panel
  keeps the strip under the Dataset info preference.
- `viewportManager.ts`: indicator glyph, the `globeLabel` addition and
  the any-panel rule. `browseUI.ts`, `heroPanelUI.ts`, and the
  Map/Timeline tooltips: catalog markers.
- `src/styles/data-notice.css` (new), `locales/en.json`,
  `locales/_explanations.json`, `docs/EMBED_URL_GRAMMAR.md` (the
  "keeps the notice" sentence), and CLAUDE.md module-map rows.
- **Tests:** unit tests for state, memory, accessible names,
  announcement once per wording, and the preference interaction.
  Screenshot scenes for a dataset with a notice (collapsed and
  expanded, desktop and mobile), a catalog card, an embed, a 2-up
  layout with one panel noticed, and a tour (to check the tour UI
  doesn't cover the strip). A smoke assertion that the strip is
  present and expands by keyboard.

**1c. The portal card.** `src/ui/publisher/components/data-notice-card.ts`
(new), mounted by `pages/node-profile.ts`, with the live preview from
`dataNoticeUI`, a fixture-backed scene and a smoke assertion.

**Phase 1 acceptance** (#547's own list):
- Setting off: no `dataNotice` on any record, nothing rendered, and
  screenshot diffs against `main` are empty.
- Setting on: the strip on the default globe, `?catalog=true` (cards,
  then the globe), `?embed=1` and `/dataset/<slug>`, for first-time
  and returning visitors.
- The full text is readable in place.
- Changing the text shows on a newly loaded page within about five
  minutes, with no rebuild.

### Phase 2 — per-dataset wording and opt-out

- `migrations/catalog/0063_dataset_data_notice.sql` (mode and JSON),
  publish validation in the dataset mutations, the serializer's
  resolution table, and the mirror step storing a peer's notice as
  `custom`.
- `dataset-form.ts`: a **Data notice** fieldset in *Licensing &
  attribution*, with three options. *Use this node's notice* (preview
  shown, the default); *use a different notice for this dataset*
  (label and text); *no notice for this dataset*. Leaving *inherit*
  while the node notice is enabled needs `content.publish.any`
  (editor or admin). Authors see why the option is disabled. Whether
  a custom notice needs the same authority is an open question.
- Portal markers in the dataset list and detail. The Zyra workflow
  metadata template does **not** gain the field: inheriting needs
  nothing, and a workflow quietly opting a product out is the wrong
  default.
- **Review:** see [Review routing](#review-routing). This phase
  touches a migration on `datasets` and the publish API, both
  high-scrutiny.

### Phase 3 — Orbit and VR

The app-authored caveat in `chatUI` for load actions and analysis
results, and the HUD line and text panel in VR, as described above.

### Phase 4 — the notice travels with the data

These are the places a visitor takes the data *off* the page, where a
notice that exists only on screen is lost. Each is for Shannon to
want or not:

- **Screenshots** (`screenshotService`): a caption strip with the
  label and text when noticed data is captured. This is where a
  watermark-like form earns its place.
- **Zip downloads** (`zipDownloadService`): a `NOTICE.txt` beside the
  data.
- **Share text** (`shareService`): the label appended.
- **Desktop offline downloads:** the Rust `DownloadedDataset` index
  stores `title` but no metadata, so an offline view would lose the
  notice. Carry it in the index (`Desktop App Engineer` review).
- **Parked:** the Second Life exhibit card (it already reads dataset
  records, so it could show the field) and the ISO 19115
  `useLimitation` crosswalk.

---

## Non-goals

- **The idle Earth.** With no dataset loaded, the screen shows NASA's
  Blue Marble basemap, not the node's data, so the notice doesn't
  show there. *(To confirm with Shannon.)*
- **Output windows and the web output page** (`src/output/`, SOS
  spheres, domes, Second Life). They render a texture for a physical
  surface with no chrome by design. The operator sees the notice in
  the control window; a physical installation uses its own signage.
- **A visitor acknowledgement or click-through.** Acknowledgement
  ("I agree") is a terms-of-use mechanism with consent semantics,
  well beyond a notice. If counsel requires it, that is a separate
  design.
- **Telemetry.** No event for showing or expanding the notice. If one
  is wanted later, it goes through `analytics-reviewer` and the
  checklist like any other event.
- **Licence and attribution display** (the finding above). It is a
  natural follow-up on the same wire-to-screen path, but not part of
  #547.
- **Markdown or links in the notice** in v1 (see Data model).

---

## Open questions

For Shannon (#547):

1. **Scope of the GSL notice.** Does "the information on this website"
   cover every dataset the node serves, including imported SOS
   educational content? The plan assumes yes: inherit by default,
   with Phase 2 opt-outs.
2. **Who may opt a dataset out, or reword its notice?** The proposal
   is that opting out needs an editor or admin. Should a custom
   wording need the same authority?
3. **Re-expansion cadence.** Once per wording per browser (proposed),
   once per visit, or on every dataset load?
4. **Should screenshots, downloads and shares carry the notice**
   (Phase 4)?
5. **Is a "learn more" link wanted** (NWS-style, to a product
   description page)? It would be a later field.
6. **The portal:** is the preview and markers approach acceptable in
   place of a banner on portal pages?
7. **Language:** should the text's language be set by the operator,
   or default to English?

For the maintainer:

8. **Peer rows that carry their own notice:** show the origin's alone,
   or the origin's and this node's? The proposal is the origin's
   alone, falling back to this node's when the origin sends none.
9. **Feed propagation:** touch `updated_at` on inheriting rows when
   the node notice changes, or document a full resync? This must be
   settled before the feed goes live.
10. **Naming on the wire:** `dataNotice` (proposed, neutral) or
    `disclaimer` (the issue's term)?

---

## Review routing

From CLAUDE.md's table, by phase. Phase 0 and 1b are UI; 1a and 2
touch high-scrutiny paths, which get their specialist **plus** the
`Code Reviewer`, and the PR states whether a human outside the loop
reviewed it.

| Touches | Reviewer(s) | Phase |
|---|---|---|
| `src/ui/**`, `src/styles/**` | `Section 508 Accessibility Specialist` | 0, 1b, 1c, 2, 3 |
| `migrations/**`, `schema/catalog-schema.sql` | `Code Reviewer` (migration first: CI applies migrations to remote D1 on push to `main`) | 1a, 2 |
| `dataset-serializer.ts`, `public/schema/v1/**`, `docs/protocol/**`, `docs/CATALOG_FEDERATION_PROTOCOL.md`, a migration on `datasets`, `docs/EMBED_URL_GRAMMAR.md`, `src/services/dataService.ts` inbound copy | `TerraViz Federation Reviewer` | 1a, 1b, 2 |
| `functions/api/v1/publish/**` | `Application Security Engineer`, `API Platform Engineer`, plus `Code Reviewer` | 1a, 2 |
| `dataset-form.ts`, `locales/en.json` | `Science Communicator` | 1b, 2 |
| `src-tauri/**` (offline index) | `Desktop App Engineer` | 4 |
| Any other code | `Code Reviewer` | all |

The WordPress plugin's `src/Contract/*` regeneration follows 1a.

---

## Files at a glance

| Phase | New | Changed |
|---|---|---|
| 0 | — | `src/ui/disclosureBanner.ts`, `src/styles/browse.css`, scenes |
| 1a | `src/types/data-notice.ts`, `migrations/catalog/0062_node_data_notice.sql` | `node-settings-store.ts`, `publish/node-settings.ts`, `node-profile.ts`, `dataset-serializer.ts` and callers, `schema/catalog-schema.sql`, `public/schema/v1/dataset.schema.json`, `docs/protocol/CHANGELOG.md`, `docs/CATALOG_*`, `docs/BACKEND_MODULES.md` |
| 1b | `src/ui/dataNoticeUI.ts`, `src/styles/data-notice.css` | `src/types/index.ts`, `dataService.ts`, `datasetLoader.ts`, `viewportManager.ts`, `browseUI.ts`, `heroPanelUI.ts`, catalog Map/Timeline UIs, `locales/en.json`, `locales/_explanations.json`, `docs/EMBED_URL_GRAMMAR.md`, CLAUDE.md, scenes |
| 1c | `src/ui/publisher/components/data-notice-card.ts` | `pages/node-profile.ts`, scenes, fixtures |
| 2 | `migrations/catalog/0063_dataset_data_notice.sql` | dataset mutations, serializer, federation mirror apply, `dataset-form.ts`, portal list and detail |
| 3 | — | `chatUI.ts`, `vrHud.ts` (and a text panel) |
| 4 | — | `screenshotService.ts`, `zipDownloadService.ts`, `shareService.ts`, `src-tauri/src/download_manager.rs` |
