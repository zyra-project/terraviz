# Embed URL Grammar — v1

**Status: stable (grammar v1).** This is the public contract for
deep-linking and embedding the TerraViz web app by URL. It is the
surface external hosts compose against — the companion poster, kiosk
displays, and (the reason it is written down) the WordPress plugin's
Gutenberg blocks and shortcodes
([`WORDPRESS_INTEGRATION_PLAN.md`](WORDPRESS_INTEGRATION_PLAN.md) §3).

Because independent consumers now depend on these parameters, they
are treated as a versioned contract, not incidental query handling:
additive changes are safe; renaming or removing a parameter, or
changing an accepted value's meaning, is a breaking change that bumps
the grammar version and is called out in the Changelog below. This
mirrors the "publish the contract, don't share the source" discipline
in [`architecture/federation-scoping.md`](architecture/federation-scoping.md)
§7 Directive 2 — a host composing these URLs should never have to
read `src/main.ts` to know what is safe to rely on.

The parameters are read at boot by `src/main.ts` and the helpers in
`src/utils/{catalogMode,embedMode,posterDeepLinks}.ts` /
`src/services/deepLinkService.ts`, and `telemetry` by
`src/analytics/pageOptOut.ts`. Behaviour is deliberately
conservative: an unknown parameter value is a silent no-op. The app
does rewrite its own address, at boot and as the visitor moves around:
the dataset on screen goes in the path as `/dataset/<slug>`, and the
catalog view and its filters set their own keys. Every such rewrite
keeps the rest of the query and the part after `#` as they were
(`src/utils/datasetUrl.ts`), so a refresh preserves the linked state
and a key a host set, `telemetry` included, is still there after it.
The output page's parameters (below) are read by
`src/output/webMode.ts`, at load and on every change to the part after
`#`, under the same rules, and applied by `src/output/webOutput.ts`,
`webDataset.ts` and `webClock.ts`.

---

## Base URL

An embed targets a full TerraViz **origin** — the app runs inside the
iframe against its own `/api`, so the host page's own domain is
irrelevant to data loading:

```
https://<terraviz-node>/?<params>
```

`<terraviz-node>` is the canonical deployment
(`terraviz.zyra-project.org`) or a partner-operated node. It is never
the WordPress site's own origin.

---

## Selector parameters — what to show

Exactly one selector is normally used per embed. If more than one is
present, the precedence is `dataset` > `tour` > `catalog` (`?dataset=`
wins, and `?tour=` is skipped when `?dataset=` is also set — step 1
of `applyPosterDeepLinks` in `src/utils/posterDeepLinks.ts`).

