# Operator data notice (disclaimer) — implementation plan

**Status: draft for review.** Plan for
[#547](https://github.com/zyra-project/terraviz/issues/547), a notice
an operator can switch on and word themselves. The NOAA GSL node
needs one: its research and experimental products may not be used for
decisions about the safety of life and property, and nothing in the
app says so today. Written 2026-12-06 against `main` at `48337e7`.

**Revised 2026-12-06** after the maintainer answered the first open
question: GSL's wording covers only datasets built on research-grade
data. Operational datasets (from NODD, from SOS and the like) may need
no notice, or a different one. The first draft had every dataset
inherit one node-wide notice. This revision replaces that with a
library of named notices that datasets are assigned to, with none by
default.

**Revised again 2026-12-06** after Shannon's review on
[#548](https://github.com/zyra-project/terraviz/pull/548):
- **Undecided datasets.** A node option shows the default notice on
  datasets nobody has decided for, and the publish rule is enforced
  on the server.
- **Tours.** The strip survives a tour on a small screen.
- **The output page.** The public output page and the Second Life
  exhibit carry the notice.
- **GSL's wording.** Seed data and figures use GSL's dataset-scoped
  wording rather than the rapidrefresh site-wide text.

His answers to the open questions are recorded under
[Open questions](#open-questions).

**Revised a third time 2026-12-06** with the Federation Reviewer's
answer to how a changed notice reaches peers: touch `updated_at` on
the rows whose notice changed, under the conditions in
[Propagating a change](#propagating-a-change-touching-updated_at), and
at the costs listed there. The review also reshaped the wire field:
its own type, no schema length limit, and last in the record.

**Phase 0 shipped 2026-12-08** in
[#549](https://github.com/zyra-project/terraviz/pull/549): #133 is
fixed, and the first-launch banner is announced to screen readers. The
maintainer heard it read reasonably in NVDA with Chrome. Not tried:
JAWS, VoiceOver, and the Safari mouse-click focus return outside unit
tests. What it left for later is under [Phase 0](#phase-0--fix-133).

**Phase 1a implemented 2026-12-07** (data, API, wire, CLI). Where the
code settled something this plan left open, or differs from its
wording, the plan now says what the code does:
- **One join, not two.** The read path resolves the notice id first
  (`RESOLVED_DATA_NOTICE_ID_SQL` in `catalog-store.ts`: the assigned
  id, else the default for an undecided row when the option is on) and
  joins `data_notices` once on it. The bulk assignment uses the same
  expression to choose the rows it touches, and the dataset write uses
  it for the removal guard. The library and option writes restate the
  rule for the one case each can change (rows assigned the entry, or
  undecided rows while the default shows), and tests hold each
  restatement to the read path.
- **Readers are lenient; `parseDataNotice` is the producer's.** The
  fail-closed parse binds this node's writes and its read-back of its
  own notices, where widen-only keeps it safe. A reader, the public
  app's inbound copy in 1b and the mirror in Phase 2, cannot hold
  another producer, or a later build of this one, to today's bounds
  without dropping a notice it may be required to show. So a reader
  enforces no length, reads an unusable `label` or `lang` as absent,
  removes forbidden characters, and drops a notice only when no text
  remains ([`protocol/CHANGELOG.md`](protocol/CHANGELOG.md)). This
  settles a contradiction the Federation Reviewer raised between
  "the SPA runs the same parse" and "the bounds may widen", in favour
  of widening; it is the maintainer's to reverse.
- **`"none"` is *No notice* on the wire; `null` is not.** A read gives
  an undecided dataset and one marked *No notice* the same
  `data_notice_id: null`, so a form that saves every field it read
  would decide every undecided dataset it touched if `null` meant *No
  notice*. So the API takes `"none"` (never a notice id, since ids are
  ULIDs) for *No notice*, and `null` only takes an assigned notice off
  (recorded as *No notice*); against no assigned notice it changes
  nothing, and on create it leaves the dataset undecided.
- **The change gate counts what visitors saw.** Taking a notice off,
  or replacing it with another library entry, needs an editor or admin
  when the dataset showed one before the write: its assigned notice,
  or the default an undecided dataset shows while the option is on, a
  create included. Without the default an undecided dataset shows, an
  author could clear the node's default by creating or saving a
  dataset as *No notice*, or trade it for a milder entry. Giving a
  dataset a notice where none showed, or keeping the one it shows, is
  open to anyone who may edit it. It was the removal gate until question 18 (2026-12-13) extended it
  to swaps, and the decisions recorded before that keep the old name.
- **A write holds the notice it read.** An update's `WHERE` requires
  the dataset's choice and the notice it shows to be what the route
  read, since the change gate and the audit row's change were both
  judged against them. A notice assigned or taken off, or a default
  set or moved, between the read and the write refuses it: 403 when
  the change gate no longer passes, else 409 `concurrent_update` on
  `data_notice_id`. Without this, a save sending back the notice it
  read would restore it over another admin's change, with a fresh
  decision stamp and no change in the audit row. A change in place
  when the write ran and undone before the server looked again (a
  default turned on, then off) is refused too, since nothing was
  written; sending the same request again is safe. A create that makes
  a choice holds the default an undecided dataset shows the same way
  (`INSERT … SELECT … WHERE`), since a new dataset is undecided until
  it lands, and is refused with nothing written by the same rule:
  without it, an author could mark a dataset *No notice* in the moment
  an admin turned the default on (found in review).
- **A service token may never take a notice off or replace it.** It holds
  `content.publish.any`, which the plan's "editor or admin" did not
  reckon with, and is held to an author's rule instead. 1a first let
  it on create, for the snapshot importer marking SOS content *No
  notice*, but a leaked token could then delete a dataset and create
  it again as *No notice*, slug and `legacy_id` included, since the
  gate reads only the row being written (found in review). The
  maintainer dropped the exemption (2026-12-09, question 17). The
  importer still marks new rows *No notice* while the node shows no
  default, since nothing showed on them before; while it shows one,
  `import-snapshot --data-notice=none`, or naming any entry but the
  default, is refused up front, and the rows are imported undecided
  and assigned their notice afterwards by an admin. (Importing with the option off is not offered: while it is
  off, any author or token may mark every undecided dataset *No
  notice*, and those stay that way when it is turned back on.) With
  the option on this closes a token's delete-and-recreate. It does not
  close the wider gap, since the gate reads only the row being
  written: with the option off a token can still delete a draft or
  retracted dataset that held a notice and create it again as *No
  notice*, and with it on or off it can give a dataset's data to a
  row marked *No notice* and hide the original. The maintainer
  accepted that gap and asked that the audit show it: every dataset
  audit row records the notice of the row it touches, and what ties
  that row to the one that took its place (question 19).
- **An entry the library cannot read cannot be assigned.** An entry a
  hand edit has left without usable text, label or language (the
  library's `problem: 'unreadable'`) shows visitors nothing, so
  assigning it would take a notice off where the change gate cannot
  see it. A dataset write and the bulk assign refuse it as a field
  error, `unreadable` (found in review; the maintainer, 2026-12-09,
  question 17), except a dataset write naming the entry the dataset
  already holds, which changes nothing visitors see: refusing it would
  block every edit to that dataset, since the form sends every field.
  The check is made at the server's read and not held in the write, so
  a hand edit landing between the two is an accepted residual: the
  check is a TypeScript parse that cannot move into SQL, and no API
  write can store an unreadable entry. Text or a label made only of
  characters that draw nothing alone (joiners, directional marks,
  combining marks) counts as empty, in the write rules and the parse
  alike (found in review, before any notice was stored).
  An entry whose only fault is an icon this build does not draw is
  marked `problem: 'unknown-icon'` and may be assigned, since a reader
  draws it with the default icon. A library save that leaves `lang`
  out keeps the stored one, so a stored language that is not a tag is
  a field error on `lang` there, rather than a 200 that repaired
  nothing.
- **The decision stamp moves only when the choice does,** so the
  form's every-field save keeps the original decider. The bulk assign
  stamps every row it names, since that is a fresh decision.
- **The bulk assign is whole or nothing, and safe to retry.** An
  unknown dataset is named by its index (`datasetIds[N]`), and so is
  one deleted between the check and the batch, which then writes
  nothing; a notice deleted before the batch is refused as unknown.
  The cap is on the array as sent, `assigned` counts distinct
  datasets, and sending the same body again repeats only the decision
  stamp.
- **Which audit rows are in the batch.** The library writes and the
  bulk assign write theirs in the same batch as the change, with the
  previous wording, or each dataset's previous choice and the notice
  it showed. In 1a a single dataset's choice (`dataset.create`,
  `dataset.update`) was audited after the write, best effort, like
  the rest of the publisher API, since no visitor saw a notice before
  1b and the record was of decisions. 1b moved every dataset audit
  row into its write's batch (the maintainer, 2026-12-09; see
  [Publish API](#publish-api)). The node options
  (`node_settings.update`, `{ previous, next }`) are still audited
  after the write.
- **The publisher API returns the decision.** Dataset responses on
  `/api/v1/publish/datasets` carry `data_notice_id`,
  `data_notice_decided_at` and `data_notice_decided_by`, which the
  public wire never does.
- **`dataNotices` needs both keys** on `PUT node-settings`, since the
  section is replaced whole. Its one 409 is `no_default_notice`;
  `default_in_use` is the library routes'. The condition is in the
  upsert itself, so a default deleted mid-write cannot slip through.
- **The CLI** sends a metadata file's `data_notice_id` as written, so
  `"none"` is *No notice* there too, and `import-snapshot
  --data-notice` applies to the rows it creates, never to rows already
  imported. The importer reads the library and the option before it
  creates anything, and refuses a run the publish rule would refuse
  row by row, which would otherwise leave a draft behind for every
  row. It also refuses an id the library does not hold, listing the
  library either way. Against a node with no library, without 0062
  or on a build from before data notices, it needs no flag and
  refuses one.

**Phase 1c implemented 2026-12-12** (the portal). The three follow-ups
1a left for it are done (the `?notice=` filter, the form sending only
a changed choice, the form reading the notice refusals). Where the
code settled something, or differs from this plan's wording:
- **One read for every surface.** `src/ui/publisher/data-notice-library.ts`
  reads the library and the node's options together; null (no 0062,
  an older deploy, a failed read) leaves every surface as it was
  before 1c, which is safe because the server enforces the publish
  rule and the change gate whatever the portal shows. The form, the
  list's column and filter, and the detail row appear only once the
  library holds an entry; the card appears with an empty library, so
  an admin can write the first one.
- **No output-page switch on the card yet.** The output page reads it
  only from 1d, and a switch that does nothing would mislead (the
  maintainer, 2026-12-12). A save of the undecided option sends the
  stored `output` back unchanged.
- **The icons are shown, not sampled.** Each icon radio carries its
  glyph in the strip's colour, and the one live preview under the
  editor draws the chosen icon in a real strip, rather than three
  sample strips side by side.
- **The drawer is a region inside its entry, not a modal.** It opens
  under the entry it assigns, focused on its heading. It reads every
  lifecycle (a draft needs a decision before it can publish as much as
  a live row does), only the undecided ones by default, 200 rows a
  page and strictly (a failed page is a failed read, and a read the
  page cap stopped says so), lists up to 50 at a time with a title
  search, and offers the entry or *No notice*. Delete is disabled up
  front with its reason beside it (in use, or the default undecided
  datasets show), and asks before it deletes.
- **The card keeps its own state and focus.** The draft, the drawer
  and the undecided pick are the card's, so a repaint for one save
  redraws the rest as the admin left it, and a write that answers late
  (its library read included) does not pull focus out of an editor or
  drawer the admin has since opened, or back from wherever else on the
  page they went. Its one status line sits near the top, outside the
  repainted part. The undecided option will not save when the node's settings
  could not be read, since it sends `output` back as read.
- **Wording.** The undecided choice reads *Show no notice* (this plan
  says *Show nothing* above), to match *No notice* in the dataset
  form, and its legend is *Undecided datasets*. Every "within about
  five minutes" says that a page already open, such as a kiosk, may
  keep the old wording until it reloads.
- **`?notice=` alone lists every lifecycle**, under an *All* tab that
  exists only while a notice filter is set. That is what the card's
  usage links open. A tab the address named keeps the filter; on a tab
  that only defaulted to Drafts, a filter opens *All*. The filter
  applies on an *Apply* button rather than on the select's change, and
  the new list's count is said once it draws. The
  tab counts are counted within it. On the server, anything that is
  not an id (a ULID), `none` or `undecided` is a 400 `invalid_notice`,
  so a typo such as `None` is said rather than read as an empty list,
  and the portal sends what the address holds and shows that refusal.
  A filter on a node without 0062 is a 503 `migration_missing` while
  the unfiltered list keeps working.
- **A field-shaped 403 reaches the form.** `src/ui/publisher/api.ts`
  sends a 403 carrying `errors: [...]` to the validation path, so the
  change gate's refusal lands under the select; any other 403 stays
  a server error. `sectionForField` maps `data_notice_id` to the
  licensing step; `metadata` stays unmapped, since no step holds it.
- **The WordPress plugin needs no change yet.** Its
  `PublishClient::list_datasets` passes only `status`, `cursor` and
  `limit`, and its dataset body never carries `data_notice_id`, so it
  cannot send a stale `null`. Follow-up 2's rule applies the day it
  saves a dataset it read.
- **Screenshot budget 45 to 47** (the maintainer, 2026-12-12): scenes
  for the form's field and the Node profile card, which sit behind a
  step or a click no other scene takes. The list's column and filter
  ride on `publish-datasets`; the drawer and the filtered list are
  covered by smoke instead.

**Phase 1d implemented 2026-12-12** (the output page, the exhibit card,
the info script and the output-page switch), merged as
[#578](https://github.com/zyra-project/terraviz/pull/578). Where the code settled
something, or differs from this plan's wording:
- **The output page learns the setting from the public node profile.**
  `GET /api/v1/node-profile` gains `dataNotices: { output }`, read only
  for a dataset whose record carries a notice, and before its manifest,
  so a refused dataset's media is never asked for. A setting the page
  can't read is a failure and never `allow`, so a node that refuses
  never has a noticed dataset on its page because one read failed; the
  page retries as it does any failure. The profile leaves the key out,
  uncached, when the node can't read its setting, and reads `allow` on
  a node without 0062. Its cache key moves to `node-profile:v5`, so no
  entry from before the key existed is read as "unknown". Choosing the
  public profile over a new route was 1d's call, and the maintainer's
  to reverse.
- **The page rechecks every five minutes** while a dataset is up or
  refused: the record and the setting, past the browser's HTTP cache,
  never the media. So a notice assigned or edited, or the switch
  turned, reaches a page left running at an exhibit within about five
  minutes, and a refused dataset comes back when the switch allows it.
  A recheck that fails keeps the last answer. Without this, a kiosk
  page would hold the old answer until it reloaded.
- **Refusing is not reported.** It is the node's setting working, so
  the page's telemetry (`webTelemetry`) sees nothing; a setting read
  that fails on the first load reports through the existing codes
  (`http`, `bad_response`, `network`).
- **The caption's direction is `noticeDirection(lang)`**, the 1b
  strip's (`rtl` for a right-to-left language, else `auto`), rather
  than `dir="auto"` alone, so an Arabic notice that opens with a
  product name still reads right to left. The icon, direction and
  operator-text helpers moved to `src/ui/dataNoticeMarkup.ts`, since
  the output bundle stays clear of the i18n runtime `dataNoticeUI`
  imports. The caption is built in script, so `output.html` is
  unchanged. While it shows, a letterboxed picture moves to the top
  (`object-position: 50% 0`) and the caption takes the black below.
- **The Second Life token is `SecondLife/`**, read from source: the
  Linden viewer (`develop`) and Firestorm (`master`) both build their
  media browser's user agent in `LLViewerMedia::getCurrentUserAgent`
  as Chromium's plus `SecondLife/<version> (<channel>; <skin> skin)`.
  The page tests `\bSecondLife\/\d`. **Checked in-world** on 12
  December 2026, in Firestorm 7.2.4 (80712, CEF 139), by step 12 of the
  exhibit README's smoke test: the globe drew no caption and Chrome, on
  the same address, did; the floating text carried the label and About
  gave the notice first. Linden Lab's viewer is not yet checked. The
  same step read the info script's memory with a 597-character notice:
  **at most 63 KB** of 64 at first, on a 1.7 KB card whose 498-character
  abstract the script then dropped. So the card sends none of an
  abstract the script would drop, and keeps one that fits its share
  whole; that card is now 1.2 KB, and after a reset the script read at
  most 59, as it did before notices. That was 1d's info script; the
  kiosk's handling joined it later (#507), whose smoke step 13 reads
  it again.
- **The card's label cap is 120 bytes**, and a card with a notice the
  text can't fit sends the label with `truncated: true`. Under
  `refuse` the menu and the tags leave the dataset out as well as the
  card saying `showable: false`, and a refused card still carries the
  notice and says `noticeRefused: true`, so the info script can tell
  its owner why without guessing (a dataset can be unshowable for other
  reasons).
- **The info script** puts the label under the title, cut only so the
  title keeps its 32 bytes, and says the notice first in *About*,
  ahead of the abstract and of an owner's notecard, which may not carry
  it. The abstract gets what the notice's text leaves of the 500
  characters *About* gives (none under 100), so *About* gives at most
  640 characters of the three, against 500 before, and the script holds
  a notice of up to 600 beside a card while reading it. It had about
  5 KB to spare at its busiest, so step 12's memory reading, with the
  longest notice, is a gate rather than a number. It reads the
  card once per choice, so a notice changed later reaches the floating
  text when the dataset is next chosen.
- **The switch saves on its own**, like the undecided option, and each
  sends the other's stored value, so only one of the two saves is out
  at a time. Its saved message says output pages
  follow within about five minutes, including ones already open, which
  the recheck makes true.
- **Screenshot budget 47 to 48** (the maintainer, 2026-12-12) for
  `data-notice-output`, the caption on the output page. The switch
  rides on `publish-node-profile-notices`. A smoke check holds the
  page's wiring end to end: the caption in a browser, none with a
  Second Life user agent, and on a refusing node no caption and no
  manifest read.

**Phase 4b implemented 2026-12-13** (zip downloads, and the Analyze
panel's CSV), the first of [Phase 4](#phase-4--the-notice-travels-with-the-data),
which now letters its steps in Shannon's order: 4a screenshots, 4b zip
downloads, 4c share text, 4d desktop offline downloads. Where the code
settled something, or differs from this plan's wording:
- **4a has nothing to caption, and stays that way** (the maintainer,
  2026-12-13). `screenshotService` captures for two callers only, and
  neither hands a visitor an image: the feedback form's capture goes
  to the node's own operators and already contains the strip (it
  renders the page), and Orbit's vision capture, of the globe alone,
  goes to a model, which is Phase 3's ground. The app has no
  screenshot a visitor can save. An operating-system screenshot of the
  window has the strip in it whenever noticed data is on screen; a crop
  of the globe alone loses it, which only a watermark on the canvas
  could prevent, rejected on screen [above](#why-not-the-alternatives).
  A "save image" action with the notice drawn in was offered and
  declined; if one is built later, it carries the notice.
- **An export the plan missed: the Analyze CSV.** Tools → Analyze
  saves the numbers of a noticed dataset (statistics, transect, zonal
  profile) as a file, which takes the data off the page as surely as a
  zip does. Each export now has `data_notice_label` and `data_notice`
  rows right under `dataset`, the operator's words verbatim. The label
  row is left out for a notice without a label rather than filled with
  the app's translated "Data notice", since the header's keys are fixed
  English for whatever reads the file; like `source_units`, the rows
  appear only when they apply. The numbers, the title and the notice
  all come from the dataset whose pixels are on the primary panel: after
  a failed load the panel keeps the previous picture under the requested
  row, and the export used to label those numbers with the row's title,
  which with notices would have put one dataset's notice, or none, on
  another's numbers (found by Copilot's review). Until the panel
  settles, Analyze has nothing to measure. Verbatim includes a leading `=`, `+`,
  `-` or `@`, which a spreadsheet opens as a formula; defusing it would
  change the operator's words everywhere else, so it is left for
  Phase 2, where the words may be a peer's. Orbit's analysis tools read
  the same frame through a second source and are left to Phase 3.
- **The CSV gained a UTF-8 byte order mark,** for every export, not
  only noticed ones, as the portal's CSVs already have: Excel reads a
  file without one in the machine's ANSI code page, which garbles a
  notice in another script (and `µg m-3`, and accented titles). The
  cost is that a reader decoding plain `utf-8`, Python's `csv` without
  `utf-8-sig`, sees the mark on the first key.
- **`NOTICE.txt`** sits at the archive root. It holds the label (or
  "Data notice" for a notice without one, as on the page), the full
  text, then one translated line: the notice *was shown* with the
  dataset when it was downloaded on a date (month spelled out), and the
  dataset's page, on the next line, says whether it has changed since.
  The line claims nothing for the notice beyond that; the operator may
  reword or remove a notice, and a file opened months later must not
  read as current (from the `Science Communicator`'s review). The date
  is the manifest's `downloadedAt`, so the two files agree. The
  operator's words are not wrapped or cut, even though older Notepad
  opens with word wrap off and shows the text as one long line: a hard
  wrap breaks words in scripts without spaces and splits sentences for
  a screen reader reading by line. It is UTF-8 with a byte order mark
  and CRLF line endings, for older Windows Notepad. A plain-text file
  cannot mark the notice's language or direction, so a screen reader
  reads it in its default voice and an always left-to-right editor
  lays a right-to-left notice out left to right; `manifest.json` keeps
  `lang`.
- **`manifest.json` carries it too,** as `dataNotice: { label, text,
  lang }`, so a script reading the archive needn't parse the text file.
  Neither counts as data: an archive whose every data asset failed is
  refused as before, rather than produced holding only a notice.
- **The dialog says the archive always carries it,** in a sentence
  under the list of files ("Always included: the notice shown with this
  dataset (NOTICE.txt), and manifest.json, …"), which is the Start
  button's description. `manifest.json` used to be a disabled checkbox
  in the list; the first draft added the notice the same way, and the
  `Section 508 Accessibility Specialist` found that a keyboard user
  tabbed past it, a screen reader called it "unavailable", its
  "always included" was below legible contrast, and the longer name
  was cut at 400 % zoom. Both ways into the dialog, the browse card and
  the info panel, already show the notice.
- **Not covered:** the info panel's thumbnail link, a plain
  `<a download>` of the publisher's image. Captioning it would mean
  fetching and redrawing an image that is usually on another origin,
  where browsers ignore `download` and open the image instead.
- **Found, not fixed:** the zip dialog's focus handling, which predates
  notices. It does not move focus into itself on open or back to the
  opener on close, and every re-render (a checkbox toggled, the size
  estimate arriving) replaces its markup and drops focus to the page.

**Phase 4c implemented 2026-12-13** (share text). Where the code
settled something, or differs from this plan's wording:
- **The label, after the message.** Share now sends `Check out
  "HRRR-Smoke" on Terraviz. Data notice: RESEARCH PURPOSES ONLY`, the
  operator's label verbatim; never the full text, which the link opens
  on (question 7). "Data notice", not the strip's "Notice": the message
  goes out in the visitor's voice with no strip beside it, and a bare
  "Notice:" reads as the sender's own warning or an email footer (from
  the `Science Communicator`'s review). A notice without a label (a
  peer's, from Phase 2) sends "Read the data notice at the link."
  instead. The message is built by `buildDatasetShareText` in
  `shareService.ts`, so it is tested apart from the menu, and the
  menu's `getCurrentDataset` names `dataNotice` in its type, so a host
  that narrows what it returns cannot drop it unseen.
- **Spanish falls back to English** for a noticed dataset's message
  until Weblate translates the two new strings, where it sent Spanish
  before. Every other notice string is untranslated in Spanish too,
  and whole-sentence strings translate better than a Spanish sentence
  with an English one joined on.
- **What it cannot reach.** A share target that keeps only the link
  and drops the message (some do), and the clipboard fallback, which
  copies the bare link so that a pasted link still opens in an address
  bar. In both, the link is what travels, and it opens on the notice.
  The label is not wrapped in direction isolates, which a share target
  may draw as boxes. The cost: a right-to-left label ending in neutral
  punctuation, with the link appended after it, can show that
  punctuation on the wrong side. The title has never been isolated
  either.
- **Not changed:** the Web Share `title`, which stays the dataset's
  title; share sheets show it as a heading and many drop it.

**Phase 4d recorded 2026-12-13, with no code** (desktop offline
downloads; the maintainer, 2026-12-13, choosing among recording it,
a notice marker in the downloads panel, and `NOTICE.txt` written
beside each cached download). The plan assumed an offline view built from the
Rust `DownloadedDataset` index, which would lose the notice since the
index stores only the title. No such view exists:
- **The desktop cannot show a dataset without the catalog.** Boot
  fetches it (`dataService.fetchDatasets`) and fails without it, and
  the desktop keeps no copy between launches, so the app does not
  start offline at all. Every view of a downloaded dataset is a
  catalog `Dataset`, notice included, whose media `datasetLoader`
  reads from the local cache instead of the network. The strip shows
  as it does online.
- **The index names files and nothing else uses it.** `downloadUI`
  lists each entry's title, kind and size, with a delete button; no
  path loads a dataset from it.
- **The cache folder is app storage, not an export.** The files sit in
  the app's data directory for the app to play, as a browser cache
  does; the zip download (4b) is the export, and it carries the
  notice.
- **If an offline catalog is ever built,** from the index or from a
  stored copy of the catalog, it must carry each dataset's notice: the
  index would need the notice stored at download time, and a stored
  catalog already has it.

**Phase 3a implemented 2026-12-13** (Orbit), the first half of
[Phase 3](#phase-3--orbit-and-vr), which now letters its steps 3a
Orbit and 3b VR. Where the code settled something, or differs from
[the Orbit section](#orbit-phase-3):
- **The line opens the text in the reply, not the strip.** The section
  had "**Read it**" expand the strip. An offered dataset is not on the
  globe, so the strip holds no notice for it; and for one that is,
  opening the strip under Orbit is what closes Orbit where the two do
  not both fit (question 26), taking the visitor out of the
  conversation they were reading. So the line is a disclosure button,
  as the strip's is, and the operator's text opens under it in its own
  language and direction. The strip is unchanged and still shows a
  loaded dataset's notice as before.
- **The strip's words, nothing new to translate.** The line is the
  icon, the label and "· for HRRR Smoke", then "Read full notice": the
  way the strip names a notice that is not the header's, with the same
  strings (`dataNotice.forDataset`, `dataNotice.toggle.*`). The
  section's "this dataset carries a notice" sentence was not needed
  once the line names the dataset, and a reply that offers three
  datasets would have needed three of it. One line per wording, naming
  every dataset in the reply that carries it.
- **Which datasets, read from the app's own actions.** Load and Load
  frame buttons, a measurement card's dataset, and the ones no action
  names, which the reply now records (`noticeDatasetIds`): a dataset
  it loaded by itself (the `auto-load` path names none in its
  actions), and those whose actions the chat removes when the visitor
  presses Load, so the line outlives the press. A reply that only
  mentions a dataset in its prose, or one whose measurement the tool
  refused, gets no line: the app cannot tell which dataset prose
  means, and a refused reading has no card. The card
  gains `datasetId`, taken from the measured frame's own options, never
  from app state, for the reason the card's `dataset` title already
  is; it is not on the model's list of fields
  (`docentModelFields.ts`), since an internal id in model input
  invites the model to print it. A
  card saved in a session before this names no dataset and draws no
  line, rather than guessing. All three analysis tools reach the card,
  `probe_value` included.
- **Load buttons say the label.** A Load button in a reply for a
  noticed dataset is named "Load HRRR Smoke. Notice: RESEARCH PURPOSES
  ONLY", as the "Right now" card's is (`dataNotice.loadWithLabel`).
  A Load frame button does not: its name is built from the frame's
  display name by another template, and naming the notice there would
  need a new string. The line under the reply names it either way.
- **Accessibility, as reviewed.** The text opens inside the chat's
  `role="log"`, so a screen reader reads it out as it opens; that is
  what the press asked for, and is kept. A button's name is one
  string in one language, so the label's `lang` does not reach it,
  though the visible label and the opened text keep theirs. The chat
  replaces its whole log at the end of every reply, and rewrites a
  streaming reply's text and actions on every token (both older than
  this phase), so the line keeps its own open state, puts focus back
  without scrolling on the button a redraw replaced, stops the chat
  scrolling to the bottom while a line has focus, and is swapped
  during streaming only when it changed. In Windows high-contrast
  mode the icon takes the button's colour. Not checked with a real
  screen reader (NVDA, JAWS, VoiceOver).
- **Found, not fixed here: the strip wraps badly at large text.** At
  200 % text the strip's label can break mid-word in a narrow panel,
  the defect the review found in the first draft of the chat line,
  which wraps by word and lets its action move to the next line
  instead. The strip is Phase 1b's and unchanged here. *Fixed in the
  [Phase 3 follow-ups](#phase-3-follow-ups).*
- **Screenshot budget 49 to 50** (the maintainer, 2026-12-14) for
  `data-notice-orbit`: Orbit's reply offering the noticed fixture
  dataset, with its line opened to the operator's text. Orbit's
  search and the model's reply are stubbed (`orbitNoticeFixtures`),
  because the catalog fixtures' trailing passthrough would otherwise
  send both through the dev server's proxy to the live node.
- **The model sees only listed fields** (the maintainer, 2026-12-14:
  "docentService sends the model only fields on an explicit
  allowlist", in its own PR). Built after 3a and 3b merged: every
  tool result goes into the model's input through `forModel`
  (`docentModelFields.ts`), which copies the fields listed for that
  tool and drops the rest, so a field added later stays out until
  someone lists it. That covers every `tool` message and the
  `[RELEVANT DATASETS]` block, the search the app runs before the
  model's first round. It replaced a strip of named fields from the
  value tools' results, which the 3a security review suggested
  turning round, and also covers the search and featured tools, which
  had passed the node's JSON to the model whole. Each list is the
  shape the system prompt already describes, so the prompt is
  unchanged. The one field that stopped reaching the model is the
  search tool's `degraded` flag, which is for the app. Not covered,
  and found by the review: the injected blocks and the system prompt's
  Current View write catalog text in raw, so a title holding a newline
  and `]` can close its block and open a fake one. Every Orbit tool is
  a UI action checked against the catalog, so the risk is a false
  statement in Orbit's voice, not a write; it grows with peer rows
  (Phase 2), so it is tracked separately.
- **The prompt is unchanged**, so the Communications Clearance route
  for a prompt change does not fire, and no new LLM call is made.
- **Spoken replies say the short version** (the maintainer,
  2026-12-14: "read the short version and indicate somehow more
  information is available"). When Orbit's voice reads a reply as it
  arrives (Speak replies aloud, which a hands-free exhibit runs with),
  it then says "Please note:" and each notice's label and datasets,
  the words the line's button is named with
  (`dataNotice.spokenInChat`), and once after them where the full
  text is, naming the button by its visible words: "For the full
  text, look below my answer on the screen and choose Read full
  notice." (`dataNotice.spokenWhere`; the button's name ends the
  sentence, since a voice gives it no quotation marks). "Please note" keeps the label from being
  heard as more of Orbit's answer; naming the button keeps the
  pointer from resting on position alone (WCAG 1.3.3), and lets a
  voice-control user say it.
  - **When.** Once per notice and dataset, so a second dataset under a
    wording already said is named too, since silence would read as
    "no notice". Again after ten minutes, because an exhibit's
    conversation is not cleared between visitors, and once a
    conversation would warn only the first. Ten minutes is the
    maintainer's, confirmed 2026-12-14. A notice counts as said
    when its sentence finishes, so one cut off by Stop or a new
    question is said the next time. A reply's own speak button reads
    its notices every time, since pressing it asks to hear that reply
    whole.
  - **Not read after an answer: the operator's full text.** It can
    run to several sentences, and a voice saying it after every first
    answer would be talked over or switched off. A blind visitor at an
    exhibit without a screen reader therefore could not reach it;
    *the [Phase 3 follow-ups](#phase-3-follow-ups) read it when a
    visitor opens the line.* A spoken request ("read the notice") is
    not handled.
  - **Language.** The label is said by Orbit's voice, in the voice's
    language, which need not be the label's.
  - **Owed on real voices**: how all-capital labels and acronyms
    (HRRR) are pronounced, and how auto-speak sits beside a screen
    reader reading the chat's log (two voices, which predates this).

**Phase 3b implemented 2026-12-13** (VR), the second half of
[Phase 3](#phase-3--orbit-and-vr). Where the code settled something,
or differs from [the VR section](#vr-phase-3):
- **A bar under the HUD, not a second line in it.** The section put
  the label on a second line under the title. With a video loaded the
  title column is about a third of the HUD wide, too narrow for a
  40-character label, and a label is never cut, so it would have
  shrunk to nothing; the value readout also takes that line whenever
  the controller aims at the globe, which in VR is most of the time.
  So the notice has a bar of its own, the HUD's full width, riding on
  the HUD: each notice's icon and label, "· panel 2" in a multi-globe
  layout, the datasets it covers where the HUD's title does not name
  them, and "Read full notice" ("Hide full notice" while open) at the
  end, so the bar says it can be pressed. The whole bar is the press
  target. It lists up to four notices and counts any more ("+1")
  beside the action.
- **Nothing shrinks, nothing is cut.** The first draft shrank the
  label to fit and ellipsised the panel's last line at its floor; the
  reviews found that unreadable at the HUD's real distance, which is
  1.5 to 1.7 m (the session places it from the globe), not the 1 m a
  comment in `vrHud.ts` gives. The bar's label is now 38 px (about
  0.75 degrees) and its second lines 32 px, and a label wraps, so the
  bar grows a line at a time (the comment was corrected in the
  [Phase 3 follow-ups](#phase-3-follow-ups)). The session moves the tour strip down
  by as much as the bar reaches, along the HUD's own down axis (it
  tilts toward the viewer), since a strip overlapping the bar takes
  presses meant for "Read full notice"; a drop in world height alone
  still overlapped from a standing viewer's eye.
- **The text panel opens above the HUD and turns pages.** A press on
  the panel turns to its next page, and on the last closes it; a mark
  in its corner says which (an arrow or a cross), with "1/2" when
  there is more than one page. A notice a page, at the largest of 34,
  32 and 30 px at which each fits; a notice too long for a page at
  30 px carries on to more pages, its label repeated on each, rather
  than going smaller; the datasets it names flow with its text rather
  than repeating. It stays above the AR Place button, and draws over
  the browse panel, so a press where the two overlap is the panel's.
  The bar draws over the browse panel too and takes a press there,
  giving way only to a tour strip button. It is the tour overlays' pattern (a `CanvasTexture` on a
  plane), drawn by its own module (`vrDataNotice.ts`), since the
  overlays' word wrap cuts a word wider than the panel, which is every
  line of a Chinese or Japanese notice.
- **Every notice on the globes, not only the primary's.** The HUD
  speaks for the primary globe, but the section's single line would
  have left a secondary globe's data without its notice. The bar and
  panel take what the 2D strip shows (`noticesOnScreen`), the
  primary's first.
- **The dataset-missing warning keeps priority**, as the section
  said: while it shows, the bar is hidden and the panel closed.
- **Words and direction.** The strip's strings throughout, so nothing
  new is translated. A canvas has no `dir="auto"`, so the operator's
  text takes its language's direction where it is right to left, else
  its first letter's, which is what `auto` does; titles, and a label
  inside a phrase in the app's language, are isolated as the strip's
  `<bdi>` isolates them. Lines break where `Intl.Segmenter` finds word
  boundaries, which covers Chinese, Japanese and Thai, never inside a
  character, and closing punctuation stays at a line's end. Checked in
  Chromium with English, unlabelled, Arabic, Thai and Japanese notices
  across four panels, in a left-to-right and a right-to-left layout;
  that check caught an English label drifting away from its icon in a
  right-to-left layout, now fixed.
- **Not checked on a headset.** Owed before this is called done:
  whether the bar and panel read comfortably at that distance, the
  canvas's choice of Chinese and Japanese glyphs (it sets `ctx.lang`
  where the browser supports it), how the isolate characters render,
  and how often a press meant for Exit VR lands on the bar.
- **Open question: the first sight of a notice in VR.** In 2D the
  strip opens expanded the first time this browser meets a wording,
  and remembers the wording as seen. When a dataset is loaded from
  VR's browse panel, the strip still does that, behind the headset
  view, so the first sight is spent where the visitor cannot see it;
  the VR panel never opens on its own. Opening the VR panel on a
  wording's first sight would fix that; it is left for Eric to decide,
  since an unasked panel over the globe is its own cost. *Decided
  2026-12-14 (the maintainer): it opens on its own, once per wording;
  see the [Phase 3 follow-ups](#phase-3-follow-ups).*
- **Found on the way: the value readout did not redraw on its own.**
  The HUD's change check left the readout out, so a new reading only
  appeared when something else on the HUD changed. Fixed here, since
  the bar touched the same check.
- **A press on the bar or panel counts as a HUD tap** in the existing
  `vr_interaction` `hud_tap` gesture, which records no action, so
  notice presses are indistinguishable from play, mute, browse and
  exit taps in that count; no telemetry was added or changed. Noted
  beside `hud_tap` in `docs/ANALYTICS_QUERIES.md`. *From 2026-12-14 a
  notice press is its own `notice_tap`; see the
  [Phase 3 follow-ups](#phase-3-follow-ups).*

<a id="phase-3-follow-ups"></a>
**Phase 3 follow-ups implemented 2026-12-14**, on the maintainer's
answers to the questions 3a and 3b left open (2026-12-14), in one
change:
- **The VR panel opens on its own, once per wording.** The first time
  this browser meets a wording in VR, on a globe whose dataset it is,
  the text panel opens by itself at that notice's first page; after
  that the bar's "Read full notice" opens it. The memory
  of wordings met is VR's own (`sos-data-notice-seen-vr`, the strip's
  hashed keys under another name), since a dataset loaded from VR's
  browse panel opens the 2D strip behind the headset and would
  otherwise spend the first sight there. It waits for the HUD to show,
  so the loading scene does not spend it, and for the data: not while
  the HUD says the dataset did not load, and not for a picture still
  up while another loads, which is the strip's rule too. A dataset
  counts as the globe's from the moment it is asked for, not when its
  pixels arrive, again as in the strip: mid-session (a load from VR's
  browse panel) the panel can open while the previous picture is
  still showing, and for a load that then fails, since the HUD hears
  of a failed load only at session start. With several notices new to
  VR it marks them all as met and opens at the first; the others are
  on its later pages. It opens during a tour as well, over the lower
  globe; a tour's own panels draw in their own places.
- **A notice press is a `notice_tap`.** Presses on the bar and the
  panel are their own `vr_interaction` gesture value, so `hud_tap` is
  back to the HUD's buttons. A new value of an existing field, so no
  positions move and the schema version is unchanged (the
  maintainer's call), so the window in which `hud_tap` also counted
  notice presses is recorded beside the gesture in
  `docs/ANALYTICS_QUERIES.md`. Each value has its own 30-a-minute cap,
  as every gesture does. It counts presses, not reads, and the panel's
  first sight now takes none.
- **Orbit reads the full text when the line is opened.** With Speak
  replies aloud on, opening a notice's line under a reply has Orbit's
  voice read the operator's text, a sentence at a time, as written
  (not through the reply's spoken-form projection). The press asked
  for it, so it stops whatever the voice was saying, as a reply's own
  speak button does; closing that line stops it, and closing another
  does not. Like an answer, it holds the hands-free microphone and
  ducks the dataset's audio while it speaks (ORBIT_VOICE_PLAN §9.1),
  and so does a reply's speak button now, which never did: without
  it, an open mic heard the notice read and sent it as a question,
  and a line opened while an answer was speaking left the microphone
  held and the audio ducked after both had finished (found by the
  code, accessibility and privacy reviews). Copilot's review then
  found four more, all fixed: a microphone-button capture still open
  when a read starts is ended, its text left in the input unsent; a
  new question drops a cancelled read's hold, which a browser that
  never reports the cancelled sentence would otherwise hold for up to
  a minute; the cloud voice no longer plays a sentence whose audio was
  still being made when it was cancelled (true of answers too, before
  this); and a sentence longer than 300 characters is read in pieces,
  cut after a clause mark where one falls late enough, since the cloud
  voice refuses over 2,000 and a peer's notice has no length bound.
  Clearing the chat stops a read, so it cannot count as said in the
  next conversation. Read to
  the end, it
  counts as said, so the short version is not said again for those
  datasets for ten minutes. It is read in Orbit's voice and language,
  as the short version is, which need not be the notice's. Nothing is
  reported for it: `voice_interaction`'s `trigger` names an answer
  read on its own or a speak button, and this is neither; and Stop
  during it is not counted as a barge-in, which means an answer cut
  short (found by the analytics review, which a first draft got
  wrong). A screen
  reader also reads the opened text from the chat's log, so a visitor
  running both hears it twice, out of step. That is new with this
  change: before it, opening the line put one voice on it (only a
  reply was read twice, 3a's note). It is owed in the screen-reader
  check below.
- **HUD buttons no longer take a press while the HUD is hidden.** A
  raycast ignores `visible`, so under the loading scene a press could
  land on Exit VR, play, mute or browse unseen, and the ray's dot
  stopped on the hidden HUD. Both now skip it while hidden.
- **A peer's long label no longer runs off the VR panel.** The panel
  repeated a notice's label whole on every page it continued on; a
  reader takes a peer's label longer than the portal's 40 characters,
  and one taller than a page drew past the panel's foot. A label now
  flows onto the next page like the text, and a continuing page
  repeats its first three lines, the last cut with an ellipsis. A
  label the portal allows is repeated whole, as before.
- **The strip wraps by word at large text.** The strip's "Read full
  notice" takes a line of its own, at the end edge, once beside it the
  labels would be narrower than 10 em (about a dozen letters, in the
  strip's own text size), and a label breaks inside a word only where
  that word is wider than the whole line. Checked in Chromium at
  100, 150 and 200 % text in the 340 px panel: before, 200 % broke
  every word of "RESEARCH PURPOSES ONLY" and 150 % broke
  "EXPERIMENTAL"; after, none, with the action on its own line from
  150 %. The accessibility review then found three things the change
  had broken or left, all fixed and re-rendered: a dataset title of
  one long word ("MERRA2_400.tavg1_2d_aer_Nx") ran out of the panel
  at 200 %, since `break-word` does not count as a break when an
  inline block sizes itself (it now breaks inside the panel); a
  translation of "Read full notice" longer than a line ran out of it
  (it now wraps inside its own line); and in strip mode, where the
  panel sizes to its content, the default label "Data notice" pushed
  the action onto a second line at 100 % (a label shorter than 10 em
  now asks only for its own width, so it stays on one).
- **Privacy policy.** `docs/PRIVACY.md` now names presses on the VR
  HUD's buttons and on a data notice among the VR gestures, and the
  memory of notices already seen (in 2D and in VR) among what stays on
  the device.
- **Corrected:** the comment on `HUD_POSITION` in `vrHud.ts`, which
  gave the HUD's place as 1 m away; the session places it from the
  globe every frame, about 1.5 to 1.7 m away.
- **Still owed on a headset**, as for 3b: whether an unasked panel
  over the globe reads as help or as clutter, and whether visitors
  can close it. The panel's own close is the cross on its last page,
  so from an earlier page it takes a press per page, and a grab aimed
  at the lower globe can land on it; the one-press close is the bar's
  "Hide full notice", across the HUD. The accessibility review
  suggests the first press on a panel that opened by itself close it;
  left for the headset check to decide.
- **Still owed with a screen reader** (NVDA, JAWS, VoiceOver): opening
  a line with Speak replies aloud on, where the reader and Orbit read
  the same text at once (above).

The issue calls it a *disclaimer*. This plan calls the feature a
**data notice** in code and on the wire. The term covers notices that
don't disclaim anything (USGS's standard "provisional data, subject to
revision" statement is one), and it keeps the new module from being
confused with `disclosureBanner.ts`, the privacy banner, one letter
away. Where this plan says "notice", read "disclaimer".

---

## Summary

- **The node keeps a small library of named notices, and each dataset
  is assigned one or none.** GSL's research notice is one entry; a
  different warning for another class of data is another. A dataset
  holds a *reference* to its notice, never a copy, so when counsel
  rewords a notice every dataset using it changes at once. A dataset
  has no notice unless one is assigned, so operational and SOS
  datasets are untouched. The reasons are under
  [Where it lives](#where-it-lives-a-node-library-assigned-per-dataset).
- **Forgetting is the risk that opt-in creates, and the plan guards
  against it.** A node can show its default notice on every dataset
  nobody has decided for, so *No notice* becomes the explicit
  exception; GSL will turn this on. Without that option, the server
  refuses to publish a dataset on a node with notices until someone
  chooses a notice or *No notice*, whether the publish comes from the
  portal, the CLI or an import. Either way nothing reaches visitors
  showing nothing by accident. Existing datasets show as *not decided*,
  an admin can assign a notice to many datasets at once, a notice in
  use can't be deleted, and only an editor can take a notice off a
  dataset or replace it with another.
- **The server puts the resolved notice on each dataset record**
  (`WireDataset.dataNotice`). Every entry point already fetches the
  dataset to show it, so the notice arrives with the data. There is no
  second read to fail, race or time out, and federation peers and API
  consumers get it for free.
- **On screen it is a one-line strip on the dataset's info panel**,
  showing an icon, a short label and a "Read full notice" control, and it
  expands in place to the full text. It is never fully dismissible. It
  opens expanded the first time a visitor meets each wording, and is
  compact after that. It is not a top banner, a modal or a lone icon;
  the reasons are in [the UI section](#ui-design).
- **The output page and Second Life carry it too.** The public output
  page draws a caption in an ordinary browser, the Second Life exhibit
  shows the notice from its card, and a node can keep noticed datasets
  off the output page entirely.
- **Orbit's caveat is written by the app, not by the model.** It is a
  fixed, translated line under any answer that offers, loads or
  measures a dataset with a notice. The operator's and peers' text
  stays out of the prompt.

---

## The request, and where each part lands

| #547 asks for | How this plan meets it | Phase |
|---|---|---|
| Operator-supplied text, not hard-coded | Named notices (label and text) in a node library, shown verbatim (`textContent`, never markup) | 1 |
| Enabled per node without a rebuild | Stored in D1 and read at request time; a notice shows on the datasets it is assigned to | 1 |
| Default off; existing nodes see no change | An empty library, or a dataset with no notice assigned, means no notice on any wire record or screen | 1 |
| Visible on the default globe, `?catalog=true`, embed mode, direct dataset links | Whenever a dataset with a notice is displayed. One code path: the notice rides on the dataset record, and the strip renders wherever the info panel does. Embed mode keeps the info panel today, and no URL parameter can turn the notice off | 1 |
| *(Thread)* Only research-grade datasets; operational ones may need none or a different warning | No notice by default, several named notices, assignment per dataset | 1 |
| Cannot be permanently dismissed | Collapsing it is allowed; removing it is not. The "Dataset info" view preference can't hide it either | 1 |
| Full text readable without leaving the page | An in-place disclosure, with no link-out and no modal | 1 |
| Accessible like the first-launch banner | A disclosure button announced once per wording through `#a11y-announcer`; spec below | 1 |
| Must not stack with the privacy banner or cover the catalog tabs or playback controls | Different regions (bottom-start versus top-centre). #133 is fixed first as Phase 0 | 0, 1 |
| *Nice:* text in the public node-profile response | Each dataset's notice on its own wire record (`dataNotice`), which is what an API or federation consumer needs. With notices assigned per dataset, a node-wide value would say nothing about any particular dataset | 1 |
| *Nice:* VR | A label on the in-VR HUD, with the full text on a press | 3 |
| *Nice:* publisher portal | The notice library card with a live preview, a notice picker in the dataset form and markers in the dataset list, rather than a visitor banner on every portal page (see [Portal](#publisher-portal)) | 1 |
| *Nice:* a caveat in chat answers | An app-authored line under the answer, not a prompt instruction | 3 |
| *(Thread)* Minimise to a warning icon | Collapsed to one line of icon plus label (two lines on a narrow screen), always with an accessible name. Not icon-only, which says too little to be conspicuous. The icon is chosen per notice (a flask for research notices, a circled exclamation otherwise), not a warning triangle, which reads as a hazard alert on this globe (see [The icon](#the-icon)) | 1 |
| *(Thread)* Vary per dataset, beside licensing | Assigned per dataset, in the dataset form's licensing section | 1 |
| *(Review)* The public output page | A caption outside Second Life, the notice on the exhibit card, and a node setting that keeps noticed datasets off the output page (see [The output page](#the-output-page-and-second-life)) | 1d |
| *(Review)* A dataset nobody decided for must not show nothing | A node option that shows the default notice on undecided datasets, and a server-side publish rule (see [Undecided datasets](#undecided-datasets-the-nodes-choice)) | 1 |

---

## Where it lives: a node library, assigned per dataset

The thread asked whether this belongs on the dataset with a node
default. It belongs on the dataset. What the node supplies is the
*wording*, not a default that every dataset gets. GSL's research
notice applies only to datasets built on research-grade data;
operational datasets from NODD, and SOS content, need no notice or a
different one. So the node keeps a library of named notices, each
dataset refers to one of them or to none, and nothing is assigned
until someone assigns it. What an *undecided* dataset shows meanwhile
is the node's choice: nothing, or the node's default notice
([below](#undecided-datasets-the-nodes-choice)).

The ways to give a dataset its notice:

| Approach | When a notice is reworded | Operational datasets | A second, different warning | Verdict |
|---|---|---|---|---|
| **One node-wide notice** | Changes everywhere at once | Wrongly carry the research notice | Not possible | Rejected: GSL's notice doesn't cover every dataset |
| **Inherit the node notice, with opt-out** (this plan's first draft) | Changes at once for inheriting datasets | Each needs an editor to opt it out, so the common case becomes the exception | Free text per dataset, which fixes that wording in place | Superseded by the answer above |
| **Copy text on create** (the thread's first proposal) | Each dataset keeps its old text until someone edits it | Fine, if nothing is copied | Copy different text | Rejected: fixes legal wording at each dataset's creation date |
| **Library of named notices, referenced per dataset** *(recommended)* | Changes at once for every dataset referencing it | No notice unless assigned, or marked *No notice* where the node shows its default on undecided datasets | Another library entry | Recommended |

**Reference rather than copy** is the part of the first draft that
survives. A legal notice is revised centrally: counsel rewords one
paragraph and expects it everywhere by Monday. With copies, that means
editing every dataset, and the first one missed shows last year's
wording to the public. With references, an admin edits one library
entry.

**There is no free-text notice on a dataset.** A dataset that needs
wording of its own gets a library entry, even if only that dataset
uses it. Every notice's wording then lives in one admin-owned place,
with one audit trail, and can be revised without opening datasets.

**Workflows need nothing.** A Zyra workflow publishes into a dataset
that already exists (`target_dataset_id`), and the runner's PATCH
sends only the fields in its metadata template
(`cli/zyra-publish-from-dispatch.ts`). A notice assigned to that
dataset in the portal survives every re-publish, so GSL's HRRR runs
are assigned once and stay assigned. `METADATA_TEMPLATE_ALLOWED_FIELDS`
does not gain the field. The publish rule below doesn't reach them
either: it runs on the draft-to-published step (`publishDataset`), and
a run PATCHes a dataset that already exists through `updateDataset`.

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
sends what the API refuses. The SPA reads more leniently than the API
writes (below), since a notice may come from a peer or a later build
held to wider bounds.

```ts
export interface DataNotice {
  /** Short label for the collapsed strip, shown verbatim. ≤ 40
   *  characters. Required in this node's library, and unique there
   *  ignoring case, because with several notices the label is what
   *  tells them apart on screen. `null` only on a peer's notice, which
   *  shows the app's translated default ("Data notice"). */
  label: string | null
  /** The full notice, shown verbatim as one paragraph. ≤ 600 characters. */
  text: string
  /** BCP 47 tag for the text, so a screen reader on a Spanish UI reads
   *  English wording in an English voice. Set on each notice by the
   *  operator, `en` by default. `null` only on a peer's notice that
   *  sent none, which writes `lang=""`. */
  lang: string | null
  /** Which icon the strip draws (see "The icon"): 'research' (flask),
   *  'notice' (circled exclamation, the default) or 'info' (circled i).
   *  An unknown value is ignored as if absent, and absent draws
   *  'notice', so the set can grow. The notice itself is never dropped
   *  over its icon. */
  icon: 'research' | 'notice' | 'info'
}
```

- **The wire has its own type.** `DataNotice` is the parsed,
  in-memory shape. What the serializer emits is a separate
  `WireDataNotice { text: string; label?: string; lang?: string;
  icon?: string }`: optional fields are omitted rather than `null`,
  the serializer's convention, and `icon` is a plain string. The
  schema is generated from the TypeScript types, and a literal union
  there would come out as a closed `enum`, which would make a fourth
  icon a breaking change (Federation Reviewer).

- **Characters.** It reuses `DISPLAY_LINE_FORBIDDEN_CHARS` (control,
  format and bidi characters, blank-drawing letters and lone
  surrogates). The text is one paragraph: a pasted line break becomes
  a space through `cleanDisplayLineInput`, as the display lines
  already do. GSL's dataset-scoped wording is 244 characters, so 600
  leaves room for a second organisation's longer statement without
  inviting an essay into a strip. The limits are the producer's:
  they live in `parseDataNotice` and the data-model doc, never in
  `/schema/v1`, where a reader validating against a later, wider limit
  would refuse records this node sends.
- **Widen only.** As with the display lines, a stored value is
  re-checked on every read, and the portal sends the whole notice on
  every save. Tightening a rule later would let the next save quietly
  clear a legally required notice.
- **Plain text.** No markdown and no links in v1. Links in operator
  text are a phishing surface on a page visitors trust, and plain
  text goes through `textContent` with no sanitizer involved. A
  "learn more" link (NWS links each experimental product to its
  product description document) isn't needed for v1. Its later shape
  is an admin-set `https` URL on the library entry, sent as `url` in
  the wire object, which is additive.
- **`parseDataNotice(value): DataNotice | null`** is fail-closed: a
  malformed value is no notice, never a partial one. It is the
  producer's: this node's read-back of what it stored. A reader (the
  SPA's inbound copy, the mirror) uses a lenient parse, added with
  1b: no length limit, an unusable `label` or `lang` read as absent,
  forbidden characters removed, and a notice dropped only when no
  text remains. Still a parse, because a static snapshot or a peer may
  send anything, but one that never drops a notice for being longer
  than today's limits ([`protocol/CHANGELOG.md`](protocol/CHANGELOG.md)).

### The library and the assignment (migration `0062`)

```sql
CREATE TABLE data_notices (
  id          TEXT PRIMARY KEY,            -- ULID
  label       TEXT NOT NULL,               -- ≤ 40, unique ignoring case
  text        TEXT NOT NULL,               -- ≤ 600, one paragraph
  lang        TEXT NOT NULL DEFAULT 'en',  -- BCP 47
  icon        TEXT NOT NULL DEFAULT 'notice',  -- research | notice | info
  is_default  INTEGER NOT NULL DEFAULT 0,  -- the default: preselected in the form, and
                                           -- shown on undecided datasets if the node says so
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_by  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  FOREIGN KEY (created_by) REFERENCES publishers(id),
  FOREIGN KEY (updated_by) REFERENCES publishers(id)
);
CREATE UNIQUE INDEX idx_data_notices_label   ON data_notices(lower(label));
CREATE UNIQUE INDEX idx_data_notices_default ON data_notices(is_default) WHERE is_default = 1;

ALTER TABLE datasets ADD COLUMN data_notice_id TEXT REFERENCES data_notices(id);
ALTER TABLE datasets ADD COLUMN data_notice_decided_at TEXT;
ALTER TABLE datasets ADD COLUMN data_notice_decided_by TEXT REFERENCES publishers(id);
CREATE INDEX idx_datasets_data_notice ON datasets(data_notice_id);

ALTER TABLE node_settings ADD COLUMN data_notice_undecided TEXT;  -- 'none' | 'default'; NULL is 'none'
ALTER TABLE node_settings ADD COLUMN data_notice_output TEXT;     -- 'allow' | 'refuse'; NULL is 'allow'
```

0028's note applies to every `ALTER`: SQLite splices an added column
onto the last column line of the stored `CREATE TABLE` text, so the
migration itself carries no trailing comment on those lines (the
comments above are for this plan). The two `node_settings` columns sit
beside `embed_policy_json` (0057) rather than in `features_json`,
because feature toggles fail open to *on*, and these two must default
to the plan's behaviour when unset. `data_notice_output` is the output
page's setting ([below](#the-output-page-and-second-life)). The index
serves the usage counts, the touch on a rewording, and the
foreign-key check when a notice is deleted.

The first draft stored a single notice as a `node_settings` column. A
library needs a table:

- **References need integrity.** D1 enforces foreign keys, so a notice
  in use can't be deleted from under the datasets that reference it.
  The route answers 409 `notice_in_use` with the count. A required
  notice disappearing silently from 40 datasets is the failure this
  rules out.
- **Usage is a query.** The card's "used by 42 datasets" is a
  `GROUP BY`.
- **The notice comes with the row.** The serializer joins the table in
  the same query that reads the datasets, so a notice can't fail to
  load while its dataset loads (see [Failure modes](#failure-modes-honestly)).
- **An audit trail of the wording.** `data_notice.create`, `.update`
  and `.delete` in `audit_events`, with old and new text. That gives
  the operator a dated record of exactly which wording visitors were
  shown when, which matters more to a federal lab than the feature
  itself.

Library writes are admin-only, as `node-settings` writes are: a
legally required notice is an admin's decision.

**`data_notice_decided_at` separates "no notice" from "nobody has
decided".** `data_notice_id` set means that notice; `NULL` with a
decision means an explicit *No notice*; `NULL` with no decision means
undecided. `data_notice_decided_by` records who chose, beside when.
Every dataset that exists when a node's first notice is created starts
undecided, which gives the portal a worklist. A node whose library
stays empty never sees any of this.

### Undecided datasets: the node's choice

An undecided dataset shows nothing unless the node says otherwise.
That leaves every dataset that exists when a node creates its first
notice unwarned until someone triages it, and a dataset created
through the API, the CLI or an import with no choice is undecided too.
For a safety-of-life notice that is the wrong way to fail (Shannon's
review, point 1), so the node chooses:

| `data_notice_undecided` | An undecided dataset shows | *No notice* means |
|---|---|---|
| `none` *(default, and when unset)* | nothing | the same as undecided, on screen |
| `default` | the library's default notice | the explicit exception, made per dataset or in bulk |

- **GSL turns it on.** Its research notice is the default entry, every
  dataset carries it until someone marks it *No notice*, and the bulk
  assign drawer clears operational datasets in a few passes.
- **It needs a default.** Turning the option on without a default
  entry is refused (409 `no_default_notice`). While it is on, the
  default entry can't be unmarked or deleted (409 `default_in_use`):
  marking another entry as the default moves it in one write, and the
  option comes off first if the library is to have no default.
- **The card counts both.** The default entry's usage reads "assigned
  to 12 datasets, and shown on 180 undecided ones", each count linking
  to the filtered dataset list.
- **This node's rows only.** A peer's dataset carries the peer's
  notice or none ([Phase 2](#phase-2--mirrored-datasets-carry-their-origins-notice)).
  A node's default never applies to someone else's data.
- **It counts as a choice at publish.** With the option on, the
  publish rule (below) is met by the default, so an import or a CLI
  publish that sends no choice goes through and shows the default.
  With it off, the same publish is refused. Either way the dataset
  carries a notice or the publish fails; neither path is silent.
- **Turning it on or off, moving the default, or rewording the default
  while it is on** changes the resolved notice of every undecided row.
  The same write touches those rows' `updated_at`, as a rewording does
  ([below](#propagating-a-change-touching-updated_at)).
- **Admin-only and audited**, through the existing `node_settings.update`
  event.

### Resolution: what ends up on the wire

| Dataset | Row's origin | `dataNotice` on the wire |
|---|---|---|
| Assigned a notice | this node | that notice, as the library holds it now |
| Marked *No notice* | this node | absent |
| Undecided, option `none` | this node | absent |
| Undecided, option `default` | this node | the default notice, as the library holds it now |
| Mirrored from a peer | peer | whatever the peer sent, stored with the rest of its record ([Phase 2](#phase-2--mirrored-datasets-carry-their-origins-notice)) |

---

## Wire and API

### `WireDataset.dataNotice` (additive, schema v1)

`serializeDataset` reads the notice off the row. The queries behind
its four callers (the catalog, `datasets/:id`, the preview route and
the federation feed) fetch it with one `LEFT JOIN` on `data_notices`,
on the resolved id: the assigned entry, else the default entry for an
undecided row when `node_settings.data_notice_undecided` is `default`,
that setting read by a scalar subquery in the same statement. The serializer stays pure
and the notice arrives in the same query as the data it describes. The field is an object so a later `url` is
additive, and it is omitted when absent, as the licence fields are.

- **Name the joined columns.** `data_notices` shares `id`,
  `created_at` and `updated_at` with `datasets`, and every one of these
  readers selects `*`. Unqualified, an `ORDER BY` or `WHERE` on those
  names fails as ambiguous; qualified, a `SELECT *` can still hand the
  serializer the notice's `id` or `updated_at` in place of the
  dataset's, and the feed cursor with them. So the queries select
  `datasets.*` and alias each notice column (`dn.label AS notice_label`,
  and so on). A test holds that a row with a notice keeps the dataset's
  `id`, `created_at` and `updated_at`.
- **The feed's join stays in its store.** The federation scoping doc's
  first directive keeps D1 out of the route, so the join and the
  subquery go in `federation-feed-d1.ts`, and the `FederationFeedStore`
  contract in `federation-feed.ts` says rows arrive with their notice
  resolved, which a store on another backend then has to do too.
- **Last in the record.** Three Second Life scripts already rezzed
  in-world read a record by byte position, including fields before
  `createdAt`, and can't be updated (`docs/protocol/README.md`). A
  600-character notice beside the licence fields would push those
  fields out of their byte budgets, so `dataNotice` is appended after
  every existing field, and the order tests in
  `dataset-serializer.test.ts` and `exhibit.test.ts` pin it there.
- **Only the resolved notice goes out.** `data_notice_id`,
  `data_notice_decided_at` and `data_notice_decided_by` never reach the
  wire, and a test says so.
- **Absence claims nothing.** A record without `dataNotice` says the
  origin attached no notice, not that the data is fit for any use. The
  protocol doc says so in those words.
- `public/schema/v1/dataset.schema.json`: an optional `dataNotice`
  with `label`, `text`, `lang` and `icon`, regenerated from
  `WireDataNotice` by `scripts/build-protocol-schemas.ts`.
  `catalog.schema.json` and `feed.schema.json` regenerate in the same
  run, since both inline the dataset record. There is **no
  `maxLength`**: the generator runs with `jsDoc: 'none'` and can't
  emit one, and published it would turn this plan's widen-only rule
  into a break for any reader that validates. `icon` is a **string,
  not an `enum`**, documented with its three known values. The
  protocol's own rule makes a new value for a closed enum a version
  bump, and a fourth icon shouldn't cost one. The same rule tells a
  reader to refuse a value it does not know, so the field's
  documentation carves out the exception: an unknown `icon` is ignored
  as if absent, and the notice is still shown.
- `docs/protocol/CHANGELOG.md`: an **additive** v1 entry. A reader
  that ignores it misreads nothing; it just shows no notice, which is
  the one property an old reader can't be blamed for. The entry also
  records a **behaviour change**: `updatedAt` now moves when a dataset's
  notice changes, though none of the dataset's own fields did
  ([below](#propagating-a-change-touching-updated_at)). It says that
  deploying 1a needs no resync, since no row holds a notice until one
  is assigned and an assignment touches the row; and the icon rule
  above.
- `docs/CATALOG_FEDERATION_PROTOCOL.md` and `docs/CATALOG_DATA_MODEL.md`:
  the field and its resolution rule, cross-linked in the same commit.
- `docs/CATALOG_DATA_MODEL.md` gains a row under what bumps
  `updated_at`: a change to the dataset's resolved notice.
- The WordPress plugin regenerates `src/Contract/*` (CLAUDE.md's rule
  for any `public/schema/v1/**` change), and someone checks whether it
  shows `updatedAt` or syncs with `?since=`, which the touch affects.
- **Metadata crosswalk (parked).** The standard field for this is ISO
  19115 `MD_Constraints/useLimitation` ("not to be used for
  navigation"). A STAC or ISO export could map `dataNotice.text`
  there. That is the Scientific Data Steward's call, and not needed
  for #547.

### No node-wide field on `GET /api/v1/node-profile`

The first draft added the node's notice here. With notices assigned
per dataset, a node-wide value says nothing about any particular
dataset. The `legacy` catalog source it was meant as a fallback for
serves SOS content, which GSL's notice doesn't cover. The per-dataset
wire field meets #547's nice-to-have (API and federation consumers see
the text), so this response carries no notice. Since 1d it carries the
node's output-page setting (`dataNotices: { output }`, the 1d note
under Status), which is a setting, not a notice.

### Publish API

- **`GET /api/v1/publish/data-notices`** returns the library, each
  entry with its usage count and, when its stored values no longer
  pass the rules, a `problem` (`DATA_NOTICE_ENTRY_PROBLEMS`):
  `unreadable` shows visitors nothing and may not be assigned,
  `unknown-icon` is drawn with the default icon and may be. A value a
  client does not know is a warning; the server decides what may be
  assigned. Any publisher may read it, since the dataset form needs
  the list. **`POST`**, **`PUT /:id`** and **`DELETE /:id`** are
  admin-only. Errors are field-shaped (`label`, `text`, `lang`,
  `icon`); a `PUT` that leaves `lang` out while the stored one is not
  a tag is 400 `required` on `lang`, a duplicate label is 409
  `label_taken`, deleting a notice in use is 409 `notice_in_use` with
  the count, and a database without 0062 is 503 `migration_missing`.
  Each write is audit-logged with the previous and the new text, read
  in the same D1 batch as the write.
- **`POST /api/v1/publish/data-notices/assign`**, with body
  `{ datasetIds, noticeId }` (`noticeId: null` for *No notice*). It is
  admin-only and capped per call (500), refuses an entry marked
  `unreadable` (400 `unreadable` on `noticeId`), writes one audit row
  listing the ids, stamps `updated_at` on every row whose resolved
  notice changes, and busts the snapshot once. This is the bulk path
  for triaging a node's existing datasets. (The single-dataset path
  already stamps `updated_at` through `updateDataset`.)
- **Dataset create and update** accept `data_notice_id` (an id, or
  `"none"` for *No notice*) and stamp `data_notice_decided_at` and
  `data_notice_decided_by`. `null` takes an assigned notice off and
  otherwise changes nothing, so a row saved as it was read stays
  undecided. An unknown id is a field error, and so is an entry that
  shows visitors nothing (`unreadable`), unless the dataset already
  holds it. Taking a notice off, or replacing it with another, needs
  `content.publish.any` and is never a service token's (editor or
  admin), and the update's
  `dataset.update` audit row carries the old and new notice, and the
  notice shown before, with who and when.
- **Every dataset audit row records the row's notice** (question 19).
  `dataset.create`, `.update`, `.publish`, `.retract` and `.delete`
  carry `notice: { choice, shown }`: the choice (an id, `none` or
  `undecided`) and the notice the row resolves to, the default an
  undecided dataset shows included. That is what a visitor reaching
  the row would be shown, not what anyone saw: a draft, hidden or
  deleted row has no visitors, and an entry the library cannot read
  shows nothing. It is read in the step's own batch: as the step left
  it for a create or an update, which can change it, and as the step
  found it for the rest, which do not. Each row also records the
  values a dataset keeps only the latest of, which are what tie a row
  to the one that took its place:
  - **Every audited dataset write writes its audit row in its own
    batch** (1b; a delete's from 1a): a create, an update, a publish,
    a retract, a delete, a data upload applied by `/complete`, and a
    transcode's outcome (the swap, the clear and the abandon, the
    abandon of a binding already left dangling included, which wrote
    no row before review found it). It is written with the write's own
    condition, as an `INSERT … SELECT` from the row it touches, so the
    audit row exists exactly when the write lands: a write held back
    by its guard, or by a row deleted since the read, writes none, and
    a write that cannot write its audit row does not land. Each value
    it records from the row is read there, as the write found it,
    never from the route's earlier read. A create, which has no row to
    read from, puts its audit row after the INSERT in the same batch.
    A write without 0062 is retried whole without the notice. Four
    writes to a dataset row are still not audited, and none of them
    touches its notice: a thumbnail, legend, caption or sphere
    thumbnail applied by `/complete`; the stamp that marks a row
    transcoding, which blanks a draft's data, and its revert when the
    dispatch fails (both below); and the background jobs, which write
    `embedding_version` and a generated sphere thumbnail. The audit
    row's `UPDATE` of its own notice (`datasetAuditNoticeStatement`)
    is the one write `audit_events` takes after an `INSERT`, and only
    in the batch that wrote the row, before anyone can read it, which
    keeps the table append-only to every reader.
  - **A delete** records the slug, `legacy_id`, title, `data_ref`,
    `content_digest` and `source_digest` with the notice.
  - **A create** records its title, `legacy_id` and `data_ref` with its
    slug.
  - **An update** records `changed`: the slug, title, `data_ref`,
    `legacy_id`, `visibility` and `is_hidden` it changed, before and
    after, the before read in its batch as the UPDATE found the row, so
    no other writer's change is put down to it. Its `fields` are the
    draft fields the body named; any other key is only counted, since
    listing them let a padded body make the audit row too large to
    write while the change itself landed (found in review). An update
    whose row is deleted before it lands answers 404, whichever guard
    held it back, and writes no audit row, categories, keywords or
    tags; one whose row is deleted after its batch commits, before it
    is read back, is audited, then answers 404; one that changed no
    row for any other reason is refused (409, or 403 when the notice
    re-check refuses it), never answered 200.
  - **An upload of a dataset's data** records every column it writes
    and the digest, under the column it went to: `content_digest`
    recomputed from an R2 object, or `source_digest`, a Stream upload's
    claim (`dataset.update`, `reason: 'asset_complete'`). The row is
    written only while the upload is pending, so a duplicate call
    writes nothing, not even the data. A video's data changes on
    `/transcode-complete`, whose row records the `source_digest` as
    claimed at upload (the runner re-hashes the source before encoding,
    a check the route does not see). A digest is the same for the same
    bytes on any row, which is how a video is followed: its `data_ref`
    names the row it was encoded for. It follows the same bytes and no
    more: one byte changed, or an image sequence's files renamed (its
    digest is its frame list's), gives a new digest, and such a move is
    followed by the actor and the order of the rows (a delete, then a
    create), which every row records.
  - **A move of a dataset's data is recorded one way**: an update, an
    upload and a transcode each record `changed.data_ref: { from, to }`
    when they change it, and a create or delete records the row's
    `data_ref` as it stood. Two steps are not recorded, and neither
    moves data onto a row from elsewhere. A video or image-sequence
    upload to a draft blanks its `data_ref` when the transcode starts,
    so the transcode's row records `from: ''`, and a transcode that
    fails leaves the draft with no data and no row saying what it held.
    And if the dispatch fails, the revert puts back what the stamp
    took, which it reads in its own batch, and only where the row
    still holds what the stamp wrote, judged by whether the row was a
    draft when the stamp ran. On a draft it puts back the data and its
    content digest while `data_ref` is still the stamp's blank, and the
    frame columns, which nothing else writes while the row is bound to
    the upload; `source_digest`, while it holds the stamp's claim and
    the data is as the stamp left it. So a digest is never put beside
    data it did not describe. On a published row it puts back nothing
    of the data, which the stamp leaves alone. It used to write
    back the route's first read unconditionally, which replaced a
    published row's data with no audit row when a write landed between
    that read and the stamp, and undid an audited data upload completed
    during the transcode (found in security review). A publish refuses
    a row stamped after its checks, in its UPDATE's own condition, so a
    draft cannot go public blank. A second `/complete` for an upload
    that has already stamped the row reads the blank as its snapshot,
    so it leaves the revert to the call that stamped first; if that
    call is gone, the row stays transcoding until an operator or a
    successful retry clears it, and the draft's data is lost with the
    call (keeping the snapshot with the upload is a follow-up). A blank
    only takes data away, so it shows no dataset without its notice,
    though a draft is not hidden: a preview link shows it to anyone
    holding the link. The trail just does not show when the draft's
    earlier data left it. The transcode's own `from` is read in its
    batch, as the swap found the row, so a data upload completed
    during the transcode is what it records as replaced.
  - **No audit row is too large to write.** Any string a dataset audit
    row records is cut at 1,024 characters and marked with how much
    was dropped. The delete's are cut in SQL, which counts code points
    where TypeScript counts UTF-16 units. SQLite's `length` stops at a
    NUL while `json_object` writes the whole value, so a value holding
    one is recorded up to the NUL, cut, and marked with its size in
    bytes. A title is also
    refused above 1,024 characters with the spaces around it, which
    the 200-character rule does not count; before that, a padded title
    could make an update's row too large to write while the move it
    recorded landed (found in review).
  - **Not covered: bytes replaced under an unchanged key.** A data
    upload's object key is the dataset's id and the claimed digest, not
    the upload's, and the presigned PUT signs no checksum, so anyone who
    may edit a row can mint an upload for the digest the row already
    holds, put other bytes there and never call `/complete`: the row
    serves them with no column changed and no audit row, and its
    recorded digest no longer describes them (found in review). That is
    the asset pipeline's to close (a per-upload staging key copied into
    place at `/complete`, or a mint refused when the key exists), and
    until it is, a digest names what was verified at upload, not what
    is served now.
  - **The decorations are in the write's batch too** (1b). A dataset's
    categories, keywords and tags were written after the row
    committed, one statement a value, and the audit row after them, so
    a failure between (a D1 error, a Worker cut off) left the change
    unaudited, and a PUT naming 6 categories, 20 keywords and 20 tags
    made 55 to 58 D1 calls, past the 50 Cloudflare documents a Worker
    invocation on the Free plan: on Free such a PUT could commit the
    row and then fail during its tags, with partial decorations and no
    audit row (found in security review; pre-existing for the
    decorations, and not reproduced on a Free node). Each kind is now
    a `DELETE` and one `INSERT` over a JSON list, deduplicated first, in the write's
    batch and run only where its audit row was written, so they land
    exactly when the write does: a PUT is the same few queries whatever
    it names (4 in the route's test, before the middleware's read of
    the publisher; on a published row the embed job adds its own), and
    a held-back write leaves the decorations as they were.

  Without 0062 there is no notice to record and the field is left out.
- **The publish rule is a server rule.** `publishDataset` refuses the
  draft-to-published step with a field error (400, the shape the
  licence rule returns) when the row would show visitors nothing it
  has not been decided to show: `data_notice` / `required` when the
  library has at least one entry and the row is undecided with no
  default a reader can draw (the node's undecided option is not
  `default`, or its default entry is marked `unreadable`, which the
  message names); and `data_notice` / `unreadable`, naming the entry
  in its message, when the row is assigned an entry a reader cannot
  draw (a hand edit since it was chosen). It asks what a reader would
  draw, through the check a write uses on an entry it is sent
  (`noticeEntryState`), so an entry marked `unknown-icon`, which is
  drawn with the default icon, does not hold a publish back (1b; found
  reviewing 1a's decisions, which counted any default entry as shown
  and any assignment as decided). That check is the producer's strict
  parse, on purpose: a reader's lenient parse may draw an entry this
  node's own parse refuses, and a publish waits on what this node
  knows it can show, not on what some reader might. It is added to
  `validateForPublish`
  (`functions/api/v1/_lib/validators.ts`), which stays pure:
  `publishDataset` reads what the row resolves to
  (`readPublishNoticeState`) and passes it in, as it already reads the
  row. The same read returns the facts it judged (the assignment, the
  decision, the entry the row resolves to, and whether the library
  holds any) as a condition the UPDATE and its audit row carry, so a
  notice or option that changes between the read and the write holds
  the publish back: 409 `concurrent_update` on `data_notice`, nothing
  written, safe to send again. The entry's wording is not held; a
  rewording is its own audited step and touches the row. The change
  gate counts a default or an entry marked `unreadable` as shown where
  the publish rule does not: it errs toward keeping a notice, so
  taking one off or replacing it still needs an editor or admin, and
  the publish messages say so rather than offer *No notice* or
  another notice to everyone. A check only in the form would be bypassed by a CLI or
  service-token publish. Scheduled runs are unaffected, since they
  never take that step.
- **The CLI and imports send the choice.** The CLI's dataset fields
  gain `data_notice_id` (`none` for *No notice*), and `import-snapshot`
  gains `--data-notice <id|none>` for the rows it imports, so an
  operator can import SOS content as *No notice* in one run while the
  node shows no default. On a node whose option is `default` they may
  leave it out, and `none` or any entry but the default is refused
  there, since it would take the default off or replace it and the
  importer signs in with a service token (question 18): the rows are
  imported undecided and an admin assigns them their notice
  afterwards.
- **The node option** is saved through `PUT /api/v1/publish/node-settings`,
  which already takes `{ embedding }` alone from the Embedding card:
  it gains `{ dataNotices: { undecided, output } }`, admin-only, with
  the 409s above.
- Every notice write, every assignment and every change to the node
  option busts `catalog:snapshot:v2`, and each touches the rows whose
  resolved notice it changes (below).

### How fast a change reaches visitors

| Step | Bound |
|---|---|
| Save or assignment → catalog snapshot | Rebuilt on the first read after the bust |
| Catalog → a newly loaded page | ≤ 60 s `max-age`, plus up to 300 s `stale-while-revalidate`. The ETag is a hash of the body (`snapshot.computeEtag`), so a changed notice can't be held by a 304 |
| An already open page | On reload, or when `dataService`'s in-memory cache expires (≤ 1 h; sooner for real-time rows) |

That meets "changing the text takes effect without a rebuild" with
**about five minutes** for a new page load. A kiosk tab that never
reloads takes up to an hour. If that matters, the Orbit availability
re-check (`watchForOrbitWithdrawal`) is a ready periodic read to
extend.

### Propagating a change: touching `updated_at`

Rewording a notice changes the resolved text of every dataset that
uses it without changing those rows. An incremental feed subscriber,
or a `?since=` syncer, would keep the old text until its next full
sync. (The no-cursor catalog is fine, since its snapshot is rebuilt.)
So any write that changes a row's resolved notice also touches that
row's `updated_at`, in the same batch, and the feed carries the row
again.

The Federation Reviewer confirmed this over the alternatives (open
question 14). The feed reads in `(updated_at, id)` order with a strict
tuple comparison and stops 30 seconds short of now, so a touched row
only ever moves forward past a subscriber's cursor, and 500 rows
sharing one timestamp page cleanly by id. The subscriber upserts by
`(peer_id, remote_id)`, so redelivery is idempotent and over-touching
costs only bandwidth. And the protocol already resends this way:
`docs/protocol/README.md` restamps `updated_at` on a version bump and
tells operators to touch held rows after a serializer fix.

**The touch has to be exact.** Four conditions, each a way the old
text could otherwise stay on a peer:

1. **Every write that changes a resolved notice touches.** A change
   to a notice's `label`, `text`, `lang` or `icon` (all four are on the
   wire; a save that changes none of them touches nothing), the bulk
   assign, moving the default, and turning the undecided option on or
   off. The single-dataset path already does, through `updateDataset`.
2. **The rows are chosen in SQL, in the same batch as the write.** A
   list read beforehand misses a dataset assigned between the read and
   the write, which then keeps the old text on peers. For a rewording:

   ```sql
   UPDATE datasets SET updated_at = ?1
   WHERE data_notice_id = ?2
      OR (?3 = 1                       -- the edited notice is the default
          AND data_notice_id IS NULL AND data_notice_decided_at IS NULL
          AND (SELECT data_notice_undecided FROM node_settings WHERE id = 1) = 'default')
   ```

3. **The time is bound as `new Date().toISOString()`**, the form every
   writer of `datasets.updated_at` uses. The cursor compares strings,
   and SQLite's `datetime('now')` form (`2026-12-06 16:00:00`) sorts
   before same-day ISO strings, so rows stamped that way would land
   behind every cursor already past that day and never be delivered.
4. **A deploy that changes resolution touches nothing**, such as a
   change to the parse or the later `url` field. Each one's CHANGELOG
   entry asks peers for one full resync, as an earlier serializer
   change's entry already does. Phase 1a needs none (above).

Touching only the rows the feed serves (`FEED_VISIBLE_PREDICATE`) is
optional: a draft, hidden or retracted row already moves `updated_at`
when it becomes visible, so skipping them is safe and keeps their dates
honest.

**Volume.** The subscriber pulls 100 rows a page and 8 pages a pull,
so a touch larger than 800 rows finishes over several pulls, resuming
from the saved cursor. On the Workers Free plan's 50-query budget the
page limit has to drop and a large touch takes many pulls: slower, not
wrong. A 600-character notice in a three-byte script adds about 1.9 KB
a row, well inside the page and row caps.

**What the touch costs.** `updated_at` also means "this row was
edited", and other readers use it that way. These costs are accepted:

| Reader | What a touch does to it |
|---|---|
| `WireDataset.updatedAt` | Moves with none of the dataset's own fields changing. A behaviour change, recorded in the CHANGELOG and in `CATALOG_DATA_MODEL.md`. The SPA doesn't read it; the WordPress plugin is unchecked |
| The Zyra acquisition soft-pass (`cli/lib/zyra-acquire-softpass.ts`) | For a real-time row with no `end_time`, `updated_at` is the staleness clock. A touch resets it, so a sustained download outage soft-passes instead of escalating for up to its stale-after window after a notice change |
| STAC Item `properties.updated` (`stac-builders.ts`) | Moves with no STAC-visible change, so harvesters fetch again |
| The STAC history guard (`stac-history.ts`) | Compares `updated_at` among the columns it checks. A touch landing between its read and its batch makes the history insert match nothing; the data write goes ahead and that one history entry is lost. Narrow, but permanent |
| The portal's *Updated* column and the overview's activity list | Hundreds of rows read "updated today" after a rewording |
| A subscriber's full sync already running | Rows it hadn't reached jump past its end, and it may flag its sweep. If the peer also withdrew rows for real, the sweep waits for an operator. Nothing is lost, and with no real withdrawals it clears on the next sync |
| A future mass-edit detector (`docs/protocol/README.md`, "Watch for mass edits") | A legitimate rewording has exactly that shape. The detector should treat a change confined to `dataNotice` as expected |

The two STAC rows go to the Scientific Data Steward and the soft-pass
row to the Zyra workflow owner, as follow-ups rather than blockers.

**The alternatives**, and why not:

- **Notices by reference**: the record carries `dataNoticeId` and the
  text comes from an envelope map or a second endpoint. A dataset
  fetched alone (`GET /datasets/:id`) would arrive without its notice,
  notice changes would need a second ordered stream merged under the
  cursor, and the subscriber would need a table, so Phase 2 would need
  a migration after all.
- **A version number on each notice** propagates nothing without a
  redelivery.
- **Documenting a full resync**: the feed is open, with no list of
  subscribers, so a node can't reach its peers, and they would keep
  superseded wording with no end date. It stays only as the backstop
  for deploys that change resolution (condition 4).
- **A separate feed-position column** (`feed_at`), which the feed and
  `?since=` would order by while `updatedAt` keeps meaning "row
  edited". This removes the soft-pass, STAC and portal costs, at the
  price of a migration on `datasets`, a replacement index, every writer
  moving it, and a new cursor version. It is a decision for the whole
  feed, not for notices, and cheapest while the feed is gated off. If
  the maintainer wants it, it should be settled before the feed goes
  live, outside #547, and this plan's touch becomes a write to that
  column instead.

The feed is gated off in production (federation-scoping.md, 2026-11-02
amendment), so all of this lands before it matters.

### Mirrored rows

A peer's rows are stored whole, as the wire carried them, in
`federated_datasets.payload_json` (0058), unknown fields included, and
that table is never joined with `datasets`. So a peer's `dataNotice` is
mirrored as the peer sent it, with no migration, and no local library
entry, local default or local admin can change what a peer's dataset
says. The first revision of this plan proposed an
`origin_data_notice_json` column on `datasets`, which misread where
mirrored rows live. Two caveats: existing mirrors pick up a peer's
notices only because the peer touches the rows; and a row the peer's
feed is holding keeps the notice it had when it was held.

### Failure modes, honestly

- **The dataset path can't drop the notice on its own.** The notice
  is joined in the query that reads the dataset and is a field of the
  record that draws it, so there is no separate read to fail, race or
  time out.
- **A database without 0062.** The queries must not name the table or
  columns before they exist. The read falls back on a missing-table or
  missing-column error only, so a fork that deploys before migrating
  keeps its catalog, and a one-off failure isn't mistaken for "no
  notices". `node-profile-store.ts` is the pattern, but it matches only
  `no such column`; a join on a missing table fails with `no such
  table`, so this check matches both.
- **Under-warning: the failure mode opt-in creates.** A research
  dataset nobody assigned shows nothing, and looks fine. The guards:
  the node option shows the default on undecided datasets; without it,
  the server refuses to publish without a decision; existing datasets
  are listed as *not decided*; bulk assignment makes triage a few
  minutes' work; a notice in use can't be deleted; and only an editor
  can take a notice off a dataset or swap it for another. What remains is a person
  deliberately marking a research dataset *No notice*, which the audit
  trail records with who and when. On a node with the option off,
  datasets published before the first notice still show nothing until
  triaged; the *Not decided* filter is their worklist.
- **A peer that strips the field** before re-serving a mirrored row
  defeats it. That is out of any node's control.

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

![Figure 1: desktop globe view with a data notice, steady state. The notice strip, with a flask icon and the label "RESEARCH PURPOSES ONLY", sits on top of the dataset info panel at bottom left, with a Read notice control. Top centre is left free for the first-visit privacy banner.](images/data-notice/01-globe-desktop.svg)

![Figure 2: the strip's states. Collapsed; expanded with GSL's dataset-scoped wording; only the strip when the Dataset info preference is off; a narrow embed with the label on two lines; and a phone in portrait with the strip on the info panel and the playback controls above it.](images/data-notice/02-strip-states.svg)

- **Anatomy.** The notice's icon (see [The icon](#the-icon)), drawn as
  inline SVG rather than an emoji, whose presentation varies by
  platform (the reason the transport buttons carry U+FE0E). Then the
  operator's label, or "Data notice" for a peer's notice without one,
  and a "Read full notice" / "Hide full notice" toggle. Drawn in the existing
  `warning` token (`#ffcc66`), not an error red, so it doesn't read as
  a broken dataset.
- **Growth is already handled.** The chat trigger and, in portrait,
  the playback controls track the info panel's height through the
  existing `ResizeObserver`s (`chatUI.updateTriggerForInfoPanel`,
  `playbackController.initPlaybackPositioning`), so the expanded
  strip pushes them rather than covering them. A noticed panel is
  held to the height of the screen: the info body gives way and
  scrolls first, then the notice's text, so the strip's label never
  runs off a short screen.
- **Small viewports.** The label is never truncated or replaced.
  Below ~400 px wide, "Read full notice" shortens to "▸" (the words stay in
  the button's accessible name), and the label wraps to a second line
  if it must; 40 characters fit in two lines at 320 CSS px. The first
  revision truncated the label at ≤ 600 px and dropped it for the
  word "Notice" below 400. GSL's real label, 22 capitals, showed why
  that's wrong: "RESEARCH PURPOSES ON…" reads as something else, and
  "Notice" says nothing about which notice it is.

### Why not the alternatives

| Form | Screen cost | Tied to the dataset | Survives embed | Verdict |
|---|---|---|---|---|
| Persistent top banner | A permanent band across the most valuable strip of the screen; stacks with the privacy banner and the catalog tabs (#133) | No | Yes | Rejected: this is the "takes over the screen" outcome |
| Modal on load | Blocks everything | Per load | A non-dismissible modal makes an embed unusable | Rejected |
| Icon only | Minimal | Depends | Yes | Rejected, as the default and as a narrow-viewport floor. A sighted visitor can't tell what a lone icon means without trying it, and it is unlikely to satisfy "conspicuous" in counsel's sense. The narrow floor is the icon and the label on two lines |
| Watermark on the canvas | Covers data; not text to a screen reader | Yes | Yes | Rejected on screen. Reconsidered for **screenshots**, where it is the only form that travels (Phase 4) |
| Tools → Credits entry | None | No | Hidden by embed mode | Not always visible, and needs navigation |
| **Strip on the info panel** *(recommended)* | One line collapsed | Yes | Yes (embed keeps the info panel) | Recommended |

### The icon

**Not the warning triangle.** On most sites a ⚠ is a fair default. On
this one it says the wrong thing. The triangle is the general hazard
sign (ISO 7010's W001) and the symbol weather apps commonly put on
severe-weather alerts, and this app is a globe that shows smoke plumes,
hurricanes and fire weather. A triangle beside "HRRR-Smoke" reads as
*there is a smoke hazard*, not *this product is experimental*. It
describes the content when the notice is about the data's fitness for
use. Repeated on every research dataset, it also trains visitors to
stop seeing it, the fatigue a notice can least afford.

**Recommended: the icon is part of each notice, chosen from a fixed
set of three.**

![Figure 4: four candidate icons, large and in a sample strip. The warning triangle, not recommended. A flask, for research notices. A circled exclamation mark, the default. A circled i, for informational notices only.](images/data-notice/04-icon-options.svg)

| Value | Icon | Use it for | Why |
|---|---|---|---|
| `research` | Flask | Research and experimental products: GSL's notice | The established icon for "experimental": Google Labs, GitHub's feature previews and Material's `science` symbol all use a flask. It says exactly what GSL's wording says, before anyone reads it |
| `notice` *(default)* | Circled exclamation | Any other notice: provisional data, use limitations, a partner's terms | "Important, read this" without "danger": GOV.UK's warning text component, a pattern built for legal-weight notices, uses it |
| `info` | Circled i | Informational notes only, such as a pointer to the official source | Too quiet for safety-of-life wording, and next to a dataset it can read as "more about this dataset", so it isn't the default |

- **Why per notice, not one icon for all.** On a node that mixes
  products, the icon is what tells notices apart where there is no
  room for a label: the multi-globe panel indicator carries the icon
  alone (figure 3), and a catalog card's marker is cut down. With one
  icon for everything, a visitor can't tell whether panel 2 is
  experimental or provisional without opening it.
- **One colour, many shapes.** Every notice uses the `warning` token.
  The colour says *this is a notice*; the shape says which kind. A
  second colour per kind would be one more thing to learn, and amber
  versus red would read as severity, which the app has no basis to
  judge.
- **A fixed set, never an upload.** An uploaded SVG is a script
  surface, and a raster logo is clutter that means nothing to a
  visitor. The values name meanings, not shapes, so a glyph can be
  redrawn without touching data.
- **The icon never carries meaning alone.** It is `aria-hidden`, and
  the label and accessible name always say what it is, so a screen
  reader user, or anyone who doesn't know the flask convention, loses
  nothing (WCAG 1.1.1, 1.4.1).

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

### Everything else that hides the info panel

The preference is one of several things that hide `#info-panel`, and
the strip is the panel's child, so each would take the notice with it.
Shannon's review found the tours; reading `src/main.ts` at `48337e7`
turns up the rest. Seven places add `.hidden` to the panel:

| Method | When | With a noticed dataset on screen |
|---|---|---|
| `loadDatasetForTour`, `runTourFromFile` | a tour runs at ≤ 768 px wide | **strip only** (today: the notice vanishes) |
| `applyDatasetInfoVisibility` | *Dataset info* is off | strip only (above) |
| `renderInfoPanel`, `onViewportPrimaryChange` | the panel being described is empty, in a multi-globe layout | strip only, if another panel's dataset carries a notice |
| `unloadForTour`, `goHome` | everything is unloaded | hidden: there is nothing to warn about |

- **One way to hide it.** The seven call sites go through one method,
  `setInfoPanelMode('full' | 'strip' | 'hidden')`, and `hidden` becomes
  `strip` whenever a visible panel's dataset carries a notice. The
  decision is a pure function in `dataNoticeUI.ts`, since `main.ts`
  exports nothing to test. A unit test reads `src/` and fails on any
  other code that hides `#info-panel` directly, so the eighth call
  site, written in a year by someone who never read this plan, can't
  quietly bring the bug back.
- **Where the strip goes during a tour on a small screen.** The tour
  controls sit bottom-centre, with the playback controls lifted above
  them in portrait (`tour.css`). A strip left at bottom-start would
  sit under the tour controls on a phone. So in tour mode at ≤ 768 px
  it docks above that stack, full width, with its offset following
  the playback controls through the `ResizeObserver` pattern the chat
  trigger already uses. It sits above a tour's own overlays in the
  stacking order, so an author's caption or image can't cover it.
- **Collapsed during a tour unless this is first contact.** The
  first-contact rule still applies: a tour that loads a noticed
  dataset the visitor hasn't seen shows the full text once. A tour's
  narration can wait for one paragraph.

### Multi-globe layouts

- The strip shows while **any** visible panel's dataset carries a
  notice, not only the panel the info panel is describing. Panels
  sharing a notice are grouped: "RESEARCH PURPOSES ONLY · panels 2 and 3".
- Each panel with a notice carries the notice's icon on its viewport
  indicator, and `globeLabel` adds the label to the globe's accessible
  name ("Panel 2 of 4: HRRR Smoke, notice: RESEARCH PURPOSES ONLY"). A panel with
  no notice carries nothing, which is how a research run beside an
  operational one reads at a glance.
- Panels with different notices are listed one per line in the
  expanded strip, each naming its panels. With a library this is an
  ordinary case, which is why library labels must be unique: the label
  is the only thing telling notices apart while the strip is collapsed.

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
the compliant one: the label is information they can use to choose. On
a node that mixes research and operational products, it is also how a
visitor tells them apart. A catalog filter on it (a predicate in
`datasetFilter`) is a small later addition.

![Figure 3: left, three catalog cards; a research smoke run carries a flask marker reading "RESEARCH PURPOSES ONLY", an operational satellite product carries none, and a soil moisture dataset carries a circled exclamation marker reading "Provisional". Right, two globes; panel 2's indicator carries the flask, and the info panel, describing panel 1, still shows the strip reading "RESEARCH PURPOSES ONLY, panel 2".](images/data-notice/03-catalog-and-panels.svg)

### Embed mode and direct links

Both load the dataset through the same path, and `embed.css` hides the
tools, help, home and chat but not the info panel, so the strip
appears with no embed-specific code. `docs/EMBED_URL_GRAMMAR.md` gets
a sentence: embed mode keeps the data notice, and no parameter removes
it. One honest limit: a host page can crop its `<iframe>` so the
bottom-start corner is off-screen. No node can prevent that, and the
grammar says so.

### The output page and Second Life

`/output/output?dataset=<id>` is the web output page: a 2:1 picture of
the globe that a Second Life globe uses as its texture, and also a
public address anyone can open or embed
(`docs/SECOND_LIFE_COMPAT.md` §7). It fetches the same dataset record
the app does (`webDataset.ts`), so the notice reaches it once 1a
ships. What it lacks is anywhere to show it: the page is a texture,
with no chrome by design. Shannon's review (point 4) asked for a
caption when the page is opened in an ordinary browser, or a node
setting that refuses noticed datasets. The plan does both, plus the
exhibit card:

| Where the page is | What carries the notice |
|---|---|
| An ordinary browser, or a site embedding the page | A caption on the page |
| A Second Life viewer | The exhibit's floating text and *About*, from the exhibit card. Not the page: whatever the page draws is painted onto the sphere |
| A node that refuses noticed datasets on the output page | Nothing needs to: the page shows the idle Earth, and the exhibit card marks the dataset not showable |
| A desktop output window (an SOS sphere, a dome) | Unchanged: the operator sees the notice in the control window, and an installation uses its own signage ([Non-goals](#non-goals)) |

- **The caption.** A band along the bottom of the page with the icon,
  the label and the full text, always expanded, carrying
  `role="note"`, the notice's `lang` and `dir="auto"`. It is drawn in
  the letterbox under the picture when `fit=contain` leaves room, and
  over the picture's bottom edge when it doesn't. It has no "Read
  notice" control because the output page has no translated strings
  (its bundle stays clear of the i18n runtime), so everything it shows
  is the operator's own text. It sits above the debug HUD.
- **Not in a Second Life viewer.** The page leaves the caption out when
  its user agent says it is running in a Second Life viewer's media
  browser. Of the signals that could say so, the user agent is the one
  a site embedding the page can't set. A URL parameter could be copied
  by anyone, and `fit=fill`, which Second Life uses, is one. The exact
  token was **unverified** when this was written: the viewer's media
  code sets its browser user agent to include the viewer's version
  (`setBrowserUserAgent`), but what Linden Lab's viewer and Firestorm
  actually send had to be checked in-world before 1d shipped. Firestorm
  7.2.4 was, on 12 December 2026 (the 1d notes above); Linden Lab's
  viewer is not yet. A viewer the check misses gets the caption on its
  sphere, which is ugly but never a missing notice.
- **The exhibit card.** `GET /api/exhibit/v1/datasets/{id}` gains
  `noticeLabel` and `noticeText`, empty strings when there is none (the
  card's convention for an absent value). The notice is sent whole and
  never cut, ahead of the abstract, which takes what's left of the
  2,048-byte budget and what the text leaves of the info script's 500
  characters, sending none of an abstract longer than a share under 100,
  which the script would drop. Sent anyway, it was 500 bytes of a reply
  the script holds whole, and smoke step 12 read 63 KB of 64 that way. A notice that can't fit whole (600 characters of a
  non-Latin script can pass 1,800 bytes) is sent as its label alone,
  and *About* points to the dataset's page for the text. The info
  script puts the label on the floating text after the title, and the
  full notice first in *About*. Scripts already rezzed ignore the new
  keys and keep working, but show no notice until they are updated, and
  less of a noticed dataset's abstract, so
  on a node whose exhibit shows noticed datasets, updating them is part
  of turning notices on.
- **The refuse setting.** `node_settings.data_notice_output`, `allow` by
  default or `refuse`, shown on the notice library card as *Show
  datasets with a notice on the output page*. With `refuse`, the page
  reads the record, finds a notice, and shows the idle Earth instead
  of loading the media, and the exhibit card sets `showable: false` so
  an in-world script doesn't offer the dataset. This is enforced by the
  node's own surfaces, not by access control: the record and the media
  stay public, because the app needs them, so a third party could
  still build a page that shows them. What it guarantees is that this
  node's own output page and exhibit never show a noticed dataset.

Whether to refuse is GSL's call. For a node whose exhibit shows
research data, *allow* with the card and the caption is the useful
setting; *refuse* is for a node whose counsel wants research data off
textures entirely.

### Coexisting with the privacy banner (and #133)

The privacy banner sits top-centre and the strip bottom-start, so
they don't overlap. On a first visit both may appear. The strip's
announcement is queued behind the banner's (`announcePolite` gathers
announcements made in one frame, a line each, and the strip says
everything one change brings as one, `announcePoliteLines`, so four
globes cannot push the banner's out of the queue), and the strip
doesn't move focus. #133, the banner covering the catalog tabs, is unrelated
to the notice but named in #547, and its fix is small enough to land
first ([Phase 0](#phase-0--fix-133)).

### Accessibility specification

| Concern | Decision |
|---|---|
| Role | A disclosure: `<button aria-expanded aria-controls="data-notice-text">`. The full text is a plain region, not a live region |
| Name | "RESEARCH PURPOSES ONLY. Show the full notice", from the translated template and the operator's label. As built, the name starts with the button's visible words and ends with its action: "RESEARCH PURPOSES ONLY, panels 2 and 3. Read full notice", with ", for HRRR Smoke" after the panels when the dataset's heading is hidden (see the implementation notes below); Orbit's chat line (Phase 3a) is named the same way |
| Icon | `aria-hidden` and never the only signal: the label and the accessible name always say what the notice is. Drawn with `currentColor`, so `forced-colors` repaints it with the text |
| Text | Written with `textContent`, carrying `dir="auto"` and `lang` from the notice (`""` when unset), the way `writeNodeLine` writes the tagline |
| Announcement | Once per wording per page, with the dataset-loaded announcement: "HRRR Smoke carries a notice: <full text>". After that, the label alone is appended. Never repeated on repaint |
| Focus | Never moved by the strip. Expanding and collapsing keep focus on the button |
| Timing | No timers and no auto-collapse; any pulse respects `prefers-reduced-motion` and stops after first show |
| Contrast | Label ≥ 4.5:1 on the glass surface, icon ≥ 3:1, `forced-colors` mapped to `CanvasText` / `ButtonText` |
| Target size | ≥ 24×24 CSS px (WCAG 2.5.8), 44 on coarse pointers |
| Reflow | At 320 CSS px or 400% zoom, the text wraps and scrolls inside its `max-height`; nothing clips horizontally |
| RTL | Logical properties throughout (`check:css-logical`); the operator's text is `rtl` when the notice's `lang` is written right to left (its script, through `Intl.Locale`), and `dir="auto"` otherwise: never `ltr`, since a notice saved without a language is stored as `en` |
| Operator text in capitals | Shown as entered. GSL's wording uses capitals on purpose, for the two points that need the emphasis (Shannon, #548). The portal hint mentions once that sentence case is easier to read; it is information, never an edit. 1b checks NVDA, JAWS and VoiceOver on GSL's text, since a screen reader can spell out a short capitalised word ("NO") letter by letter |

### Localisation

The app's own strings go through `t()`: the default label, "Read full
notice" and "Hide full notice", the accessible-name and announcement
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

The line itself: "*RESEARCH PURPOSES ONLY* — this dataset carries a notice.
**Read it**", where the button expands the strip. (As built in 3a, the
line names the dataset with the strip's own words and opens the text
in the reply instead: see the 3a entry at the top.) No new LLM call is
made, so `docs/AGENT_SDK_EVALUATION.md` and
`docs/LLM_INTEGRATION_OPPORTUNITIES.md` are unaffected.

## VR (Phase 3)

`vrHud` already draws a warning `notice` under the title (for a
dataset that didn't load). The data notice takes a second line, the
label with its icon. A press on it opens the full text on a
`CanvasTexture` panel, the pattern `vrTourOverlay` uses. The
dataset-missing notice keeps priority on its line, since a grey
placeholder globe is not the data the notice describes.

(As built in 3b, the label has a bar of its own under the HUD rather
than a second line in it, and every globe's notice is shown; see the
3b entry at the top.)

## Publisher portal

- **The notice library card on `/publish/node-profile`** (Phase 1).
  Admins edit it; others see it read-only, as with the Embedding
  card. Each entry has a label (counter at 40), the text (counter at
  600), an optional language, the icon (three choices, each shown in a
  sample strip, with *Circled exclamation* selected for a new entry),
  *Default* (preselected in the form), a usage
  count that links to the dataset list filtered to that notice, and a
  **live preview rendered by the SPA's own module**, collapsed and
  expanded, so what the admin approves is pixel-for-pixel what
  visitors get. Delete is disabled while a notice is in use and says
  how many datasets use it. *Assign to datasets…* opens a drawer with
  catalog search (reusing the Events tab's `dataset-search.ts`) to
  give many datasets that notice, or *No notice*, at once. Above the
  entries, the node's choice for undecided datasets: *Show nothing*
  (*Show no notice* as built) or *Show the default notice*, with the count of undecided datasets it
  affects ([Undecided datasets](#undecided-datasets-the-nodes-choice)),
  and *Show datasets with a notice on the output page*
  ([The output page](#the-output-page-and-second-life)).
  The hint carries the sentence-case advice and says a change reaches
  visitors within about five minutes.
- **The dataset form** (Phase 1). A *Data notice* select in *Licensing
  & attribution*: *No notice* plus each library entry, with the chosen
  text previewed beneath. A new dataset starts on the default entry,
  if there is one; that is the thread's "populates new datasets", as a
  reference rather than a copy. On a node with a library, the
  readiness checklist shows the server's publish rule as an item, as
  it shows the licence rule; the server is what enforces it. Changing
  a notice the dataset shows to *No notice* or another entry needs an
  editor or admin (question 18), and authors see why. On a node whose library is empty, the field
  doesn't appear.
- **The dataset list and detail** (Phase 1) show each dataset's
  notice, with a filter for each notice, *No notice* and *Not
  decided*. The last is the worklist for a node's existing datasets,
  and reads *Not decided (showing the default)* when the node's option
  is on.
- **Not a visitor banner on every portal page**, as #547's
  nice-to-have imagines. The portal's audience writes the notice, and
  a permanent strip across their working surface would be noise they
  learn to ignore. The preview and the markers answer the question an
  author actually has ("what will visitors see on this dataset?").
  Shannon agreed on #548.

---

## Phases

Each phase is shippable and reviewable on its own. Phase 1 alone
closes #547's acceptance criteria.

### Phase 0 — fix #133

The banner moves below the tabs, the catalog starts below the banner,
and the tabs stay put.

- **The tabs' edge.** While the tabs are on screen, `catalogTabsUI.ts`
  publishes their measured bottom edge as `--catalog-tabs-bottom` on
  `<html>`, and clears it when they hide. `privacy-ui.css` derives the
  banner's top edge from it (`--disclosure-banner-top`): that edge, or
  the safe-area inset, whichever is further down.
- **The catalog's room.** While the full banner is up, `disclosureBanner.ts`
  publishes its measured height as `--disclosure-banner-height`. In
  the empty catalog, where the browse panel is the whole page,
  `browse.css` pads the panel down to the banner's bottom edge. Over
  the globe the banner covers nothing a visitor needs, and no room is
  made there.
- **Short windows.** Where the catalog does not fit the window, it now
  scrolls as a whole, and the card grid keeps a row's height. Before,
  the panel's `overflow: hidden` clipped the filters and toolbar out of
  reach and the grid shrank to 0 px: on a phone on its side, at large
  text sizes, and under the banner's room. These rules hold whether
  the banner is up or not. Made conditional on the banner, a panel the
  visitor had scrolled stayed scrolled after dismissal, with no way to
  scroll it back. Where everything fits they change nothing. The
  Graph, Map and Timeline canvases keep their 320 px floor, so on a
  short window those views scroll too.
- **The layer and the cap.** The banner was at 850, above the Help
  dialog (640/650), so it floated over a modal that had taken the page.
  It and the badge are now at 630: above the browse panel (500) and the
  panels and buttons pinned over it (600), below every modal dialog. A
  tour's transport bar (700) also draws over it. The banner's height is
  capped to the space below its top edge, and in the empty catalog to
  half the window. With large text on a short window it otherwise left
  the catalog 16–19 px. Past the cap the banner scrolls, text and
  buttons together: a focused button scrolls into view, and from one
  the arrow keys scroll the banner. A buttons row stuck to its foot was
  tried and dropped: it hid the end of the text with nothing to say
  there was more.
- **Width and keyboard scrolling.** The banner was centred with
  `left: 50%` and a transform. Review found that, once capped, it took
  no keyboard scrolling at some sizes: from "Got it", Home, the arrows
  and End did nothing, so the start of the text was out of keyboard
  reach (WCAG 2.1.1). This is Chromium, headed and headless, with no
  handler cancelling the keys. In a sweep of overflowing cases (601–1366
  px wide, 24–40 px fonts), the transformed banner failed 4 of 16, all
  at 32 px. Centred by its margins instead, it failed none: 0 of 11 in
  the catalog, and 0 of 5 on `/` at 40 px. Keys pressed in the first
  second and a half after load can still miss, whatever the layout.
  The transform also hid a sizing bug: a fixed box at `left: 50%` takes
  the right half of the window, so between 601 and 1279 px the banner
  was half the window wide, not 640 px. Outside the empty catalog it
  keeps that footprint (`max-width` includes `50vw`): wider, it covers
  the Help button at 601–700 px and the browse panel's close button at
  800 px. The empty catalog makes room for it, so there it takes its
  full width and is 80 px tall rather than 100–140.
- **Reading order and focus.** The banner and badge were appended last
  in `<body>`, about 630 Tab stops from the catalog's search box. They
  now go right after the skip link, first in reading and focus order as
  they are on screen. Dismissing the banner from the keyboard used to
  drop focus to `<body>` while the catalog moved up under it. Now it
  returns focus to where it was before entering the notice, and so
  does the privacy dialog when opened from the banner. A screen reader
  activating a button in place moves no focus, and focus returns to
  where it still is. A mouse press in Safari clears focus to `<body>`
  before the click, so the banner records where focus was on
  `pointerdown`, which comes first; that covers "Got it" as well as
  Privacy settings. Unit tests model the press; it has not been tried
  in Safari itself. The dialog returns focus only to a control still on
  screen, else to the Tools button. The banner is also a key-owning
  region for the page's playback keys, so with a video loaded (a first
  visit through a shared `/dataset/…` link) Home, End and the arrows
  on its buttons are the banner's, not the dataset's.
- **The announcement.** Separately, and a bug of its own: the banner
  was an `aria-live` region, which is read when its content changes,
  and it arrived with its content already in it, so a screen reader
  heard nothing at launch. It is now a labelled region with no
  `aria-live`, and its text, after the region's name ("Privacy notice:
  …"), goes through the page's `#a11y-announcer`. At launch that waits
  until the loading screen starts to fade (`announceDisclosureBanner`,
  called from `main.ts`). The line is about ten seconds of speech, and
  said as the banner is built it would be cut off by the search box
  taking focus. The badge's launch line waits too. Expanding the badge
  announces the banner at once, since focus lands on "Got it".

Both measurements go through one helper, `publishLayoutPx` in
`domUtils.ts`: a `ResizeObserver` on the element's border box, the
window's `resize` as a backstop for a move with no resize, and no write
when the value is unchanged. The observer's writes wait for the next
animation frame. Written inside the callback, the tabs' new edge
resized the capped banner in the same delivery, and the browser
reported a "ResizeObserver loop" page error, which the app's error
capture would send as telemetry. Both are measured rather than derived,
because both follow the browser's font size as well as `--ui-scale`.
The banner publishes its height, not its bottom edge: CSS already knows
its top, and a height cannot go stale when the banner moves without
resizing.

The order matters, and two designs were tried first:

| Design | What went wrong |
|---|---|
| #133's suggestion: push the tabs below the banner while it shows | The tabs covered the search box, and moved back up on dismiss. Anything a visitor learns to find under their thumb should not move |
| Banner below the tabs, nothing else | Review found the banner over the search box at 1280–1440 px wide, over the filter chips at 601–800 px, and over the Help dialog |
| Banner below the tabs, catalog below the banner | This design. The catalog's content moves up once, when the visitor dismisses the banner, a change they asked for |

Outside catalog mode nothing is published and the banner sits where it
always has. Two gaps there predate this change and are left for later.
On `/` at 800–1024 px wide the banner still covers the browse panel's
title and the start of its search box. And at the 1.5× UI scale on a
screen 320–360 px wide, the small-screen badge touches the Catalog
pill's edge.

One gap is this change's own, and also left for later. At large text in
the empty catalog, the half-window cap can leave "Got it" below the
fold inside the banner on load. The reviewer's sweep (601–1366 px wide,
481–820 tall) found this at 46 of 160 overflowing sizes at a 40 px font
and 2 of 45 at 32 px. Only the platform scrollbar says there is more,
and macOS, iOS and Android hide it by default. It is a usability
problem rather than a WCAG failure: a wheel, touch or the scrollbar
reaches the button, and Tab does. Every cue tried that changes the
banner's style after load broke keyboard scrolling of it in Chromium,
which is the Level A requirement:

| Cue tried | Keyboard failures (of 11 sizes) |
|---|---|
| Buttons stuck to the banner's foot | 6, all at 40 px |
| A bottom fade, toggled as more lies below | 2 |
| The fade kept, its height varied by scroll position | 6 |
| The same, updated only after scrolling stops | 5 |

A fade fixed from load kept keyboard scrolling working, but it fades
"Got it" too, once scrolled to the end. A cue that changes nothing on
the banner itself, such as a hint beside it, is still open. So is a
taller cap: at 32 px, the sizes that hide "Got it" fit with the catalog
still getting 93–136 px.

- **Tests:**
  - Unit tests for `publishLayoutPx`: rounding, box, the observer's
    write on the next frame, the window, no box then a box, no
    repeated write, stop with a frame pending, no `ResizeObserver`.
  - For the tabs' edge: shown, resized, moved, hidden, rebuilt, shown
    twice, no box then a box.
  - For the banner: its height (shown and resized, cleared on each way
    out, absent for the badge and present once it expands); its place
    after the skip link; focus returned on dismissal, through the
    badge, and through the privacy dialog, and not to a control that
    has gone, and to the focus a press left in place; the announcement
    deferred, said once, not said after dismissal, said on expansion in
    place of the badge's line; and the region carrying no `aria-live`.
  - For the playback keys: Home, End and the arrows on a button inside
    the banner are left to the banner, while the same button outside
    it steps the dataset.
  - Two gating smoke checks on a first-launch `?catalog=true`. At
    1440×900 and 1280×720: the banner starts below the tabs and
    overlaps no visible control; Help's controls, at least one of them
    in the banner's area, draw over it; the Sphere tab takes a click
    with it up; and back in the catalog, dismissing it leaves the tabs
    where they were, gives the catalog its room back and clears the
    height. At 390×844: the badge is off the tabs, and tapping it opens
    the banner below them, covering nothing, with focus on an on-screen
    "Got it". Removing the room fails both checks, and restoring the
    old layer fails the Help step.
  - Keyboard scrolling of the capped banner was checked by hand, with
    the sweeps above, not by a gating check. One was written and
    dropped: the old banner's failure depends on timing, and the check
    passed against it in the smoke runner while the sweeps caught it.
  - No new scene: `catalog-landing` already captures it.
- **Review:** `Section 508 Accessibility Specialist`, and the `Code
  Reviewer` for the smoke check and `main.ts`.

### Phase 1 — notices, assigned per dataset, end to end

Four PRs, in this order. The first can merge dark, since nothing
renders until the second.

**Seed data.** Fixtures, screenshot scenes and this plan's figures use
a single notice, GSL's dataset-scoped wording as Shannon supplied it
on #548, with the icon `research`:

- Label: `RESEARCH PURPOSES ONLY` (22 characters)
- Text (244 characters): `PLEASE NOTE: This dataset is for
  RESEARCH PURPOSES ONLY. It should not be used to make decisions
  related to the safety of life and property. There is NO GUARANTEE
  that the data will be updated or that this product will continue to
  be available.`

Never the rapidrefresh wording, which speaks for "the information on
this website" and doesn't fit a notice attached to one dataset on a
mixed node.

**1a. Data, API and wire.**
- `src/types/data-notice.ts`: type, limits, `parseDataNotice`, and a
  test.
- `migrations/catalog/0062_data_notices.sql` (the library table, the
  three dataset columns and the two `node_settings` columns) and
  `schema/catalog-schema.sql`.
- `functions/api/v1/_lib/data-notice-store.ts` (new): library reads
  and writes with usage counts, validation, the assignment batch, and
  touching referencing rows on a rewording.
- `functions/api/v1/publish/data-notices.ts`, `data-notices/[id].ts`
  and `data-notices/assign.ts` (new): the routes above, with the 503
  without 0062, audit rows with previous and new text, and snapshot
  busts.
- Dataset mutations: `data_notice_id`, the decision stamp (when and
  who), and the editor gate on removal. `validators.ts`: the publish
  rule in `validateForPublish`, fed by `publishDataset`.
- `publish/node-settings.ts`: `dataNotices.undecided` and
  `dataNotices.output`, with `no_default_notice` (`default_in_use` is
  the library routes', which refuse unmarking or deleting the default
  while the option is on).
- `cli/`: `data_notice_id` among the dataset fields, and
  `import-snapshot --data-notice`.
- `catalog-store.ts` and the detail, preview and feed queries: the
  join, with named columns and a missing-table fallback; the feed's in
  `federation-feed-d1.ts`, and the resolved-notice line in the
  `FederationFeedStore` contract. `dataset-serializer.ts`:
  `WireDataNotice`, appended last.
- The touch: in `data-notice-store.ts`, the assign route and the node
  option write, chosen in SQL in the same batch, stamped in ISO form.
- `public/schema/v1/dataset.schema.json`, `catalog.schema.json` and
  `feed.schema.json`, regenerated by `scripts/build-protocol-schemas.ts`
  (its target list needs no change). `docs/protocol/CHANGELOG.md` (the
  field, the `updatedAt` behaviour change, no resync at deploy, the
  icon rule), `docs/protocol/README.md` (absence claims nothing),
  `docs/CATALOG_FEDERATION_PROTOCOL.md`, `docs/CATALOG_DATA_MODEL.md`
  (the field and the `updated_at` row), `docs/BACKEND_MODULES.md` rows.
- **Tests:** validator edge cases (limits, forbidden characters, an
  unknown `icon` read as `notice`, widen-only reads, duplicate labels,
  one default); the serializer
  with a notice, without one, and on a database without 0062; the
  routes (admin-only writes, field errors, `notice_in_use`, migration
  missing on both a missing column and a missing table, audit, busts);
  assignment (bulk cap, the editor gate on removal, the decision
  stamp); that a rewording touches exactly the referencing rows, and
  the undecided rows when the default is involved, that a save
  changing none of the four fields touches nothing, that bulk assign
  and the option write touch, and that every touch is an ISO string;
  end to end through the feed, with a cursor already past the rows, a
  rewording, and the next page carrying the new text; a row with a
  notice keeping the dataset's `id`, `created_at` and `updated_at`;
  `dataNotice` last in the record, with the existing order pins
  unchanged; the decision columns never on the wire; the publish rule (refused undecided with the option off,
  allowed with it on, no rule on an empty library, never applied to an
  update); and the resolution table row by row.

**1b. The public SPA.**
- *Done (server, first PR).* **Every audited dataset write audits in
  its own batch** (`dataset-mutations.ts`, `asset-uploads.ts` and the
  dataset routes), as the library writes and the bulk assign already
  did, before any visitor is shown a notice. Best effort was enough
  while the record was of decisions; from 1b it is a record of what
  visitors saw (the maintainer, 2026-12-09). Every dataset audit row
  moved, not only the choice's, and the decorations with them, which
  closes the Free plan's 50-query gap (see [Publish API](#publish-api),
  which names the four writes still not audited). Review added two
  rows that were missing: the abandon of a transcode whose binding
  was already dangling, and the `source_digest` a transcode's row
  records, now read in its batch. A publish or retract whose row is
  deleted before it lands answers 404 with no audit row, and one whose
  row is deleted after its batch commits answers 404 with the write
  and its audit row kept; both failed on a null row before.
- *Done (server, first PR).* **The publish rule reads the entry**,
  before visitors are shown one (found reviewing 1a's decisions). It
  counted an undecided dataset as showing the default whenever a
  default entry existed, even one marked `unreadable`, and a draft
  assigned an entry a hand edit later broke published as decided;
  both show visitors nothing. It now asks what a reader would draw,
  through the check the write uses (`noticeEntryState` in
  `data-notice-store.ts`), and refuses the second with a new code,
  `data_notice` / `unreadable`. The publish holds what it judged in
  its UPDATE's own condition (`readPublishNoticeState` returns the
  guard with the context), so a notice or option changed between the
  read and the write holds the publish back with 409
  `concurrent_update` on `data_notice` rather than publishing on a
  decision nobody checked (found in review). The importer's preflight
  reads the default the same way, and refuses a run over a default it
  cannot read.
- *Done (SPA, second PR).* `src/types/index.ts`: `Dataset.dataNotice`.
  `dataService.wireToDataset`: re-parse on the way in, with the
  lenient reader parse (`parseDataNoticeForReader`, added to
  `src/types/data-notice.ts` here), never `parseDataNotice`. It has no
  length bound, removes the characters the producer refuses rather
  than refusing the notice, and reads an unusable label or language as
  absent and an unknown icon as `notice`; only a notice with no text
  left is dropped. (A `legacy` catalog source has no notices, which is
  right: it serves SOS content.)
- *Done (SPA, second PR).* `src/ui/dataNoticeUI.ts` (new): strip,
  disclosure, versioned memory, announcement, and the info-panel mode
  decision. Three departures from the plan as written:
  - **`main.ts` mounts the strip**, not `datasetLoader.ts`, since the
    strip describes every visible panel and only `main.ts` knows them
    all. The seven call sites go through `setInfoPanelMode`.
  - **The announcement is held while the loading screen is up** and
    said as it fades, in the frame the first-launch privacy notice is
    said in, and only for a dataset still on screen. Said at load, it
    went out under the loading screen's status line for a dataset
    nobody could see yet.
  - **The tour placement is in `data-notice.css`**, not `tour.css`, so
    the strip's rules stay in one file. A noticed panel sits over the
    tour's own overlays at any width, not only at ≤ 768 px, since an
    author's caption could cover it on a laptop too. It also sits
    above the tour's controls below 900 px, not only at ≤ 768 px: the
    controls are centred, and a phone turned sideways (812 px) had
    them over the end of the notice. The strip runs full width only
    at ≤ 768 px, where the tour hides the rest of the panel.
  The Orbit button and its dataset prompt now follow the panel's top
  rather than its height, since a lifted panel left the button under
  it. The *Dataset info* switch says, in a description of its own,
  that a notice stays on screen either way.
- *Done (SPA, second PR).* `viewportManager.ts`: indicator icon, the
  `globeLabel` addition and the any-panel rule. `browseUI.ts`,
  `heroPanelUI.ts`, and the Map/Timeline tooltips: catalog markers,
  written by shared helpers in `dataNoticeUI.ts` so the label reads
  one way everywhere. A notice without a label is marked with the
  app's default label in the page's language, not the notice's.
- *Review (SPA, second PR).* Five reviewers (Section 508, Science
  Communicator, Internationalization, Code Reviewer, Federation) read
  the first build. What changed, and the departures it made:
  - **A noticed panel is held to the screen's height.** It is a flex
    column capped to the room between the privacy badge and the bars
    below it; the info body gives way and scrolls first, then the
    notice's text, and the button and header never shrink. Without
    the cap an expanded notice beside an open description ran off a
    phone turned sideways, which the plan had said could not happen.
  - **During a tour the panel sits at layer 620**, over the tour's
    overlays (600) and under the privacy banner (630), Help
    (640/650) and the tour controls (700). The first build put it
    at 650, over Help's dialog. The whole panel is lifted, not only
    the strip, so an expanded description can cover part of an
    author's caption at 812 × 375; that is the accepted cost of the
    notice never being covered.
  - **Orbit's chat panel opens above a noticed panel** rather than
    over it, and the Tools bar, and on a portrait phone the playback
    bar, move up rather than cover it. The first build had Orbit's
    panel over the notice at every size.
  - **The button is named for what it does**: "RESEARCH PURPOSES
    ONLY, panels 2 and 3. Read full notice", with the dataset after
    the panels when the header is hidden ("…, for HRRR Smoke. Read
    full notice"), so the name starts with the words on the button.
    The visible label and panels stay inside the name (WCAG 2.5.3),
    and so does the dataset where it is shown, while a picture
    lingers under another dataset's header (question 21).
  - **The operator's words are read in their own language.** An
    announcement can carry runs with a `lang`, written as spans in
    the live region. A notice whose language is written right to left
    is drawn right to left whatever letter it opens with; any other is
    left to `dir="auto"`, since a Hebrew notice saved without a
    language is stored as `en`. The label lost its 0.02em tracking,
    which pulled joined scripts apart.
  - **Notices are grouped by their full wording**, not by the hash
    the seen-memory stores, so two wordings that hash alike are never
    shown as one.
  - **The reader parse drops a notice only when its text is empty**,
    as the protocol says, rather than when it draws nothing alone.
- *Second review (SPA, second PR).* The Section 508, Code Reviewer
  and Internationalization reviewers read those fixes, and found that
  the surfaces moved off the notice landed on other things. What
  changed:
  - **The two bars keep off each other.** The Tools bar placed itself
    by the playback bar's height, as if that bar sat at the bottom, so
    on a phone it landed on the lifted playback bar. It now measures
    where the playback bar is, and the playback bar places it again
    after moving. The playback bar now clears the notice at any width,
    not only on a portrait phone: on a phone turned sideways (667 px)
    it covered "Read full notice".
  - **Orbit's panel stays usable above the notice.** It stops at the
    row the noticed panel keeps clear, where it had run up under Help
    and the privacy badge, and on a wide screen it stays above its own
    button. **Departure:** where no usable height is left above the
    panel (about 10 rem), a visitor who opens Orbit gets it where it
    always opened, over the info panel, and the notice is covered
    until Orbit closes. That happens on a page at 400 % and, with the
    notice open, on larger phones turned sideways (812 × 375) and a
    640 × 360 embed. Nothing removes the notice or stops it being
    announced. An Orbit too short to read helps nobody, and collapsing
    the notice to make room would take the full text away on first
    contact. **`orbit=open` does not open it there** (decided,
    question 20): it shows Orbit's button instead, in embed mode too,
    with the link's seed waiting in the input, so that no parameter
    covers a notice. The decision is made once, when the link's load
    has finished, against the panel as it stands (for a tour, once the
    tour has started, before the datasets it loads later). A frame
    resized afterwards meets an open Orbit as a visitor's would, and a
    notice the visitor opens under Orbit closes it to its button
    (question 26). The grammar states all of it ("`orbit=open` shows
    Orbit's button where its panel would cover the notice").
  - **A phone's tour caption stands above the notice.** Opened on
    first contact, the notice covered the whole caption sheet on a
    phone held upright. The panel's edge is published during a tour,
    and the sheet stands above it. At 812 × 375 an author-placed
    caption can still meet an open panel, as recorded above.
  - **The strip stops at its button.** On a screen too short for the
    button and the header, the strip shrank below its button, which
    slid under the header. It now stops at the button's measured
    height, and the header is what the panel cuts off.
  - **Accepted:** at 320 × 256 (400 %) with the description open, the
    Tools bar covers most of the 40 px the height cap leaves the
    description, which scrolls. The bar sits where it did before the
    cap. Without the cap the notice could leave the top of the screen.
- *Done (SPA, second PR).* `src/styles/data-notice.css` (new),
  `locales/en.json`, `locales/_explanations.json`,
  `docs/EMBED_URL_GRAMMAR.md` (the "keeps the notice" sentence and a
  changelog row), and the module-map row (in `docs/SPA_MODULES.md`
  since #554).
- **Tests:** unit tests for state, memory, accessible names,
  announcement once per wording, and the preference interaction.
  Screenshot scenes for a dataset with a notice (collapsed and
  expanded, desktop and mobile), a catalog card, an embed, a 2-up
  layout with one panel noticed, and a tour that loads a noticed
  dataset, taken at 375 × 812 and 812 × 375 as well as desktop, since
  the tour hides the panel only at ≤ 768 px and a desktop-only scene
  would pass with the bug in. A unit test for every row of the table
  in [Everything else that hides the info panel](#everything-else-that-hides-the-info-panel),
  and the test that nothing else hides the panel. A smoke assertion
  that the strip is present and expands by keyboard, and one that it
  is still present during a tour at phone width.
  *SPA (done):* the unit tests above, and the table test reads each
  row's methods out of `main.ts` and checks they still ask
  `setInfoPanelMode`. The screenshot budget (45 scenes,
  `scenes.test.ts`) holds three of the scenes: the strip expanded, a
  catalog card, and a tour on a phone, each at desktop and mobile
  width. The rest are smoke assertions, which check more than a
  picture would: the strip opens and closes by keyboard with focus
  kept and outlasts the *Dataset info* switch; embed mode and a
  two-globe layout keep it, with one indicator marked; and during a
  tour at 390 × 844 and 812 × 375 nothing covers it, it is in view,
  and it is clear of the tour's controls.
  *Server (done):* every audited dataset write's audit row exists
  exactly when its write lands: none for a publish a transcode stamped
  after the read, a publish whose notice or option changed after the
  read (409), a publish or retract whose row was deleted before it
  landed (404), a transcode callback whose upload binding moved, or an
  update or create its guard held back, whose decorations are left as
  they were; one for a publish or retract whose row was deleted after
  it committed (404), for the abandon of a dangling binding, for a
  publish with history, and one when a failed history transaction is
  retried without it, which logs no history failure when the cause
  was a missing 0062. A transcode's `from` and `source_digest` are the
  row as the swap found it. A PUT naming every decoration costs the
  same D1 queries as one naming none, and a decoration that fails
  takes the row and its audit row with it. The publish rule refuses
  an undecided row whose default is unreadable and a row assigned an
  unreadable entry, and allows `unknown-icon`; the importer refuses a
  run over an unreadable default. The audit builder refuses a column
  name that is not one and a row recording more than 15 values from
  the row (D1 allows a SQL function 32 arguments). Each guard was
  removed in turn to see a test fail.

**1c. The portal.**
- `src/ui/publisher/components/data-notice-card.ts` (new), mounted by
  `pages/node-profile.ts`: the library, with the live preview from
  `dataNoticeUI`, and the assign drawer over `dataset-search.ts`.
- `dataset-form.ts`: the *Data notice* select, its preview, the
  preselection and the readiness item. `pages/datasets.ts` and
  `pages/dataset-detail.ts`: the column, the filters and the detail
  row.
- **Tests:** fixture-backed scenes for the card and the form field,
  and smoke assertions that assigning a notice in the form shows it
  in the preview, and that the drawer assigns and the usage link
  opens the filtered list. (Implemented 2026-12-12; see the status
  note at the top.)

**1d. The output page and the exhibit card.** After 1b, and before a
node whose exhibit shows research datasets turns notices on.
- `src/output/webDataset.ts`: returns the notice, read with the
  lenient reader parse (1b), beside the
  `MirroredDataset`, rather than adding it to the protocol type the
  desktop link shares. `src/output/webNotice.ts` (new): the caption,
  and the viewer check as a pure function. `webOutput.ts`: shows the
  caption and applies the refuse setting. `output.html`, `output.css`.
- `functions/api/v1/_lib/exhibit-reads.ts`: `noticeLabel` and
  `noticeText`, the budget rule, and `showable` under `refuse`. The
  card's query resolves the notice the way the catalog does, undecided
  default included.
- `scripts/second-life-exhibit/terraviz-exhibit-info.lsl` and its
  README: the label on the floating text, the notice first in *About*.
- `docs/SECOND_LIFE_COMPAT.md` (the card's shape) and
  `docs/EMBED_URL_GRAMMAR.md` (the output page keeps the caption, and
  no parameter removes it).
- **Tests:** the caption decision (with and without a notice, viewer
  or not, letterbox room or not); the refuse setting on the page and
  on `showable`; a card with a 600-character notice in a three-byte
  script, which must keep the notice whole and drop to the label only
  if it can't; and a screenshot scene of the output page with a
  notice. (Implemented 2026-12-12; see the status note at the top.)

**Phase 1 acceptance** (#547's own list, as the answer above scopes
it, and Shannon's review):
- Empty library: no `dataNotice` on any record, nothing rendered, no
  new field in the form, and screenshot diffs against `main` are empty.
- A notice assigned to a dataset: the strip on the default globe,
  `?catalog=true` (cards, then the globe), `?embed=1` and
  `/dataset/<slug>`, for first-time and returning visitors.
- A dataset with no notice, on the same node: no strip, no marker.
- The full text is readable in place.
- Rewording a notice shows on a newly loaded page, on every dataset
  that uses it, within about five minutes, with no rebuild.
- The output page shows the caption in a browser and not in a Second
  Life viewer, the exhibit card carries the notice, and with `refuse`
  neither shows a noticed dataset.
- A notice in use can't be deleted. With the undecided option off, a
  dataset can't be published on a node with notices without a choice,
  through the portal, the CLI or the API. With it on, an undecided
  dataset shows the default notice.

### Phase 2 — mirrored datasets carry their origin's notice

- **No migration.** The subscriber stores each peer row whole in
  `federated_datasets.payload_json`, so a peer's `dataNotice` is
  already kept once Phase 1 is deployed on the peer, by subscribers on
  older builds too. Existing mirrors pick it up because the peer
  touches the rows ([Mirrored rows](#mirrored-rows)).
- What remains is reading it: wherever mirrored rows are first shown
  to visitors, the notice goes through the lenient reader parse (1b)
  and the same strip, attributed to the peer, since its label is the peer's
  untrusted text. Nothing shows mirrored rows yet, so this phase lands
  with whatever first does.
- **Carried from 1b's review** for whichever change first shows
  mirrored rows: two nodes can use the same wording, and 1b groups
  and remembers notices by wording alone, so a peer's notice would
  share a group and a "seen" mark with this node's. Key both by
  origin as well. A peer's label is bounded only by what the strip
  can lay out, so hold it to a length on screen (it is never cut on
  this node's own rows, whose label is at most 40 characters).
  Attribution ("from <peer>") goes outside the label, so it is not
  read as part of the peer's words.
- **Carried from 4b's review:** the exports record no origin.
  `NOTICE.txt`, `manifest.json`'s `dataNotice` and the Analyze CSV's
  notice rows would present a peer's notice as this node's, with this
  node's link, once the zip button or Analyze reaches a mirrored row.
  They need the same attribution, outside the peer's words. And the CSV
  writes a notice verbatim, so a peer's notice opening with `=`, `+`,
  `-` or `@` reaches a spreadsheet as a formula: decide there whether
  untrusted words are defused.
- **Review:** federation code, high-scrutiny (see
  [Review routing](#review-routing)).

### Phase 3 — Orbit and VR

The app-authored caveat in `chatUI` for load actions and analysis
results, and the HUD line and text panel in VR, as described above.
VR waiting until this phase is acceptable to GSL (Shannon, on #548).

- **3a, Orbit.** The app-authored caveat in `chatUI` for load actions
  and analysis results.
  *Implemented 2026-12-13; see the 3a entry at the top.*
- **3b, VR.** The HUD line and text panel.
  *Implemented 2026-12-13; see the 3b entry at the top.*
- **Follow-ups**, from the maintainer's answers to 3a's and 3b's open
  questions. *Implemented 2026-12-14; see the
  [Phase 3 follow-ups](#phase-3-follow-ups) entry at the top.*

### Phase 4 — the notice travels with the data

These are the places a visitor takes the data *off* the page, where a
notice that exists only on screen is lost. Shannon wants them, in
this order:

- **4a. Screenshots** (`screenshotService`): a caption strip with the
  label and text when noticed data is captured. This is where a
  watermark-like form earns its place. *The service turned out to
  capture only for the feedback form and Orbit, so the app saves no
  screenshot for a visitor; recorded, with no code (the maintainer,
  2026-12-13). See the 4b entry at the top.*
- **4b. Zip downloads** (`zipDownloadService`): a `NOTICE.txt` beside
  the data. *Implemented 2026-12-13, with the Analyze panel's CSV
  exports, which this list had missed.*
- **4c. Share text** (`shareService`): the label appended.
  *Implemented 2026-12-13.*
- **4d. Desktop offline downloads,** last: the Rust `DownloadedDataset`
  index stores `title` but no metadata, so an offline view would lose
  the notice. Carry it in the index (`Desktop App Engineer` review).
  *No offline view exists: the desktop cannot start without the
  catalog, which carries the notice. Recorded with no code (the
  maintainer, 2026-12-13); see the 4d entry at the top.*
- **Parked:** the ISO 19115 `useLimitation` crosswalk. (The Second
  Life exhibit card, parked here before, is now part of 1d.)

---

## Non-goals

- **The idle Earth.** With no dataset loaded, the screen shows NASA's
  Blue Marble basemap, not the node's data, so the notice doesn't
  show there (confirmed by Shannon).
- **Desktop output windows** (SOS spheres, domes, projector rigs).
  They render a texture for a physical surface with no chrome by
  design. The operator sees the notice in the control window; a
  physical installation uses its own signage. The web output page and
  Second Life are covered ([above](#the-output-page-and-second-life)).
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
- **Free-text notices on a dataset.** One-off wording is a library
  entry (see [Where it lives](#where-it-lives-a-node-library-assigned-per-dataset)).
- **Rules that assign notices automatically** (by organisation, tag,
  source or workflow). A rule is invisible at the point of publishing,
  and a rule that silently stops matching under-warns, which is the
  failure that matters here. Assignment stays explicit, and bulk
  assignment covers the scale.

---

## Open questions

Resolved, with who answered and where:

1. **Scope of the GSL notice.** It covers only datasets built on
   research-grade data; operational datasets from NODD, SOS and
   similar sources may need no notice or a different one. The
   maintainer answered it first, and Shannon confirmed it on #548.
2. **A second wording today?** No. The research notice is the only
   one, so seed data and screenshots use a single notice (Shannon).
3. **Require a decision before publishing?** Yes, enforced on the
   server (Shannon). With the node's undecided option on, the default
   notice satisfies the rule (the maintainer); see
   [Undecided datasets](#undecided-datasets-the-nodes-choice).
4. **Preselect a notice for new datasets?** Yes in the form, and the
   default also covers datasets created outside it, through the node
   option (Shannon).
5. **Who may take a notice off a dataset?** An editor or admin, with
   the audit row recording who and when (Shannon).
6. **Re-expansion cadence.** Once per wording per browser (Shannon).
   He will come back if counsel asks for once per visit.
7. **Screenshots, downloads and shares?** Yes: screenshots first, then
   `NOTICE.txt` in zip downloads; the label is enough on share text;
   the desktop offline index can follow (Shannon). Phase 4 is ordered
   that way.
8. **A "learn more" link?** Not for v1. Later, an admin-set `https`
   URL on the library entry (Shannon).
9. **Portal: preview and markers instead of a banner?** Yes (Shannon).
10. **Language.** Set by the operator on each notice, `en` by default
    (Shannon).
11. **The icon.** The flask for GSL's research notice. If counsel
    prefers the circled exclamation, that is a setting on GSL's side
    (Shannon).
12. **Naming on the wire.** `dataNotice` (the maintainer; Shannon is
    content with it).
13. **The output page.** A caption outside Second Life, the notice on
    the exhibit card, and a node setting to refuse noticed datasets
    (the maintainer, choosing among the options in Shannon's review).
14. **Feed propagation.** Touch `updated_at` on the rows whose resolved
    notice changes, under four conditions and at the costs listed in
    [Propagating a change](#propagating-a-change-touching-updated_at)
    (the Federation Reviewer). Whether `updatedAt` should instead keep
    meaning "row edited", with a separate feed-position column, is a
    decision for the whole feed, outside this plan.
15. **Mirrored rows.** The origin's notice only; a local admin cannot
    add one to a peer's dataset, so no editing path for mirrored rows
    is opened (the maintainer, 2026-12-09).

Decided after 1a (16 is still open, below):

17. **How far the removal gate reaches.** Decided by the maintainer on
    2026-12-09, after the 1a reviews widened the question (the
    question as raised is kept below):
    - A service token may never take a notice off, on create included
      (done in 1a). That closes a token's delete-and-recreate while the
      node shows its default, not the wider gap, which question 19
      accepts and the audit records.
    - An entry that shows visitors nothing cannot be assigned (done in
      1a), though a dataset already holding one may be saved.
    - An author marking a dataset *No notice* when nothing showed,
      including after deleting and recreating it or before a default
      is turned on, is accepted: authors are trusted publishers, every
      step is audited, and it keeps operational datasets (NODD, SOS)
      markable *No notice* without an editor.
    - Swaps between notices: question 18, decided 2026-12-13.
    - A single dataset's choice is audited in its write's batch from
      1b.

    As raised building 1a: two paths let an author end up without a
    notice an editor assigned, and 1a leaves both open. Swapping one
    notice for another is an author's to make, so an author can trade
    a strict notice for a milder one; the plan only ever said *taking
    one off* needs an editor. And with the undecided option off, an
    author can delete a draft (or retract a dataset and recreate it)
    and save the new row as *No notice*, since nothing showed on the
    new row before. Closing the first means a rule about which notice
    may replace which; closing the second means remembering a decision
    past its row. Both are audited, so neither is silent.
    The security review of the 1a follow-ups widened both. A service
    token reaches further than an author: it can swap the strictest
    notice for the mildest on every dataset, and delete a dataset and
    create it again as *No notice* with the option **on**, since its
    create exemption reads only the new row. Assigning an entry the
    library holds but cannot read (a hand-edited row the read path
    drops) is a removal the gate does not see. And with the option off,
    an author can mark undecided datasets *No notice* before an admin
    turns the default on, keeping them out of it; no delete is needed.
    The audit rows for a single dataset's choice were written after
    the write, best effort, so "audited" held unless that write
    failed; since 1b each is in its write's batch (above), so the
    change and its audit row land together or not at all.
18. **Swaps between notices.** An editor or admin is needed to
    replace a notice a dataset shows with another, as to take it off,
    and a service token never may: the first of the options weighed
    when the question was deferred from 17. Decided by the maintainer,
    who merged [#584](https://github.com/zyra-project/terraviz/pull/584)
    on 2026-12-14. It came back when a security review of the downstream
    pull request carrying data notices to NOAA GSL's fork ranked the
    open swap its first medium finding. Until then an author, or a
    service token across the catalog, could replace a dataset's
    notice with any other entry, so a strict notice could be traded
    for a milder one; GSL's library held one notice, so nothing could
    be swapped yet, but nothing stopped a second entry from being
    added.
    - **What changes.** A create or update that names another entry,
      or *No notice*, over a notice the dataset shows is refused for
      a caller without `content.publish.any`, or with role `service`
      (403 `forbidden` on `data_notice_id`). The write holds the
      notice it read as before, so a notice assigned, or a default
      turned on or moved, between the read and the write refuses the
      choice (403) rather than replacing what landed; a keep that
      loses that race is refused the same way, where it used to be a
      409 whose retry put the old notice back. The portal disables
      the other entries for an author over a shown notice, and
      `import-snapshot` refuses a run naming another entry up front
      (exit 3).
    - **What does not.** What the gate counts as shown (the assigned
      notice, or the default on an undecided dataset while the option
      is on, an unreadable entry included, so it errs toward keeping
      a notice), and what anyone who may edit a dataset may do: give
      a notice where none shows, or keep the one that shows. An
      author can therefore no longer repair a dataset holding an
      unreadable entry by choosing another; an admin saves the entry
      again, or an editor reassigns it.
    - **Left as it was.** Keeping the default an undecided dataset
      shows records a decision for that entry, so the dataset stops
      following the default if an admin later moves it, and leaves
      the *Not decided* view. Any author or token could do that
      before this change, and it never lowers what visitors see at
      the time. It is of a kind with the gaps question 17 accepts,
      and is left for the maintainer to accept or close: treating
      such a keep as no decision would close it.
    - **Ranking notices by strictness**, the other option, would have
      let an author tighten a notice without an editor, at the cost
      of a rank on every entry and a judgement of which wording is
      stricter that the library has no way to make; nothing asked for
      it.
19. **The gate reads only the row being written.** Accepted, and made
    visible in the audit: decided by the maintainer on 2026-12-09,
    choosing the third of the options below. Every dataset audit row
    records the notice of the row it touches, and the values that tie
    it to another row: a delete, written in its own batch, the slug,
    `legacy_id`, title, data and digests of the row it removed; a
    create its slug, title, `legacy_id` and data; an update the
    identity columns it changed, before and after; an upload of a
    dataset's data, and a transcode, the data it replaced and the
    digest (see [Publish API](#publish-api)). A reviewer can follow a
    dataset from a row with a notice to a row without one. Nothing
    refuses the step.

    As raised by the security review of 1a's decisions: a caller who
    may not take a notice off can still move a dataset onto a row
    without one. With the undecided option off, a service token (or an
    author, for their own rows) can delete a draft or retracted
    dataset that held a notice and create it again as *No notice*,
    with its slug and data (and its `legacy_id`, which only an admin
    or a token may set), since nothing shows on a new row then. With
    the option on or off, it can give a dataset's data and title to a
    row marked *No notice*, by a PUT or an upload, and retract or hide
    the original; and a token can move a `legacy_id`, which old links
    and tour files resolve and nothing locks, from a published dataset
    to such a row with two PUTs. A published dataset's slug is locked
    (`slug_locked`, which holds after a retract too), so moving the
    slug itself needs the delete. The audit used to record these as
    ordinary edits, or not at all: `dataset.delete` named only the id,
    a slug or data change did not say which notice each row showed,
    and an upload wrote no audit row. Refusing the delete alone
    would not close it. The options weighed: tie a notice to what
    visitors reach (a slug or a data reference) rather than to the
    row, which is a model change; hold the gate on identity edits too
    (a slug or data change, a retract, a hide or a delete by such a
    caller refused while the row shows a notice); or accept it, as
    question 17 accepts an author's steps, and record the resolved
    notice of every row such a step touches.
20. **`orbit=open` where Orbit would cover a notice.** Decided by the
    maintainer on 2026-12-11, on the Federation reviewer's
    recommendation: where Orbit's panel has no usable height above a
    noticed panel, `orbit=open` shows the Orbit button instead of
    opening the panel, in embed mode too, so no parameter covers a
    notice. A visitor who opens Orbit there still gets the fallback
    (Orbit over the info panel until they close it). Landed in #553
    (`chatWouldCoverNotice` and `offerChat` in `src/ui/chatUI.ts`,
    asked by `applyPosterDeepLinks`). The offer is said to screen
    readers after the notice, and the dataset prompt beside the button
    goes, so a link makes one offer. The question is asked once, when
    the link's own load has finished; question 26 covers a notice the
    visitor opens later. **Kept in v1**, decided by the maintainer the
    same day after the Federation reviewer found it a v2 change by the
    grammar's own rule (changing what an existing value does): it
    reaches only a dataset carrying a notice, which no node shows
    before deploying this; opening the panel there would break the
    guarantee that no parameter covers a notice; Orbit stays one press
    away with the link's question kept; and no consumer known to
    compose `orbit=open` pairs it with a dataset. The grammar's
    changelog row of 2026-12-11 records it, with the yield of question
    26, and #553 is where the decision is recorded. The options
    weighed: keep the fallback for the parameter too, which the grammar
    had stated; keep Orbit above the notice at any height, which makes
    it unusable at 400 % (WCAG 1.4.10); or collapse the notice text
    when Orbit opens, which takes the full text away on first contact
    and still fails at 400 %. The WordPress plugin's
    `src/Embed/UrlBuilder.php` can compose `orbit=open`, but no
    shortcode, block or renderer passes its `orbit_open` flag (checked
    at `cdb6193`), so plugin embeds are unaffected. `poster/` composes
    it in its iframes without a selector (`?orbit=open`,
    `?orbit=open&prompt=tour`), where no dataset loads and no notice
    shows, so the poster is unaffected too.
21. **A lingering picture's dataset, on screen.** Decided by the
    maintainer on 2026-12-11: while a picture stays on a panel whose
    header names another dataset (a load in flight, or one that
    failed), the strip shows that picture's dataset visibly, not only
    in the button's accessible name. The header points a sighted
    visitor at the wrong dataset in that case. `strip` mode, where no
    header names another dataset, keeps the name for screen readers
    only. Landed in #553: "RESEARCH PURPOSES ONLY · for Experimental
    Smoke Forecast", after each label and its panels and in the
    headings of the opened text, the same words as the button's name;
    the phrase moves to a line of its own whole rather than breaking
    after "for".
22. **A failed load keeps its own notice.** Decided by the maintainer
    on 2026-12-11: after a load fails, the strip keeps the failed
    dataset's notice beside the one for the picture still up, since
    the header still describes the failed dataset and a notice that
    errs toward showing is the safer failure.
23. **The notice keeps its keys, button included.** Decided by the
    maintainer on 2026-12-11: `#data-notice`, not only its scrolling
    text, is a region the playback shortcuts leave alone, as Copilot
    asked on #553, so Home and End on its button do not seek. On that
    button the arrows do nothing, where on other buttons they step the
    video.
24. **An author-placed tour caption at 812 × 375.** Confirmed by the
    maintainer on 2026-12-11: an open noticed panel can cover part of
    a caption on a short landscape screen, since the notice must not
    be covered and the case is narrow. A phone held upright already
    moves its caption sheet above the panel.
25. **The description at 400 %.** Confirmed by the maintainer on
    2026-12-11: at 320 × 256 with the description open, the Tools bar
    covers most of the 40 px the height cap leaves it. The notice stays
    on screen, which is the requirement, and the description scrolls
    and can be closed.
26. **Orbit open when the visitor opens the notice.** Decided by the
    maintainer on 2026-12-11, after the Federation reviewer found it:
    above a short notice there can be room for Orbit, and none once
    the visitor presses "Read full notice", so Orbit's panel dropped
    back over the very text they asked to read, at 640 × 360 and
    812 × 375, whoever had opened Orbit. Now Orbit closes to its
    button there, as it does when the visitor opens the dataset's
    details, with the conversation and any text in its input kept and focus
    left on the notice's button (`yieldToNotice`, through the strip's
    `onToggle`). A screen reader hears why Orbit closed, since the
    visitor did not ask it to, and an embed without `chat=1` shows the
    button too, since closing Orbit there would otherwise leave no way
    back to the conversation. Only the visitor's press does it: the strip opening
    itself on first contact never closes Orbit, and where Orbit still
    fits above the opened notice it stays. The alternative weighed was
    to leave it and document it.

Still open:

16. **Does GSL refuse noticed datasets on the output page?** Its call
    once 1d ships; the plan recommends *allow* for a node whose exhibit
    shows research data.

Follow-ups 1a leaves for 1c (all three done in 1c, 2026-12-12):
- An undecided filter on the publisher datasets list
  (`?notice=undecided`), so the portal's triage view can list what the
  bulk assign is for without paging the whole catalog.
- **The dataset form sends `data_notice_id` only when its select
  changed.** A read gives an undecided dataset `null`, and `null` sent
  back takes an assigned notice off. An editor's form loaded before
  another admin assigned a notice would otherwise send `null` on its
  next save and remove that notice, and the server would allow it,
  since an editor may take one off. The server cannot tell a stale
  `null` from a meant one; the form can, by sending only what the
  editor changed. The WordPress plugin's `PublishClient.php` needs the
  same rule if it ever saves a dataset it read.
- **The form reads the notice refusals.** A choice can draw a 403
  `forbidden` or a 409 `concurrent_update` on `data_notice_id`, in the
  field envelope (`src/ui/publisher/api.ts` sends only 400 and 409 to
  the form's validation path today, and `sectionForField` maps neither
  `data_notice_id` nor `metadata`). On `concurrent_update` the form
  offers to save again rather than to reload, since the race was in
  the server's own read and a reload would discard the edit.

And one check before 1d ships: the user-agent token each supported
Second Life viewer sends, verified in-world. 1d shipped the token read
from the viewers' source (`SecondLife/`); the in-world check is step 12
of the exhibit README's smoke test. Done in Firestorm 7.2.4 on 12
December 2026, with the info script's memory (the 1d notes); still owed
in Linden Lab's viewer.

---

## Review routing

From CLAUDE.md's table, by phase. Phases 0, 1b and 1c are UI; 1a and
2 touch high-scrutiny paths (a migration on `datasets`, the publish
API, federation), which get their specialist **plus** the `Code
Reviewer`, and the PR states whether a human outside the loop
reviewed it.

| Touches | Reviewer(s) | Phase |
|---|---|---|
| `src/ui/**`, `src/styles/**`, the output page's caption | `Section 508 Accessibility Specialist` | 0, 1b, 1c, 1d, 3, 4 |
| `migrations/**`, `schema/catalog-schema.sql` | `Code Reviewer` (migration first: CI applies migrations to remote D1 on push to `main`) | 1a |
| `dataset-serializer.ts`, `catalog-store.ts`, `public/schema/v1/**`, `docs/protocol/**`, `docs/CATALOG_FEDERATION_PROTOCOL.md`, a migration on `datasets`, `docs/EMBED_URL_GRAMMAR.md`, `src/services/dataService.ts` inbound copy, the federation mirror | `TerraViz Federation Reviewer` | 1a, 1b, 2 |
| `functions/api/v1/publish/**` | `Application Security Engineer`, `API Platform Engineer`, plus `Code Reviewer` | 1a |
| The exhibit reads (`exhibit-reads.ts`), whose shapes rezzed scripts depend on | `API Platform Engineer` | 1d |
| The output page (`src/output/webOutput.ts`, `webDataset.ts`) | `TerraViz Federation Reviewer` (the embed grammar's readers) | 1d |
| `dataset-form.ts`, `locales/en.json` | `Science Communicator` | 1b, 1c, 4 |
| The touch's side effects on STAC (`stac-history.ts`, `stac-builders.ts`) | `Scientific Data Steward`, as a follow-up | 1a |
| `src-tauri/**` (offline index) | `Desktop App Engineer` | 4 |
| `docentService.ts`, `docentAnalysisTools.ts` (the measurement card's dataset id, kept out of model input) | `AI-Generated Code Security Auditor` | 3 |
| Any other code | `Code Reviewer` | all |

The WordPress plugin's `src/Contract/*` regeneration follows 1a, with
a check of whether it shows `updatedAt` or syncs with `?since=`.

---

## Files at a glance

| Phase | New | Changed |
|---|---|---|
| 0 | — | `src/ui/catalogTabsUI.ts`, `src/ui/disclosureBanner.ts`, `src/ui/domUtils.ts`, `src/ui/playbackController.ts`, `src/main.ts`, `src/styles/privacy-ui.css`, `src/styles/browse.css`, `locales/en.json`, `scripts/screenshots/smoke.ts` |
| 1a | `src/types/data-notice.ts`, `migrations/catalog/0062_data_notices.sql`, `_lib/data-notice-store.ts`, `publish/data-notices.ts`, `publish/data-notices/[id].ts`, `publish/data-notices/assign.ts` | dataset mutations, `validators.ts`, `publish/node-settings.ts`, `catalog-store.ts` and the detail and preview queries, `federation-feed-d1.ts`, `federation-feed.ts` (the store contract), `dataset-serializer.ts`, `cli/` dataset fields and `import-snapshot.ts`, `schema/catalog-schema.sql`, `public/schema/v1/{dataset,catalog,feed}.schema.json`, `docs/protocol/CHANGELOG.md`, `docs/protocol/README.md`, `docs/CATALOG_*`, `docs/BACKEND_MODULES.md` |
| 1b | `src/ui/dataNoticeUI.ts`, `src/styles/data-notice.css` | `src/types/data-notice.ts`, `src/types/index.ts`, `dataService.ts`, `main.ts`, `chatUI.ts`, `toolsMenuUI.ts`, `viewportManager.ts`, `browseUI.ts`, `heroPanelUI.ts`, catalog Map/Timeline UIs, `locales/en.json`, `locales/_explanations.json`, `docs/EMBED_URL_GRAMMAR.md`, CLAUDE.md, scenes, smoke |
| 1c | `src/ui/publisher/components/data-notice-card.ts` | `pages/node-profile.ts`, `dataset-form.ts`, `pages/datasets.ts`, `pages/dataset-detail.ts`, `src/ui/publisher/types.ts`, scenes, fixtures |
| 1d | `src/output/webNotice.ts` | `src/output/webDataset.ts`, `webOutput.ts`, `output.html`, `output.css`, `_lib/exhibit-reads.ts`, `scripts/second-life-exhibit/terraviz-exhibit-info.lsl` and README, `docs/SECOND_LIFE_COMPAT.md`, `docs/EMBED_URL_GRAMMAR.md`, CLAUDE.md, scenes |
| 2 | — | whatever first shows mirrored rows |
| 3 | `chatNotice.ts` (3a); `vrDataNotice.ts` (3b) | `chatUI.ts`, `docentAnalysisTools.ts`, `docentService.ts`, `src/types/index.ts`, `dataNoticeUI.ts`, `chat.css`, `locales/_explanations.json`, `docs/SPA_MODULES.md` (3a); `vrHud.ts`, `vrSession.ts`, `vrInteraction.ts`, `dataNoticeMarkup.ts`, `main.ts`, `docs/SPA_MODULES.md` (3b) |
| 4 | — | `zipDownloadService.ts`, `downloadDialogUI.ts`, `zip-download.css`, `analyzeExport.ts`, `analyzeUI.ts`, `main.ts`, `shareService.ts`, `toolsMenuUI.ts`, `src-tauri/src/download_manager.rs`, `locales/en.json`, `locales/_explanations.json`, `docs/SPA_MODULES.md`, `docs/DATA_DELIVERY_PLAN.md` (`screenshotService.ts` unchanged: 4a recorded, no code) |