| Parameter | Value | Effect | Source |
|---|---|---|---|
| `dataset` | catalog ID (e.g. `INTERNAL_SOS_123`) | Boot straight into that dataset on the globe. | `src/main.ts` initial-load path |
| *(path form)* `/dataset/<id>` | slug or catalog ID | Equivalent to `?dataset=<id>`, and the canonical form: at boot either form is rewritten to `/dataset/<slug>` (the ID, for a dataset without a slug; a reference the catalog doesn't hold is written as given), keeping the rest of the query and the part after `#`. When both forms are present the query wins. A `?preview=` address is not rewritten. | `src/utils/datasetUrl.ts` (`parseDatasetPathname`, `buildDatasetPath`), `src/main.ts` (`writeDatasetUrl`); `src/services/deepLinkService.ts` (`parseDatasetFromUrl`) for desktop deep links |
| `tour` | tour slug, catalog ID, or legacy ID | Boot straight into a tour. Resolves **only** to rows whose `format === 'tour/json'`; a non-tour match is a no-op by design. | `src/utils/posterDeepLinks.ts` (`resolveTourId`) |
| `catalog` | `true` (or any value except `false`/`0`) | Catalog mode — the dataset browser is the primary surface; the globe stays hidden until selection. | `src/utils/catalogMode.ts:24-31` |
| `preview` | opaque token (with `&dataset=<id>`) | Load a token-gated **draft** dataset. For authoring previews, not public embeds. | `src/main.ts` preview deep-link path |

---

## Embed parameters — how much chrome

| Parameter | Value | Effect |
|---|---|---|
| `embed` | `1` (or any value except `false`/`0`) | **Minimal-chrome mode.** Hides the tools menu, help trigger, home button, and Orbit chat trigger with the "Ask the Docent about …" prompt beside it (except as `chat` describes); outside catalog mode also hides the browse overlay and the catalog↔sphere tab control. Keeps the globe and the playback transport. Applied before first paint so no chrome flashes in. |
| `chat` | `1` | Only meaningful with `embed=1`. Keeps the **Orbit chat trigger** for a "dataset + ask Orbit" embed, and the "Ask the Docent about …" prompt shown beside it for a few seconds after a dataset loads. Omit for a minimal embed, which shows neither. Without it, beside a data notice the trigger can still appear: `orbit=open` shows it where its panel would cover the notice, and so does Orbit closing for a notice the visitor opens (see "`orbit=open` shows Orbit's button where its panel would cover the notice", below). Once the trigger has appeared, later dataset loads show the prompt beside it, as with `chat=1`. |

`embed` and `chat` parse with the same truthy convention as
`catalog` (`false`/`0` are the only opt-outs, case-insensitive —
`src/utils/embedMode.ts`). In catalog mode (`?catalog=true&embed=1`)
the browse grid and the tab control are **kept**, since the catalog
grid is the point of that embed, and with them the browse panel's Ask
Orbit button, a way into Orbit without `chat=1`.

**A data notice is always kept.** In the main app, a dataset whose
node attaches a data notice (an operator's disclaimer, such as
"research purposes only": `docs/DATA_DISCLAIMER_PLAN.md`) shows it as a
strip at the top of the info panel. Embed mode keeps that panel, so an
embed shows the notice with nothing to set. No parameter removes it,
`embed=1` included; one that did would be a breaking change (see
Stability guarantees). A visitor can collapse the notice to its label, and it
opens by itself the first time a browser meets a wording. The output
page keeps it too, as a caption that no output-page parameter removes
([below](#the-output-page--a-globes-texture)).

One limit no node can lift: a host page can crop its `<iframe>` so the
info panel's corner is out of view. The panel sits at the bottom left,
or the bottom right in a right-to-left language, and grows upward when
the notice opens. A host showing such a dataset should leave that
corner in the frame, with room above it for a few lines of text.

**`orbit=open` shows Orbit's button where its panel would cover the
notice.** Orbit's chat panel opens above a noticed info panel wherever
about 10 rem of usable height is left above it: at the default
interface scale and the usual text size, where the info panel's top
edge is 232 px or more below the top of the frame, so in a frame about
244 px taller than the info panel. The edge moves in proportion to the
text size: at a 20 px text size it is 288 px. `orbit=open` asks once, when the
link's own dataset or tour has loaded. Where there is too little room,
it leaves the panel closed and shows Orbit's button instead, in an
embed too, where the button otherwise needs `chat=1`; `prompt`'s text
waits in Orbit's input for when the visitor opens it, and a screen
reader hears that Orbit is ready, after the notice. For a `tour` link
the question is asked once the tour has started, before the datasets
it loads later; a tour starts by closing Orbit, and while one plays a
noticed info panel is drawn above Orbit's panel.

A frame meets this more often than in an extreme case: a 640 × 360
embed does on first contact, when the notice opens by itself, as do
larger phones turned sideways (812 × 375) and a page zoomed to 400 %.
An 854 × 480 embed does not. A returning visitor's notice starts
closed, which leaves a 640 × 360 frame room for Orbit, but in an embed
do not count on one: the browser's memory of which notices a visitor
has met is kept apart for each site that embeds the page, or refused to
a frame, so an embed's visitor is usually meeting the notice for the
first time. A node that sets a larger interface scale needs a taller
frame (at 1.5, an info panel whose top edge is about 344 px down). How
tall a notice stands depends on its wording, so these sizes are for a
notice of a few lines, not a guarantee.

What happens after that is the visitor's. One who opens Orbit where
there is no room above gets the panel over the info panel, as for a
dataset without a notice, and the notice is back when it closes. An
Orbit already open when the frame later grows too short for both, a
phone turned sideways or a host page resizing its `<iframe>`, stays
open over the notice the same way, since the question is not asked
again. Both are the app's choice, made so Orbit stays usable once
someone has it open. One case goes the other way: a visitor who opens
the notice to read it in full, under an Orbit that the opened notice
leaves no room for, closes Orbit to its button, with the conversation
and any text in its input kept (in an embed without `chat=1` too, where
the button then shows whenever a dataset is shown for the rest of the
page load), and a screen reader hears why it closed and where the
button is. The notice is announced to screen
readers either way.

---

## Privacy parameters — what the page reports

| Parameter | Value | Effect |
|---|---|---|
| `telemetry` | `1` or `true` (case-insensitive, untrimmed) leaves reporting as the visitor set it; **any other value**, a bare `telemetry` and an empty value included, turns it off | Whether this page load sends the app's anonymous telemetry. It can only turn reporting **off**: `telemetry=1` never turns on telemetry a visitor switched off, and when the key appears more than once, a value that turns it off wins. Read once, when the page loads, from the query **and** the part after `#`, so `#telemetry=0` works too. A later change to the address neither turns it off nor back on, so a host that decides after the frame has loaded has to reload it. Applies to any page of the app, not only `embed=1`. Nothing is stored, so the visitor's own setting stands on their next visit without it. |

**What an embed reports, and what a host can do about it.** An
embedded view (`embed=1`) sends the same anonymous Essential telemetry
the app sends on its own site (`docs/PRIVACY.md` §2). It shows no
first-run notice and no Tools menu, so a visitor has no Privacy panel to
reach. And a mode they chose on the node's own site does not carry into
a frame on another site, because current browsers keep a framed page's
storage separate per site. So the host page's own privacy promise has
to cover it, or the embed code turns it off:

```text
https://terraviz.zyra-project.org/?telemetry=0&dataset=INTERNAL_SOS_123&embed=1
```

Put it first, straight after the `?`, as above. A content system that
escapes the `&` twice turns `&telemetry=0` into a key named
`amp;telemetry`, which the app does not read, so the embed would go on
reporting; the first key has no `&` in front of it to escape.
`#telemetry=0` works as well, for a host that writes its settings
there, since the app keeps both parts of the address whenever it
rewrites it. Then check it works, in a browser that sends no Global
Privacy Control and runs no content blocker, since either also stops
the requests. With the developer tools on the Network tab, load the
embed once without `telemetry=0` and wait until a request to
`/api/ingest` appears (the app sends its first batch a few seconds
after it boots). Then load it with the key and confirm that none
appears over the same wait, at least ten seconds. That check matters
most when the node is someone else's,
because a node that has not deployed this ignores the key, and nothing
a node publishes says whether its build reads it.

Two things hold whatever the host writes:

- **Global Privacy Control turns it off.** A visitor whose browser
  sends it is not reported, on any page of the app, embedded or not.
  It is not a parameter, and `embed=1` changes nothing about it. The
  Privacy panel, where there is one, says so.
- **The framing page is never recorded.** The app notes that it is in
  a frame, and whether `embed=1` was set (`session_start.window_context`);
  it never reads the host page's address. The dataset or tour an embed
  opens is recorded, though, so where only one site embeds it, the
  record points to that site (`docs/PRIVACY_ANALYSIS.md` §9l).

A single `telemetry` value reads the same way on the output page, where
reporting is off unless it is `1` or `true` (below), and a misread fails
toward off on both. Two things differ. The default: a main-app page
reports unless told not to, as it does on the node's own site, and an
output page reports only when told to. And a repeated key: the output
page takes the first value, the fragment's winning over the query's,
while the main app, where the key can only turn reporting off, takes
any value that does.

---

## View modifiers — optional, composable

These layer on top of any selector. Each is independent.

| Parameter | Accepted values | Effect | Notes |
|---|---|---|---|
| `terrain` | `on` | Enable 3D terrain. | Only `on` acts; any other value is a no-op. |
| `labels` | `on` | Show place labels. | " |
| `borders` | `on` | Show country/coastline borders. | " |
| `rotate` | `on` | Start auto-rotation. | " |
| `layout` | `1`, `2`, `4` | Multi-globe grid (`2` = side-by-side). | `src/utils/posterDeepLinks.ts` (`resolveLayout`) |
| `setview` | `1`, `2h`, `2v`, `4` | Legacy/advanced layout form (accepts vertical `2v`). | Prefer `layout`; `setview` is the older dev alias. |
| `orbit` | `open` | Open the Orbit chat panel on load. Where the panel would cover a data notice, show Orbit's button instead, in an embed without `chat=1` too (see "`orbit=open` shows Orbit's button where its panel would cover the notice", above). | Optionally seed the input with `&prompt=tour`. Once shown this way, the button shows whenever a dataset is shown for the rest of the page load, as if the embed had `chat=1`; the globe's home view hides it, as it hides Orbit's button anywhere. A panel opened this way in an embed without `chat=1` leaves no button once the visitor closes it, as it always has, and, since 2026-12-12, no dataset prompt, unless it closed for a notice the visitor opened. |
| `prompt` | `tour` | Seed text for the Orbit input when `orbit=open`. | Unknown values open the panel without a seed. Where `orbit=open` shows the button instead, the seed waits in the input. |

The view toggles (`terrain`/`labels`/`borders`/`rotate`) are applied
by clicking the real Tools-menu buttons, so analytics, accessibility
announcements, and button state stay in sync even when the chrome is
hidden by `embed=1`.

---

## The output page — a globe's texture

The renderer built for physical spheres
([`MULTI_MONITOR_PLAN.md`](MULTI_MONITOR_PLAN.md)) also runs in an
ordinary browser, at a base URL of its own:

```
https://<terraviz-node>/output/output?<params>#<params>
```

The path is exactly `/output/output`. Any path the site doesn't
recognise, `/output.html` included, serves the main app instead.

It draws the globe unwrapped into a 2:1 equirectangular picture with
no chrome, apart from a data notice's caption in an ordinary browser
(below). That is the texture a sphere, a dome or a Second Life
prim is wrapped in
([`SECOND_LIFE_COMPAT.md`](SECOND_LIFE_COMPAT.md) §7). So none of the
main app's parameters apply here, and these apply nowhere else. Two
keys share a name: `dataset`, read more narrowly here (below), and
`telemetry`, with opposite defaults
([Privacy parameters](#privacy-parameters--what-the-page-reports)). A bare
address is the live Earth: today's clouds and the real day/night line.

**The query and the fragment are one parameter set.** A key after `#`
replaces the same key before it. A browser applies a change to the
part after `#` without reloading the page, and the page re-reads its
address on every such change. So a fixed setup can sit in the query,
and anything a controller changes during a session belongs after `#`.
Keep a `#` in the address for the whole session: a change from an
address with a fragment to one without is an ordinary navigation, and
reloads every copy.
Whether Second Life passes a fragment-only change on to every visitor
is [`SECOND_LIFE_COMPAT.md`](SECOND_LIFE_COMPAT.md) §10 question 10.

| Parameter | Accepted values | Effect | Default |
|---|---|---|---|
| `dataset` | the node's own dataset id, the one `GET /api/v1/datasets/:id` takes | Show that dataset. A video plays and an image holds. | the live Earth |
| `fit` | `fill` | Stretch the picture to the page instead of letterboxing it. For a page used as a texture, whose shape the host may not keep at 2:1. | letterbox (`contain`) |
| `width` | `1024`, `2048`, `4096`, `8192` | The picture's width in pixels; its height is half. A video stream is capped at the narrowest rendition at least this wide, and an image takes its narrowest size at least this wide. | the narrowest of these at least as wide as the picture is shown on the page, up to `4096` |
| `rotation` | degrees | The longitude at the centre of the picture once it comes to rest (below), in degrees east: `rotation=90` puts 90°E at the centre. Wrapped round the turn. With `lat` at a pole, where every longitude meets, the meridian the centre sits on: it runs up the picture from the South Pole and down it from the North Pole, so `lat=90&rotation=180` puts 0°E up. | `0` |
| `lat` | degrees, −90 to 90 | The latitude at the centre of the picture once it comes to rest, in degrees north. The picture turns to bring it there with north up, so `lat=-90` puts the South Pole at the centre of an upright sphere. | `0` |
| `zoom` | 0 or more | How far the centre of the picture is magnified once it comes to rest, in the main app's zoom levels. The far side shrinks rather than being cut off, so the whole Earth is still on the sphere. A zoom past about `5.67`, the most the picture can magnify, reads as that most. | `0` |
| `debug` | present | The output's debug readout, drawn on the picture. | off |
| `t` | seconds into the clip, 0 or more | Where the clip is. A `t` past the clip's end wraps round it, paused or playing. The clip's length is its stream's playlist total, the `#EXTINF`s summed, from the first rendition the copy loads. Copies agree on it wherever the renditions do, as they do on the node's own bundles and on the Vimeo streams the node has checked. For those two, the node's exhibit card sends the same sum. A copy with no playlist to read a length from wraps on the video's own length: a single file, or a browser that plays HLS itself rather than through hls.js. | `0` |
| `at` | Unix time in seconds, decimals allowed | When `t` was current. A playing copy shows `t + (now − at) × rate`, wrapped round the clip. | when this copy read the address: at load, or at the `#` change that last changed the clock |
| `rate` | 0.0834 to 12.8 | Playback speed; `1` is the clip's own. The player's own limits are 0.0625 to 16, and a copy needs room above and below the rate to catch up or fall back, so values outside this narrower range read as `1`. | `1` |
| `paused` | present | Hold `t` exactly. Every copy shows the same frame. | playing |
| `telemetry` | `1` or `true` (case-insensitive, untrimmed) to turn it on | Whether the page reports its own anonymous Essential telemetry: which dataset it showed and anything that would not play (below). Followed live, like every other setting. | off |
| `sound` | `1` or `true` (case-insensitive, untrimmed) to turn it on | Play a video's sound track, in each viewer's own copy of the page. Followed live, so a `#` change turns it on or off without a reload, unless the browser refused it (below). | muted |

- **`dataset` is narrower than the main app's.** The app also resolves
  legacy catalog ids (`INTERNAL_SOS_123`) and slugs; this page asks the
  node for exactly the id it is given.
- **A data notice is kept here too.** In an ordinary browser, a dataset
  carrying one shows it in a caption along the bottom of the page: the
  label and the full text, always open, as a `role="note"`. While it
  shows, a letterboxed picture moves to the top so the caption sits in
  the black below it when the page leaves room; at `fit=fill`, or on a
  page wider than 2:1, it covers the foot of the picture. Its height
  grows with the text (up to 600 characters) and with the reader's text
  size, to at most 60% of the page, scrolling inside past that, so on a
  small page it can cover a large share of the picture. A host that
  crops the page's foot crops the caption with it. No parameter
  removes it, `fit=fill` included. In a Second Life viewer, told by the
  `SecondLife/` token its media browser puts in its user agent, the page
  draws no caption, since it is painted onto the sphere there, and the
  exhibit's floating text and About carry the notice instead. That
  token is read from the viewers' source. In-world on 12 December 2026
  a globe in Firestorm 7.2.4 drew no caption and Chrome on the same
  address did; Linden Lab's viewer is not yet checked, and a viewer the
  check misses gets the caption on its sphere.
  A node can also keep datasets with a notice off its output page
  altogether: then `dataset=` with such an id shows the live Earth, is
  not retried, and is rechecked every five minutes, as an open page also
  rechecks a shown dataset's notice. The setting fails closed: one the
  page can't read is a failure, retried like any other (below), so a
  noticed dataset can sit on the live Earth while the node can't read
  it. A dataset withdrawn while shown goes to the live Earth at the next
  recheck and is not asked for again. A desktop output window shows no
  caption: its operator sees the notice in the control window.
- **A dataset that will not show leaves the live Earth up**, on every
  copy, whatever it was showing before. So copies at one globe converge
  on the same picture rather than staying on different ones. They can
  still differ while a dataset loads, and for up to one retry interval
  after the node recovers, since each copy retries on its own schedule.
  A failure that may pass (the node unreachable, an HTTP error, a
  response cut short or not JSON, a picture or stream that will not
  load) is retried after 5 s, 30 s and 2 minutes, then every 5 minutes,
  for as long as the address names the dataset. A dataset the node does
  not have, or cannot put on a sphere (a tour), is not retried. A
  stream that fails after it has started playing is not recovered, and
  keeps its last frame; with telemetry on, its errors are reported.
- **Every value fails closed, one at a time.** A malformed or
  out-of-range value is ignored and that setting keeps its default; the
  page is never refused for it. That includes the clock: each of `t`,
  `at`, `rate` and `paused` has its own default, so `paused` alone
  pauses at the start.
- **Numbers are plain decimals**: digits, an optional point, and an
  optional leading minus. `0x1000`, `4e3` and padded values are not
  numbers here.
- **`debug` and `paused`** follow the
  [truthy convention](#stability-guarantees) exactly as `embed` does.
- **Sound is the browser's to allow.** Every video starts muted, which
  browsers normally let play by itself (one that blocks all autoplay
  holds the first frame, as it always did), and `sound` unmutes it. A
  browser whose autoplay policy wants a click before playing aloud
  refuses, and that copy then plays muted until the page reloads,
  rather than holding a still frame; Second Life's own viewer lets a
  page on a prim play aloud by itself. Each copy plays its own sound
  track, as close to the others as the pictures are: a seek to catch up
  is a skip in the sound, catching up without one plays it up to a
  quarter faster or slower for a while, each pass round a loop repeats
  it, and `rate` changes its speed along with the picture's, within the
  rates the browser plays sound at (some silence it far from 1).
- **`sound` fails toward muted**, as `telemetry` fails toward off: only
  `1` or `true` (case-insensitive, untrimmed) turns it on, so
  `sound=off`, `=no`, a bare `sound` and an empty value leave the page
  muted. A misread would cost everyone within earshot of a globe, who
  never chose it.
- **Paused is exact; playing is close.** Paused copies seek to `t`
  itself. Playing copies steer their video toward the target with the
  desktop outputs' control law, the short way round the loop. They stay
  within a fraction of a second of the clip once settled, but not on the
  same frame. Each pass round the clip restarts the video, which holds
  the picture for about 50 to 250 ms and leaves a copy up to that times
  `rate` behind in the clip until it catches up. So how close copies
  stay depends on the clip's length and the rate. On a short clip at a
  high rate they don't settle at all: a 4.3 s clip at rate 12.8 restarts
  three times a second.
- **A shared clock needs `at`.** Without it each copy times `t` from
  when it read the address, so copies that loaded at different moments
  differ. With it they agree as far as their computers' clocks do, so
  the shared clock assumes visitors' clocks are set from internet time.
- **Whoever controls the globe writes a new `t` and `at` on every
  pause, resume and jump.** Resuming at 40 s and resuming at 70 s are
  then different addresses.
- **`rotation`, `lat` and `zoom` name the view the picture comes to
  rest on, and the picture moves there like a heavy globe.** A change
  to any of them after the `#` sets the picture moving at once. It is
  at full speed after about a quarter of a second, then coasts to a stop
  on the new view, slowing like a spun globe on its bearing: a 30° turn
  is 95% done in about two seconds. A new view that arrives while it
  still moves pushes it on rather than stopping it, so a controller that
  can change the address only once a second still looks like one
  movement. Every copy that applied the same last address turns the
  same way round: the shorter way from that address to the new one, and
  for half a turn, the way that has the centre's longitude counting up.
- **Write the view to rest on, at most once a second.** The picture is
  not a display of the latest value: a composer that animated these
  keys by writing them faster would see the picture trail by most of a
  second, and a back-and-forth swing made every two seconds shrink to
  about 40% of its size.
- **Some views are set at once.** The first reading of an address is
  shown at once, so a copy that opens mid-session matches the others.
  So is every view for a viewer whose browser reports that they asked
  for reduced motion; whether Second Life's browser reports it is not
  known.
- **The camera is the desktop output's.** `lat`, `rotation` and `zoom`
  turn and magnify the picture the way a desktop output that follows
  its control globe does, with north up. Before `lat` and `zoom`
  existed, `rotation` turned the picture about the poles, and it still
  draws the same picture.
- **A `width` change during a session** resizes the picture at once.
  The video cap and the image size follow at the next dataset load.
  With no `width`, the picture's size is read when the address is
  applied, at load and on each `#` change, and not when the page is
  resized.
- **The video cap is for streams.** A dataset with no stream plays its
  single file whatever the width, and a stream with no rendition that
  wide is not capped.
- **Composers must not send `mode`.** It belongs to the desktop
  outputs, is read only from the query, and is outside this contract. A
  `mode` this build does not know draws nothing at all, and one naming
  another geometry reads none of the above.
- **The page reports nothing unless `telemetry=1` turns it on.** It
  loads for everyone in range of a globe, shows no banner and has no
  Privacy panel, and anyone can point a globe at a public node, so only
  a globe whose owner chose to measure it reports. An owner who turns it
  on should say so where the globe is.
  - **What it sends**, only in the first minute after the page loads
    and with nothing sent after about 66 s, even on a retry: which
    dataset reached the picture and how long that took, and a one-word
    reason when a dataset or its stream ran into trouble
    ([`ANALYTICS.md`](ANALYTICS.md), [`PRIVACY.md`](PRIVACY.md)). A
    `telemetry=1` that arrives after that minute reports nothing.
  - **Steer a measured globe after the `#`.** A change before it reloads
    the page in every viewer, and each reload reports again as a new
    visit, which links the visitors present and bounds how long they
    stay.
  - **What it never sends:** a session event (so no operating system,
    language or screen), anything after that first minute, the
    address's text, the globe's location, or anything about who is
    looking. A browser that sends Global Privacy Control gets nothing
    reported whatever the address says.
  - **`telemetry` fails toward off**, the one flag that does: only `1`
    or `true` (case-insensitive, untrimmed) turns it on, so
    `telemetry=off`, `=no`, a bare `telemetry` and an empty value all
    leave it off. It is followed live: a later `#telemetry=0` stops
    further reports, though events the page already queued may still
    be sent.
  - A desktop output window sends nothing itself. Its control window
    reports a stream that died there.

```text
# The live Earth on a 2048×1024 media face
https://terraviz.zyra-project.org/output/output?fit=fill&width=2048

# A dataset, paused on one frame for everyone
https://terraviz.zyra-project.org/output/output?dataset=<id>&fit=fill&width=2048#t=61.2&paused=1

# The same dataset playing from 100 s, as of 17:00 UTC on 24 October 2026
https://terraviz.zyra-project.org/output/output?dataset=<id>&fit=fill&width=2048#t=100&at=1792861200

# The South Pole brought to the centre, magnified, with 0°E running up from it
https://terraviz.zyra-project.org/output/output?dataset=<id>&fit=fill&width=2048#lat=-90&rotation=0&zoom=1
```

---

## The kiosk page — what a globe shows, to read

A screen beside an output-page globe, saying what the globe shows
([`SECOND_LIFE_COMPAT.md`](SECOND_LIFE_COMPAT.md) §7 item 9), at a base
URL of its own:

```
https://<terraviz-node>/output/kiosk#<params>
```

The path is exactly `/output/kiosk`. It shows the dataset's title, the
date the globe shows and whether it is playing, its data notice if it
carries one, its full abstract as plain text, its thumbnail, its legend (the dataset's legend image, or
for a data-encoded dataset its colour bar), and its credit and licence.
In a window at least 2048×1024, the largest media face Second Life
gives and the one the exhibit's kiosk script asks for, it is a fixed
page of that size, scaled to fit and centred; in a smaller window, an
ordinary browser, it is a page that reflows and scrolls. Layout is not
part of this contract. It is display only: nothing on it can be
clicked. It plays no video, runs no WebGL and reports no telemetry.
A node older than this page has no `/output/kiosk`, and a path the site
doesn't recognise serves the main app, which reports Essential
telemetry by default; check the node serves the kiosk before putting
its address on a screen.

**It reads the output page's keys, through the output page's own
reader**, so a kiosk and a globe given the same keys can't read them
differently. It acts on five of them, and accepts and ignores the rest,
so a composer may hand it the globe's own fragment:

| Parameter | Effect on the kiosk |
|---|---|
| `dataset` | The dataset to describe, read from the node (below). Absent, an empty `dataset=`, or a value the output page would refuse is the live Earth, dated now, as it is on the globe. The empty form lets a composer keep a `#` in the address on the live Earth. |
| `t`, `at`, `rate`, `paused` | The globe's clock, exactly as the output page reads it, defaults included. The kiosk shows the date the globe is at: where the clip is, placed on the dataset's span at the cadence its frames step, the instant the main app's time label would show. |

- **Give the kiosk the globe's `at`.** With it, both pages count from the
  same moment and show the same date. Without it, each page counts from
  when it read its address, and two pages loaded a second apart are a
  second apart for good, which on a fast clip is hours of the dataset.
  The exhibit's scripts always write `at` while a clip plays.
- **The date is in UTC**, unlike the main app's time label, which uses
  the viewer's zone. Every visitor at a screen runs their own copy, and
  a presenter pointing at "12:00" needs every copy to say the same. It
  follows the app's rules for when there is a date and when it has a
  time of day: a video is dated only when the dataset gives both ends
  of its span, with the time when its stated period is under a day (or,
  with no period, when its frames step faster than one); a picture shows
  its date, with the time only when its period is under a day, and
  where it gives a second date the kiosk shows the span, where the app
  shows the first. While a clip plays too fast for its date to be read,
  the kiosk writes a coarser one, the day, the month or the year, so it
  changes at most about once a second; paused, it is exact.
- **The clip's length is the node's.** The kiosk plays no video, so it
  takes the length the globe's copies loop on from the node's exhibit
  card (`/api/exhibit/v1/datasets/:id`, its `exactDuration`). While the
  node is still reading it from the stream's playlists, the kiosk shows
  the dataset's whole span rather than a date from a guessed length,
  and reads the card again when it says to, four times at its interval
  and then every 5 minutes for as long as the dataset is shown. For a
  video the node has no playlist for, a single file, the card never
  gives a length, so the kiosk shows the span for as long as it is up.
  A length once given is kept. Where the browser has no Media Source
  Extensions, the globe beside it plays HLS itself and loops on its
  video's own length, so the kiosk shows the span there too; every
  Second Life viewer has them.
- **It describes only what the globe can show.** A dataset the card
  says the globe can't show (`showable: false`: a tour, or a format the
  output page doesn't draw) is the live Earth on the kiosk, as on the
  globe, and so is one the node keeps off its output page for its data
  notice (the card's `noticeRefused`), which is read again every 5
  minutes and comes back if the node stops keeping it off. One the node
  hasn't got says so, and is not asked for again.
- **A data notice is kept here too.** A dataset carrying a data notice
  shows it whole between the date and the abstract, the notice the node
  resolves for every visitor (the record's `dataNotice`), and no
  parameter removes it. In Second Life the output page draws no caption
  (above), so the kiosk is where an exhibit's visitors read the notice
  as text; the floating text and the info script carry its label and a
  shortened copy.
- **What it reads:** the exhibit card, for the length, whether the
  globe can show it, the credit and the licence, and the record
  (`GET /api/v1/datasets/:id`), for the title, full abstract, thumbnail,
  legend and colour scale, and for the whole of a credit or licence
  statement the card cut short. Only the node's own 404
  (`{ "error": "not_found" }`) means it hasn't got the dataset. Any
  other read that fails, or takes longer than 20 seconds, is retried
  after 5 s, 30 s and 2 minutes, then every 5 minutes, while the address
  still asks for that dataset. A read that lands after the address moved
  on is dropped, a failure included. While a dataset is shown, or kept
  off for its notice, both are read again every 5 minutes, past the
  browser's cache, as the output page reads its record, so a notice
  assigned, reworded or removed later reaches a screen left running. A
  read again that fails leaves the screen as it was and is tried again 5
  minutes later, unless the node says it no longer has the dataset (the
  screen says so, where the globe shows the live Earth) or that the
  globe can't show it (the live Earth). In Second Life that is two
  requests every five minutes from each visitor's viewer at the screen.
- **The query and the fragment are one parameter set**, as on the
  output page: keep a `#` for the whole session, so a change never
  reloads the page.
- **Labels are in the viewer's language** where the app has a
  translation, as the main app chooses it: a language chosen in the
  main app on the same site, then a `lang` in the query, then the
  browser's. `lang` is the app's own switch rather than a key of this
  page, and read only before the `#`, so in Second Life it would set the
  language for every visitor at the screen; the exhibit's scripts write
  none. The dataset's own text is as the node holds it.

```text
# The live Earth
https://terraviz.zyra-project.org/output/kiosk#dataset=

# A dataset paused at 61.2 s, the same fragment its globe was given
https://terraviz.zyra-project.org/output/kiosk#dataset=<id>&t=61.2&paused=1

# The same dataset playing from 100 s at twice its speed, as of 17:00 UTC on 24 October 2026
https://terraviz.zyra-project.org/output/kiosk#dataset=<id>&t=100&at=1792861200&rate=2
```

---

## Composition examples

These are the exact shapes the WordPress blocks (and the poster)
compose:

```text
# Single dataset, minimal chrome
https://terraviz.zyra-project.org/?dataset=INTERNAL_SOS_123&embed=1

# Single dataset with terrain + auto-rotate, and Orbit available
https://terraviz.zyra-project.org/?dataset=INTERNAL_SOS_123&embed=1&chat=1&terrain=on&rotate=on

# A tour, minimal chrome
https://terraviz.zyra-project.org/?tour=climate-futures&embed=1

# The full catalog browser, embedded (grid + tab control kept)
https://terraviz.zyra-project.org/?catalog=true&embed=1

# Four-globe layout, embedded
https://terraviz.zyra-project.org/?dataset=INTERNAL_SOS_123&embed=1&layout=4
```

---

## Stability guarantees

- **Additive by default.** New parameters and new accepted values may
  appear without a version bump. A host that ignores unknown
  parameters keeps working.
- **Truthy convention is fixed.** `catalog`, `embed`, and `chat`, and
  the output page's `debug` and `paused`, all treat presence as on and
  only `false`/`0` (case-insensitive, untrimmed) as off. New boolean
  flags should follow the same convention. The exceptions are
  `telemetry`, a privacy switch, on both the main app and the output
  page, and the output page's `sound`, which everyone within earshot of
  a globe hears: for each, only `1`/`true` (case-insensitive,
  untrimmed) is on, and anything else, presence alone included, is off,
  because the usual reading would turn it on for `telemetry=off` or
  `sound=off`. On the main app `telemetry` can only turn reporting off,
  so there `1`/`true` means "as the visitor set it".
- **Breaking changes bump the version.** Renaming or removing a
  parameter, or changing what an existing value does, is a v2 change
  and appears in the Changelog with a migration note.
- **`embed=1` is presentational only.** It never changes what data
  loads or which API is called — only which chrome is visible. A
  host can add or drop `embed=1` on any otherwise-valid URL.
- **No parameter removes a data notice, covers it, or stops it being
  announced.** That holds for every parameter here, `orbit=open`
  included: when the link's own dataset or tour has loaded in a frame
  too short for Orbit's panel and the notice both, it shows Orbit's
  button rather than open the panel over the notice (above). The
  guarantee is about what a link does as the page opens. A visitor who
  then opens Orbit covers the notice until they close it, and a frame
  resized afterwards, by the visitor or the host page, meets an open
  Orbit as a visitor's would. A parameter that removed or covered one
  would be a v2 change, and none is planned: a node may be required to
  show its notices.

---

## Changelog

| Grammar version | Date | Change |
|---|---|---|
| v1 | 2026-07-04 | Initial written contract. Documents the pre-existing `dataset` / `/dataset/:id` / `tour` / `catalog` / `preview` selectors and the `terrain` / `labels` / `borders` / `rotate` / `layout` / `setview` / `orbit` / `prompt` modifiers, and introduces the new `embed` minimal-chrome flag and its `chat` sub-flag. |
| v1 | 2026-10-24 | Additive. The output page (`/output/output`) gains its parameters: `dataset`, `fit`, `width`, `rotation` (the longitude at the picture's centre), `debug`, and the clock `t` / `at` / `rate` / `paused`, each with its own default, read from the query and the fragment alike. No main-app parameter changes. A bare output-page address draws the live Earth it always did, now sized to the page as displayed and with clouds that refresh. Later the same day, also additive: `telemetry=1`, which turns on the page's own Essential telemetry, off by default. It fails toward off rather than following the truthy convention. |
| v1 | 2026-10-25 | Additive, with one behavior change. The output page gains `lat`, the latitude at the picture's centre, and `zoom`, which magnifies it, through the desktop output's follow turn; a zoom past what the picture can magnify (about 5.67) reads as that most. `rotation` keeps its meaning and draws the same picture at rest as before; at a pole it names the meridian the centre sits on. The behavior change: the three keys name the view the picture comes to rest on, and a change to any of them after the `#` now sets the picture moving, coasting to a stop on the new view like a spun globe on its bearing, instead of jumping there. The first reading of an address, and every view for a viewer whose browser reports reduced motion, still jump. Kept in v1 by the maintainer's decision of 25 October 2026, recorded in #501: the section was a day old, and every known composer writes at most once a second, the Second Life limit. **Migration:** a composer that animated `rotation` by writing it faster than once a second now sees the picture trail by about 0.8 s, and its swings shrink to about 40% at 0.5 Hz; write the view the picture should come to rest on, at most once a second. No main-app parameter changes. |
| v1 | 2026-10-26 | One behavior change. The output page's clock (`t`, `at`, `rate`, `paused`) wraps on the clip's playlist total, the `#EXTINF`s summed from the first rendition a copy loads, rather than on the video element's `duration`. That `duration` was the same number until a stream had buffered to its end and then the latest end of every track: measured in Chromium, 21 to 40 ms longer on the node's bundles with a sound track. So a copy changed its period partway through, copies on different engines looped on different periods, and the gap grew with every loop since `at`. A copy with no playlist to read a length from (a single file, or a browser playing HLS itself) still wraps on the video's own length. No key, type or range changes. Kept in v1 by the maintainer's decision of 26 October 2026, recorded in #502: the section was two days old, and the old period was never stable even on one copy. **Migration:** nothing for a composer, which writes the same keys. A copy opened before the change keeps the old period until it reloads, so on a bundle with a sound track it can show a different point of the loop from a new copy; any change before the `#` reloads every copy. No main-app parameter changes. The same day, "Paused is exact; playing is close" was reworded to state its limit, which was already so: each pass round the clip restarts the video, so how close playing copies stay depends on the clip's length and the rate, and on a short clip at a high rate they don't settle. No behavior changes with that. |
| v1 | 2026-10-27 | Additive. The output page gains `sound=1`, which plays a video's sound track. It is muted by default and fails toward muted like `telemetry`, so every address without `sound=1` stays silent; a browser that refuses to play aloud without a click leaves that copy muted until it reloads. A copy loaded before a node deploys this ignores `sound` and stays muted until it reloads, which a `#` change doesn't do, so during a rollout visitors at one globe can hear different things. No main-app parameter changes. |
| v1 | 2026-11-07 | Additive, with one behavior change: the app's address rewrites now keep the part after `#`, which they dropped before (a `?dataset=` link lost it at the boot rewrite). No accepted value changes what it does, and `telemetry` is the only key the main app reads after the `#`. The main app gains `telemetry`: any value but `1`/`true`, in the query or after the `#`, turns off the page's telemetry for that page load, read like the output page's key and failing toward off, and able only to lower what the visitor set. It is the control the maintainer decided on 6 November 2026 for embedded views, which have no notice and no Privacy panel (`docs/PRIVACY_ANALYSIS.md` §9l), and by the decisions of 7 November 2026 it applies on every page of the app, and keeping the part after `#` on rewrites, above, is what stops `#telemetry=0` being lost on a change of dataset. The app also honours Global Privacy Control on every page; that is not a parameter, and it leaves `embed=1` presentational. A node that has not deployed this ignores `telemetry` and reports as before, and nothing a node publishes (its `/.well-known/terraviz.json` included) says whether its build reads the key. Two descriptions corrected with no behaviour change: the app canonicalizes to the path form `/dataset/<slug>`, not from it, and it does rewrite its address after boot. No output-page parameter changes. |
| v1 | 2026-12-10 | Additive, with one behavior change, reaching only a dataset carrying a data notice: in the main app, a dataset carrying a data notice shows it in a strip at the top of the info panel, in embed mode as everywhere, and no parameter removes it ("A data notice is always kept", and the guarantee under Stability). No parameter, type or value is added or removed. The behavior change is the room the strip takes: an embed of such a dataset now draws it in the info panel's bottom corner, and opens it upward the first time a browser meets the wording. Migration: a host that crops its `<iframe>` should leave the bottom-left corner (bottom-right in a right-to-left language) in the frame, with room above it for the notice to open. The output page shows no notice yet. A node that has not deployed this shows no notices, embedded or not. |
| v1 | 2026-12-11 | Two behavior changes to Orbit beside a data notice, both reaching only a dataset carrying one; no parameter, type or value is added or removed. First, `orbit=open`: Orbit's panel opens above the notice where there is room, and where the frame is too short for both when the link's own dataset or tour has loaded (a 640 × 360 embed meeting the notice for the first time, for one), `orbit=open` shows Orbit's button instead of opening the panel, in an embed without `chat=1` too, with `prompt`'s seed waiting in the input ("`orbit=open` shows Orbit's button where its panel would cover the notice"). Second, a visitor who opens the notice under an open Orbit that the opened notice leaves no room for closes Orbit to its button, which an embed without `chat=1` then shows too. Either way, once an embed without `chat=1` has shown the button, it shows wherever a dataset is shown for the rest of the page load. The first changes what an existing value does, which "Breaking changes bump the version" (Stability guarantees) would make a v2 change. Kept in v1 by the maintainer's decision of 11 December 2026, recorded in #553: it reaches only a dataset carrying a data notice, which no node shows before deploying the 2026-12-10 change; opening the panel there would break the guarantee that no parameter covers a notice, which a node may be required to keep; Orbit stays one press away with the link's question kept; and no consumer known to compose `orbit=open` pairs it with a dataset (the poster's links carry no selector, and the WordPress plugin's URL builder can add `orbit=open` but none of its shortcodes or blocks asks it to). Migration: a host that needs Orbit open at load beside such a dataset should give the frame room above the notice. An 854 × 480 frame is enough for a notice of a few lines; more exactly, the info panel's top edge has to be 232 px or more below the top of the frame at the default interface scale and the usual text size (a frame about 244 px taller than the info panel), and 344 px or more at the 1.5 scale a Science On a Sphere deployment uses by default. A dataset's `dataNotice` in the catalog says whether it carries one. A host should not count on a returning visitor's closed notice, which an embed rarely sees. A host that wants no Orbit button at all in a minimal embed of such a dataset cannot be sure of it: leaving out `orbit=open` removes the button the first change shows, but a minimal embed still offers Orbit through the "Ask the Docent about …" prompt it shows for a few seconds after a dataset loads, as it did before, and a visitor who opens Orbit from it and then opens the notice gets the button the second change shows. |
| v1 | 2026-12-12 | One behavior change to `embed`, reaching every embed without `chat=1`; no parameter, type or value is added or removed, and nothing different loads. Such an embed no longer shows the "Ask the Docent about …" prompt that appeared for a few seconds after each dataset loaded. The prompt now follows Orbit's button: it shows where the button shows, so with `chat=1`, outside an embed, and in an embed whose button `orbit=open` or Orbit closing for a notice has shown, where later dataset loads show it beside the button, as with `chat=1`. Until now the prompt was a minimal embed's one way into Orbit, which the `chat` row promised and the 2026-12-11 row named as the reason a host could not be sure of a minimal embed with no Orbit button. That gap is closed for dataset and tour embeds: one without `orbit=open` or `chat=1` now offers no way into Orbit. A catalog embed (`catalog=true&embed=1`) still offers Orbit through the browse panel's Ask Orbit button and the hint shown when a search matches nothing, as before, so there the 2026-12-11 row's caveat stands. This changes what an existing value does, which "Breaking changes bump the version" (Stability guarantees) would make a v2 change. Kept in v1 by the maintainer's decision of 12 December 2026, recorded in #564: `embed=1` is documented as minimal chrome that hides Orbit's way in, and the prompt was an entry point its host had not asked for; nothing different loads, so "`embed=1` is presentational only" still holds; and the prompt is a clickable status line that a keyboard cannot reach, so it was never a way in for every visitor. Migration: a host that wants visitors to be able to open Orbit from an embed should add `chat=1`, which keeps both the button and the prompt. The WordPress plugin's blocks and shortcode add `chat=1` only when their "Show Orbit chat" setting is on, which it is not by default, so its embeds lose the prompt unless it is; no plugin change is needed. |
| v1 | 2026-12-12 | Four behavior changes to the output page; no parameter, type or value is added or removed. The first three reach only a dataset carrying a data notice. First, in an ordinary browser the page draws such a dataset's notice in a caption along its bottom, whose height grows with the text and the reader's text size, up to 60% of the page. No parameter removes it ("A data notice is kept here too"). Second, while a caption shows, a letterboxed picture moves from the centre to the top of the page to make room; at `fit=fill`, or on a page wider than 2:1, the caption lies over the foot of the picture. In a Second Life viewer, told by its user agent, the page draws no caption and the picture stays where it was; that check is read from the viewers' source, and the same day a globe in Firestorm 7.2.4 drew no caption in-world where Chrome on the same address did; Linden Lab's viewer is not yet checked. Third, a node may keep such datasets off its output page, a node setting that is off by default; there `dataset=` with such an id shows the live Earth. Fourth, reaching every dataset shown: an open page asks the node again every five minutes for the record of the dataset it shows or refuses, and for its node profile when that dataset has a notice, so a notice or a setting changed later reaches a page left running, and a dataset withdrawn while shown goes to the live Earth. In Second Life that is a request every five minutes from each visitor's viewer. A node that has not deployed this, or shows no notices, draws the same picture as before, and a copy loaded before a node deploys it shows no caption and ignores the setting until it reloads, which a `#` change doesn't do. The first two change what an existing value does, which "Breaking changes bump the version" (Stability guarantees) would make a v2 change. Kept in v1 by the maintainer's decision of 12 December 2026, recorded in #578: they reach only a dataset carrying a data notice, which no node shows on this page before deploying them; the one known composer of output-page addresses, the Second Life exhibit, is exempt by its user agent; the WordPress plugin composes none; and a parameter that removed the caption would break the guarantee that none removes a notice. Migration: a host that runs the page in a browser as a sphere's or a projector's texture, and needs the picture with nothing over it, should use the desktop app's output windows, which show no caption; one that shows such a dataset at `fit=fill` should expect the caption on the picture's foot, which on a sphere is the South Pole, and one that crops the page's foot crops the caption. |
| v1 | 2026-12-13 | Additive. A new page, the kiosk (`/output/kiosk`), reads the output page's `dataset` and clock keys (`t`, `at`, `rate`, `paused`) through the output page's own reader and describes what the globe shows, with its date in UTC; it accepts and ignores the output page's other keys. It shows a dataset's data notice whole, which no parameter removes; shows the live Earth for a dataset the node keeps off its output page for its notice, as the output page does; reads the dataset again every five minutes while it is shown or kept off, two requests from each viewer at the screen; and, in a browser without Media Source Extensions, shows a video's span rather than a date. Written from 28 October 2026 and dated the day it reaches `main` (#507). No output-page or main-app parameter changes. |

---

## See also

- [`WORDPRESS_INTEGRATION_PLAN.md`](WORDPRESS_INTEGRATION_PLAN.md) §3 — the Gutenberg blocks that consume this grammar
- `src/utils/embedMode.ts` — the `embed` / `chat` reader + body-class application
- `src/analytics/pageOptOut.ts` — the main app's `telemetry` reader, and Global Privacy Control
- `src/utils/datasetUrl.ts` — the `/dataset/<slug>` path form, and the address rewrites that keep the rest of the query and the part after `#`
- `src/utils/catalogMode.ts` — the `catalog` reader
- `src/utils/posterDeepLinks.ts` — `tour` / view-toggle / `orbit` dispatch
- `src/services/deepLinkService.ts` — `/dataset/:id` path form and native `zyra://` links
- `src/styles/embed.css` — the chrome-hiding rules `embed=1` switches on
- `src/output/webMode.ts` — the output page's reader; `webOutput.ts` — how it is applied; `webDataset.ts` — the dataset fetch; `webClock.ts` — the shared clock; `webCamera.ts` — the camera and its glide
- `src/output/kioskMain.ts` — the kiosk page, which reads its address with `webMode.ts`; `kioskPage.ts` — how a reading is applied; `kioskModel.ts` — what it reads from the node and how it dates the globe
- `scripts/second-life-probe/terraviz-globe.lsl` — an in-world composer of output-page addresses, and of a main-app `/?dataset=` link for visitors. Its `globe.test.ts` fails if a key it writes is renamed or removed, or stops accepting a value the script writes; a change in what a value does is not caught there
- `scripts/second-life-exhibit/terraviz-exhibit.lsl` — the exhibit's globe script, composing the same output-page addresses, with `sound=1` besides, from a copy of the smoke-test script's code, held to the page by the same `globe.test.ts`, which likewise doesn't catch a change in what a value does. Unlike the smoke-test script it writes `t` within the clip's loop once it knows the clip's length, from the exhibit card. Its `terraviz-exhibit-info.lsl` gives visitors a main-app `/dataset/<slug>` link, or `/dataset/<id>` for a slug `src/utils/datasetUrl.ts` wouldn't emit
- [`SECOND_LIFE_COMPAT.md`](SECOND_LIFE_COMPAT.md) §7 — why the output page takes these parameters
