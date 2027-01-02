# Privacy Policy — Terraviz

<!-- internal-only -->
**Draft for review.** This document is the canonical source for the
privacy policy that ships at [`/privacy`](https://terraviz.pages.dev/privacy).
`public/privacy.html` is generated from this file by
`scripts/build-privacy-page.ts` — edit the Markdown, not the HTML.
Needs legal review before release. See
[`ANALYTICS_IMPLEMENTATION_PLAN.md`](ANALYTICS_IMPLEMENTATION_PLAN.md)
for the technical design this policy describes.

For the entropy budget and quasi-identifier analysis backing
the claims in this policy, see
[`PRIVACY_ANALYSIS.md`](PRIVACY_ANALYSIS.md).
<!-- /internal-only -->

Last updated: **draft**

---

## Summary — in plain language

Terraviz is a NOAA Science On a Sphere viewer. We want to
make it better without spying on you. This page explains exactly what
the app records, what it never records, and how you turn everything
off.

- We **do not** use cookies for tracking.
- We **do not** use third-party analytics services.
- We **do not** know who you are — there is no account, no login, no
  persistent identifier.
- We **do** report a small set of anonymous events so we can tell
  whether a build is healthy and which data layers people actually
  use. You can turn this off.
- A richer "research" mode is available, **opt-in only**, that helps
  us understand how people explore Earth data and improves the Orbit
  AI docent.
- Talking to Orbit by voice is **optional**. With the default voice
  setting, your browser's own speech recognition hears you, and some
  browsers do that on their maker's servers (Chrome sends the audio
  to Google). See section 4.

All data we collect stays on Cloudflare infrastructure. What you send
to an AI provider, or to your browser's speech service, is covered in
section 4. Nothing is sold, shared with advertisers, or used for
profiling.

---

## 1. Who runs this

Terraviz is developed by [Zyra Project](https://github.com/zyra-project).
Source code: <https://github.com/zyra-project/terraviz>.

Contact for privacy questions: *[TBD — populate before release]*.

---

## 2. What we collect, in detail

The app has three telemetry modes. You can see which mode you chose —
and change it — under **Tools → Privacy**, except in the app's minimal
embedded view (an address with `embed=1`, which sites embedding the app
normally use), which has no Tools menu (see "The app inside another
site's page" under Mode 1). Whatever your mode, a page sends no
telemetry if your browser sends Global Privacy Control when the page
opens, or if the address the page was opened with turns telemetry off
(section 8). Where there is a Privacy panel, it says when either
applies. An address can turn telemetry off, but `telemetry=1` never
overrides your mode or Global Privacy Control.

### Mode 1 — Essential (on by default)

Small, anonymous events about the health of the app:

- That the app started — with the app version, platform bucket
  (web / desktop / mobile), operating-system family only (macOS,
  Windows, Linux, iOS, or Android — never the version), your
  browser's language setting, three **bucketed** screen signals
  (browser viewport size class, aspect-ratio class, and physical-
  display class — never your exact resolution), whether your
  device supports VR or AR, whether the app is running in its own
  window or inside a frame on another web page and whether the
  address asked for the app's minimal embedded view (never *which*
  page framed it — its address is not read; see "The app inside
  another site's page" below), the country your request came from as
  a 2-letter code (derived by our Cloudflare edge from your IP
  address and attached server-side; the IP itself is never
  written to analytics storage), and which build of the app you
  ran (public, internal, or canary — internal covers staff test
  builds and developers running the app on their own computers, so
  those sessions can be excluded from public dashboards without us
  needing to know your network address), and a `true`/`false`
  flag indicating whether the request carried a valid internal-
  staff single-sign-on header (set by Cloudflare's edge when a
  Zyra-Project staff member is signed in via our internal auth
  layer; the authenticated email itself is **never** stored —
  only the boolean)
- That a data layer was loaded — which layer, whether it came from the
  network or a local cache, how long it took
- That a data layer was unloaded — which layer, how long you viewed it
- Where on the globe the camera settled — the map's center latitude,
  longitude, zoom, and bearing after you stop panning. Coordinates are
  rounded to roughly 100 metres
- When you click on the map — latitude and longitude of the click (also
  rounded), and whether you clicked a marker, a region, or the surface
- When you change layouts, open the tools menu, or change a setting —
  the name of the setting only, never its content
- When you start, skip, or complete a tour — which tour, which task,
  how long each task held attention
- When you enter or exit VR / AR mode — duration and exit reason,
  approximate frame rate
- **Desktop app only** — when you open or close one of the
  multi-monitor projection windows used to drive a Science On a
  Sphere display, a dome, or a projector array: which projection
  geometry it used, which framebuffer size *class* it ran at (a
  rung name like `4k`, never an exact pixel count), and the
  **position** of the monitor in your system's display list (a
  number like 0 or 2 — never the display's name, make, or model).
  Every one of those windows going away is recorded with a
  one-word category for why — including the ordinary case where
  you closed it yourself, and the case where the app refused to
  open one. If one **crashes**, we additionally record a one-word
  category for the kind of failure, how many times the app retried
  before giving up (a count, `0` when it did not try), and whether
  the window carried on afterwards (yes or no). The projection
  windows themselves send
  nothing at all: they are usually being filmed by a capture card
  in front of an audience, so nothing runs in them that does not
  need to. When one cannot play its video, it tells the app over the
  private connection it gets its picture by, and the app records a
  one-word category for that, never which dataset it was
- **A globe that shows only the picture** — a page we serve for a
  globe in a virtual world such as Second Life, or for a kiosk
  screen, with no app around it. Such a page records nothing unless
  whoever controls the globe's address turned it on, by adding
  `telemetry=1`. We ask anyone who does to say so where the globe is.
  It also records nothing if your browser sends Global Privacy Control.
  When it is on, and only in the **first minute** after your browser or
  viewer loads the page, it records:
  - which dataset the globe showed, and how long it took to appear;
  - if the dataset or its video ran into trouble, even trouble it
    recovered from, a one-word reason and the same sanitized error
    summary as below, without the stack detail that Research mode would
    otherwise add.

  That is all. It records nothing that says the page started (no
  operating system, language or screen) and nothing after its first
  minute. It sends nothing after a little over a minute either, even if
  sending failed, and it drops what is still waiting when you leave, so
  nothing shows how long you stayed near the globe. It never records the
  globe's address, where the globe is, who set it up, or who is looking
  at it.

  Like every event, these carry the time they arrived, the country your
  request came from, and a session ID. On a globe the country is your
  real-world country, not where your avatar is, because your viewer
  fetches the page from your own computer, and the time is close to
  when you arrived. If the people who run a globe's region also run the
  TerraViz node it reports to, they hold these rows, and they could
  match that country to an avatar their region recorded arriving at that
  time. A globe whose address is changed before its `#` reloads the page
  in every viewer, and each reload reports again as a new session, so we
  ask owners of measured globes to change only what comes after the `#`.

  The page has no Privacy panel and shows no notice. An Off setting you
  chose in the app applies to such a page only in the same browser, and
  only when the page comes from the same web address origin (the same
  scheme, host and port), as a kiosk's might. A virtual world's viewer
  keeps its own browser, so there your control is the viewer's media
  settings, which stop the globe's page from loading at all, picture
  included
- **The app inside another site's page** — for example a story map,
  an ArcGIS Hub site or a WordPress post that shows TerraViz in a
  frame. The app records the events above as it does on its own site,
  and notes that it is in a frame. It never reads the address of the
  page around it. Even so, some of what it records says something
  about that page:
  - **Which site it was can often be worked out.** An embedded view
    usually opens one particular dataset or tour, and that is
    recorded. Where only one site embeds it, the record points to that
    site. The same is true when this node allows only one site to embed
    it.
  - **How long you had that site's page open.** Your browser tells
    the app it is hidden when the page around it is hidden, so the
    session length recorded is roughly how long that site's page was
    open, from when the frame loaded until you first switched away from
    it or closed it.
  - **The viewport and aspect-ratio classes describe the frame**, the
    box the other site gave the app, not your browser window. (The
    physical-display class is still your screen's.)
  - If the people who run the other site also run the TerraViz node
    it reports to, they hold their own records of visits to their page
    as well as these events, and could match the two by time and
    country.

  The minimal embedded view (an address with `embed=1`, which sites
  embedding the app normally use) shows no Tools menu and no first-run
  notice, so there is no Privacy panel to reach. And in any frame on
  another site, a mode you chose on this site does not carry over:
  current browsers keep a framed page's storage separate for each site
  it appears on. So an embed sends these Essential events unless your
  browser sends Global Privacy Control when the page opens, or the site
  embedding the app turns telemetry off. Either one stops all telemetry
  from that page. Section 8 has the details
- When something goes wrong — a classification of the error (tile
  fetch, video stream, AI model, uncaught exception, browser-console
  message, native crash on desktop, or a globe's page), a short sanitized summary of
  the error class (with URLs, emails, numeric tokens and file paths
  stripped out before it leaves your device), and a count of
  repeats. **No raw stack traces, no URLs, no full error messages,
  no line numbers** at this level
- When you submit feedback — that you did, and which category (bug,
  feature, other, thumbs-up, thumbs-down). The *content* of your
  feedback is stored separately — see section 5

Every event is tagged with a **session ID** — a random identifier
generated when you open the app and discarded when you close it. It is
never written to disk, never linked by us to anything about you, and
regenerates fresh on every launch. It does tie together the events of
one session: on a globe, everything one visit sent in its first minute.
Like the rest of a row, it can be matched by someone who holds other
records of you, as the globe item above describes.

### Mode 2 — Research (opt-in only)

If you turn Research mode on, we additionally record:

- How long you spend on each panel (chat, info, tools, browse, each
  dataset)
- How you interact with the Orbit AI docent — that you sent a message,
  how long the response took, how many tokens were involved, which
  tools (like "load dataset" or "fly to") the model invoked and in
  what order, and whether you followed the model's suggestion
- Whether an Orbit answer seemed to be wrong — detected from thumbs-
  down ratings, from rephrasing the same question, or from abandoning
  a turn
- When you search in the browse panel — a one-way cryptographic hash of
  your query (so we can see common typos and missing datasets without
  ever storing what you actually typed) plus the length and result
  count
- In VR / AR: gesture types (drag, pinch, zoom, flick) and
  magnitudes. Also presses of a button on the floating control
  panel, or on a 3D volume's controls above it, but not which button.
  A press on a data notice, a note the site's operator attaches to
  some datasets, to open it, turn its pages or close it, is counted
  apart from those
- When you answer a tour quiz question — which numbered option you
  chose, whether it matched the correct answer, and how many
  milliseconds passed between the question being shown and your
  click. Questions in our tours are presented as static images
  authored by the tour writer; we identify each one by an
  author-set ID and never transmit the question text or image
  content
- When you use voice with Orbit: whether it was speech-to-text or a
  spoken reply, which voice engine handled it, how it started (the
  microphone button, which hands-free mode, Orbit reading a reply
  aloud on its own, or you tapping a reply's speaker button), the
  language, how long listening took, whether it worked (after a wake
  phrase, whether the 8 seconds ran out), and whether you
  interrupted a spoken reply. Never the audio, and never the words
- When something goes wrong: a sanitized stack frame list — function
  names from our own code and from libraries we ship (MapLibre,
  HLS.js, Three.js), with all URLs, file paths, line numbers, and
  messages stripped. Enough for us to find and fix the bug, not
  enough to reconstruct what you were doing. Errors from browser
  extensions or other sites you visit are dropped entirely

Research mode exists to make the Orbit docent better and to
contribute to open research on how people explore Earth-observation
data. It is **off by default**. You can switch back to Essential or
Off at any time.

### Mode 3 — Off

No telemetry events are sent. The app runs normally.

Separately, a build of the app may be produced with telemetry code
*removed entirely at compile time*. Those builds emit nothing
regardless of any setting — verifiable by network inspection.

---

## 3. What telemetry never captures

These are design requirements for the *telemetry stream* (the
automatic events described above), not for the separate opt-in flows
covered in sections 4 and 5:

- **Your identity.** No login, no account, no email address collected
  automatically
- **The text of your Orbit conversations** — not in telemetry.
  (Conversations *do* leave your device — they are sent to an AI
  provider to generate responses, and rating a response explicitly
  submits that conversation for feedback. See sections 4 and 5 for
  the full picture)
- **Your voice.** Telemetry never contains audio or the words you
  spoke. (Speaking to Orbit sends audio to a speech service to turn
  it into text; section 4 says which one)
- **The text of browse searches.** We hash your query client-side
  before it leaves your device, so telemetry sees typing patterns
  and repeat frequencies but never the words
- **Your precise location.** We do not request geolocation permission.
  The map coordinates we record are the camera's view on the globe —
  which is wherever you navigated to, not where you are. We do
  record a 2-letter country code derived by our Cloudflare edge
  from your IP address (so we can tell if a build is broken in
  one country, for example), but never city, region, latitude,
  longitude, ASN, or IP itself
- **Tracking cookies, advertising identifiers, or fingerprinting
  signals.** The app does not use cookies for analytics. A single
  cookie-free session ID lives in memory for the duration of the
  app. We also do not collect your exact screen resolution, device
  pixel ratio, browser version, installed fonts or plugins, time
  zone, or user-agent string — these are the classic fingerprinting
  signals, and our environment data is bucketed specifically to
  avoid them
- **Page URLs from outside the app, referrer chains, or the addresses
  of other sites you visit.** When another web page shows the app
  inside a frame, telemetry notes that it is framed and never reads
  the page's address; section 2 says what can still be worked out
  about that page
- **Your IP address in the event stream.** Our server sees your IP
  briefly to rate-limit abuse, then discards it — it is never written
  into analytics storage

---

### Crash reports (separate, per-crash consent)

If Terraviz crashes in a way you notice — the globe goes
blank, the app freezes, or a failure dialog appears — we may ask
you if you want to send a crash report for *that specific crash*.
This is a one-time prompt, per crash. Nothing is sent unless you
tap *Send*.

If you do send a crash report, it includes:

- The classified error information described above
- A sanitized stack from the crash
- A buffer of recent error and warning messages from your current
  session, with the same sanitization applied
- Any text you optionally type into the "what were you doing?" box
- A screenshot, only if you opt to attach one

Crash reports go to a separate database from general telemetry and
are used only for debugging.

---

## 4. Orbit — chatting with the AI docent

Orbit is the in-app AI chat assistant. When you send it a message,
the app sends your message to an AI language model to generate a
reply. So the reply can fit what you are looking at, the app also sends
which dataset is on the globe and its date, where the globe is turned
and how far it is zoomed, the app's language, your reading level, how a
3D layer is drawn if one is showing, and recent messages from the
conversation (for the default AI, up to two earlier questions and
answers). There is no way to get an AI reply without that message
leaving your device, by the nature of how AI models work.

### Where your messages go

- **By default on the web**, messages go to a Cloudflare Workers AI
  model, via a small service we run on Cloudflare. Workers AI is
  Cloudflare's own hosted-models offering; messages are processed
  only to generate the reply and are not used to train Cloudflare's
  models. Cloudflare's published policy applies in addition to this
  one. The desktop app calls no AI until you configure one
- **If you configure a different provider** under Orbit settings
  (for example, OpenAI, Ollama running on your own computer, or a
  self-hosted endpoint), messages go directly to that provider, which
  writes the answers, and their privacy policy governs what happens to
  those messages. That provider also gets the edges of your view and the
  countries and oceans in it, readings from the data on the globe, a
  shortened form of older messages, and the picture of a dataset's
  legend when you load one that has no written description. With Vision
  Mode on it also gets a picture of the globe, and the last place you
  pointed at with its value
- **Finding datasets, with a different provider.** The app also sends
  your message, or search words that provider picks from it, to our
  search service, which passes them to Cloudflare Workers AI to find
  datasets that match. We do not store the text. For a minute we keep the
  results, under a code made from the words
- **We do not keep a copy** of your Orbit messages on our servers.
  Our service passes the question to the AI, sends back the answer, and
  stores neither
- **We limit how much one address can use in a day**, to make it
  harder to use up Orbit for everyone. We do not store your IP address
  for this. We use it to pick a number from 0 to 4,095, and we store an
  estimate of the AI time used under that number that day. Many
  addresses could get the same number, but on a quiet day yours may be
  the only one using it. The number is picked again each day (UTC). Old
  entries are deleted the next time someone chats on a later day.
  Cloudflare's database backups can keep them for up to 30 days more.
  To limit how fast one visitor can ask, we also hold your IP address in
  memory, for about an hour or until the server's memory is cleared, and
  do not store it
- **Your chat history stays on your device**, in your browser's
  session storage, which is cleared when you close the tab. Clearing the
  chat clears the history

### Asking Orbit from another place

The people who run this site can let other places, such as a website,
an exhibit or a globe in a virtual world, pass questions to this
site's Orbit. When you ask Orbit there:

- **Your question, and up to two earlier questions and answers**, go
  through this site to Cloudflare Workers AI, as a message typed here
  does. We do not store or log them. We keep only how many questions
  each place asked each day and how much AI time they used
- **If that place is a website your browser asks from**, your IP
  address reaches us with the question, as it does on any web request.
  We hold it in memory, for about an hour or until the server's memory
  is cleared, to limit how fast one visitor can ask, and do not store it
- **If that place has its own server**, we see that server instead of
  you. It may send a random tag so that one visitor cannot use up
  everyone's questions, and we ask places never to send your name or
  account. The tag is held in memory the same way and not stored
- **That place has its own privacy practices**, which this policy does
  not cover

### Vision Mode

The default AI never gets a picture of your globe. If you configure a
different provider, you can turn on Vision Mode in Orbit settings. The
app then attaches a screenshot of your current globe view to each
message, and it goes directly to that provider. We do not receive it.

### Talking to Orbit by voice

Voice is optional. Orbit hears nothing until you tap the microphone
button or turn on a **Hands-free** mode in Orbit settings. The first
time, Orbit shows where your audio will go and starts nothing until
you choose **Start listening**; it asks again if you switch voice
engine, or turn on open mic or wake word, and for push to talk it asks
at your first press. Your browser also asks your permission before the
app can use your microphone. Open mic and wake word stay on in this
browser until you set **Hands-free** back to Off: each time you open
Terraviz after that, the microphone turns on as the app loads, whether
or not the Orbit panel is open. Orbit speaks
its replies only if you turn on **Speak replies aloud** or tap a
reply's speaker button. After a spoken reply, it may also name the
data notices under the reply and say where their full text is. With
**Speak replies aloud** on, it also reads a data notice's full text
when you open the notice under a reply.

What you say is turned into text, and that text becomes your Orbit
message, handled like a typed one (see above), except that it is sent
as soon as Orbit has it, without waiting for you to press Send. In
open mic, that can include what other people nearby said. With
**Hands-free** off, or while the Hands-free mode you chose is not
running, the microphone button listens for one message at a time. If
it is listening when you tap a reply's speaker button, listening stops.
So does opening a data notice under a reply, when Orbit reads it aloud
(see above). What you said up to then is still turned into text, which
waits in the message box instead of being sent. **Our service does not
store recordings of your voice**, and we use audio only to produce the
text.

Where your voice goes depends on the **Voice engine** setting:

- **Automatic** (the default) and **Browser** use your browser's
  built-in speech recognition. Most browsers do this on their maker's
  servers: Chrome sends the audio to Google, Microsoft Edge to
  Microsoft, and Safari to Apple (some Apple devices recognise speech
  on the device). On iPhone and iPad every browser is built on Apple's
  engine, so Chrome there sends the audio to Apple too. Firefox has no
  built-in speech recognition, so with these settings the microphone
  button does not appear there. The browser maker's privacy
  policy applies to the audio, and Terraviz's servers never receive
  it. For spoken replies, most browser voices are built into your
  device. Some are produced online, and then the browser maker
  receives the text Orbit speaks (its reply, the notices it names, or a
  notice you opened): in Chrome, the voices named
  "Google …", and in Edge, those named "… Online". In the desktop
  app, "your browser" is your operating system's built-in web
  component (Apple's on macOS, Microsoft's on Windows, WebKitGTK on
  Linux), and its maker's handling applies
- **Cloud (Cloudflare)** sends your audio to our voice service on
  Cloudflare, which has Cloudflare Workers AI turn it into text. For
  spoken replies, it sends the text Orbit speaks (its reply, the notices
  it names, or a notice you opened) to Workers AI to make the audio. Cloudflare processes these only to produce the text
  or the audio, and does not use them to train models; Cloudflare's
  published policy applies in addition to this one. This engine is not
  available in the desktop app
  - A recording made with the microphone button lasts up to 15
    seconds, and OpenAI's Whisper speech model, running on Workers AI,
    turns it into text
  - In a hands-free mode, where this site has live transcription
    switched on, audio streams through our service and Cloudflare AI
    Gateway to a Deepgram speech model (Nova-3 by default), which
    [Cloudflare runs on Workers AI](https://developers.cloudflare.com/changelog/2025-08-27-partner-models),
    so your words appear as you speak.
    Our service asks the gateway not to keep a log of these streams,
    and each stream ends after at most 60 seconds. Without live
    transcription, each thing you say is sent as one recording, as
    above

The **Hands-free** setting decides when the microphone is on:

- **Off** (the default): only while you are using the microphone
  button
- **Push to talk**: Orbit takes in audio only while you hold the
  microphone button down. After your first press, your browser may
  keep showing the microphone as in use until you change this setting
  or close the page; nothing is sent between presses
- **Open mic**: the microphone stays on while the app is open. The
  microphone button mutes it until you reload the page or change a
  voice setting; set
  **Hands-free** to Off to stop it for good. A detector on your device
  listens for sound loud enough to be speech, and sends audio to the
  voice engine only while it hears it and for about half a second
  after. That can include other people nearby, sound from the app, or
  noise in the room
- **Wake word** (only where this site has set it up; not in the
  desktop app): the microphone stays on, but the wake phrase is
  recognised entirely on your device, and no audio leaves your device
  until Orbit hears the phrase, from you or anyone nearby. Then the
  microphone's audio goes to the voice engine, as
  above, until Orbit has your question, for at most 8 seconds, and
  Orbit goes back to listening for the wake phrase. (With **Cloud
  (Cloudflare)** and no live transcription, it records the whole 8
  seconds.) The microphone button mutes it until you reload the page
  or change a voice setting.
  The wake-phrase detector is downloaded each time this mode starts:
  its model files from a location this site's operator chooses, and
  the code that runs it, unless the operator hosts that too, from the
  jsDelivr content network. Each sees your IP address and this site's
  address

### If you rate an Orbit reply (thumbs up / thumbs down)

Rating a reply is a feedback action, **not** telemetry. See section
5 — it explains exactly what a rating submits.

---

## 5. Feedback submissions

Terraviz has two feedback surfaces, and both store the
content you submit so we can read, triage, and act on it. Storing
your feedback text is the whole point of feedback — this section
exists so you know exactly what each surface captures.

### General feedback (Help → Feedback)

When you submit a bug report, feature request, or other feedback
through the Help panel, we store:

- The text of your feedback, as you wrote it
- The category you chose (bug / feature / other)
- The URL of the page and your browser's user agent
- Any screenshot you explicitly opted to attach
- Any contact email or handle you voluntarily provided
- The app version and currently loaded dataset ID

### Rating an Orbit reply (thumbs up / thumbs down)

When you click thumbs-up or thumbs-down on an Orbit message, the
rating acts as consent to submit **that conversation** for review.
We use these to identify answers that are wrong or unhelpful and
improve the AI docent. Specifically, a rating submits:

- The rating itself (thumbs-up or thumbs-down)
- The assistant reply you rated (truncated to ~16 KB)
- Your most recent message (truncated to ~8 KB)
- Recent conversation context (the newest of the last 100 messages
  that fit in ~48 KB), trimmed to each message's ID, role, text and
  timestamp — no personal metadata beyond that
- If you configured a different AI provider, the system prompt that was
  in effect for that reply (the instructions the app gave the model,
  which include the dataset and the globe view at the time)
- Basic model configuration — the model name, reading level, and
  whether Vision Mode was on
- The dataset that was loaded when you rated, and the turn number
  in the conversation
- Which datasets you loaded from that reply, whether the built-in
  offline helper wrote it, and whether older messages were shortened
- Any free-text comment you optionally add, and any tags you select
- A message ID so that if you change your rating later, we update
  the existing record instead of creating a duplicate

We do this because a thumbs-down without context is unactionable —
we can't fix a bad answer we cannot see. If you would rather rate
without submitting the conversation, simply don't use the
thumbs-up / thumbs-down buttons; nothing is sent unless you click
one.

### Retention and deletion

We retain feedback submissions indefinitely so we can fix the
issues you report. If you want a feedback submission or rating
deleted, contact us (section 1) with the approximate submit date
and enough text to identify it.

---

## 6. Where the data goes

Everything we store runs on **Cloudflare**:

- **Analytics events**: Cloudflare Workers Analytics Engine (30–90 day
  hot retention) and Cloudflare R2 object storage (long-term archive)
  plus Cloudflare D1 aggregate tables for product analytics
- **Feedback submissions and Orbit ratings**: Cloudflare D1 (a
  managed SQLite database)
- **Crash reports**: Cloudflare D1, in a separate table from feedback
- **Orbit's daily limit**: Cloudflare D1, as a day, a number from 0 to
  4,095 and an estimated usage total (section 4)
- **Orbit chat**: our Cloudflare Workers endpoint passes your
  message to the AI model that generates the reply and sends the
  reply back. It does not log or store message contents. If
  you configure a different AI provider in Orbit settings, messages
  go directly to that provider instead, and our search service gets the
  words used to find datasets (section 4)
- **Questions from other places** that this site lets use its Orbit:
  the same path to Workers AI, with no copy of the question or the
  answer kept. Cloudflare D1 holds two counts per place per day
  (section 4)
- **Orbit voice service** (only with the **Cloud (Cloudflare)** voice
  engine): our Cloudflare Workers endpoints pass your audio to Workers
  AI to turn it into text, and the text Orbit speaks (its reply, the
  notices it names, or a notice you opened) to Workers AI to make
  spoken audio. Live transcription goes through Cloudflare AI
  Gateway, which our service asks not to log the stream. Our endpoints
  store none of the audio, the text, or the spoken reply. With the
  default voice engine, audio goes to your browser's speech service
  instead (section 4)
- Served by **Cloudflare Pages**

We do not use Google Analytics, PostHog, Segment, Amplitude,
Mixpanel, Meta Pixel, or any other third-party analytics service.

When Orbit is using the default AI provider, Cloudflare Workers AI
processes the message on your behalf; its own policies apply in
addition to this one. When Orbit is pointed at a different provider,
that provider's policies apply to the messages you send it.

Nothing is sold, shared with advertisers, or used for cross-site
profiling.

### What stays only on your device

- Your chat history with Orbit (in the browser's session storage,
  cleared when the tab closes)
- Your Orbit settings — API URL, model, reading level, Vision Mode
  preference, and the voice settings (voice engine, hands-free mode,
  recognition language, voice, speaking rate, and whether replies are
  spoken), and which voice notices you have agreed to
- On desktop, any AI provider API key you enter (stored in the
  operating system keychain, not in plaintext)
- On desktop, any offline datasets you download (kept in the app's
  local data folder until you delete them)
- Your telemetry mode preference
- Which data notices you have already seen, on the page and in VR, so
  a notice opens by itself only the first time you meet it: up to the
  200 most recent of each, as a short fingerprint of each notice's
  wording, which keeps each list small (the notices themselves are
  public). **Clear visit history** leaves both lists; clearing this
  site's data in your browser removes them
- **Visit memory** — the datasets you've opened, and roughly how
  long you spent reading each one. This powers the "Continue
  exploring" row and the "new since your last visit" badge in the
  catalog. It is stored only in your browser (localStorage) and is
  **never sent to our servers**. You can wipe it any time with
  **Tools → Privacy → Clear visit history**, and clearing site data
  removes it too.

---

## 7. How we use the data

- **Essential events**: to know whether a release is healthy (do
  layers load, do errors spike), to prioritize which datasets and
  features to invest in, to tell whether the app is usable on
  different hardware
- **Research events (opt-in)**: to improve the Orbit AI docent, to
  study how people explore Earth-observation data, and to contribute
  anonymized structured event data to open research including AI
  training corpora. Any data used for training is stripped of session
  identifiers and released only in aggregated or otherwise-anonymized
  form
- **Feedback submissions**: to triage bugs, answer feature requests,
  and improve the app
- **Orbit ratings and rated conversations**: to identify answers
  that were wrong or unhelpful and improve the docent. May be used
  in aggregate, anonymized form for AI model evaluation and training
- **Crash reports**: to fix crashes; retained only as long as needed
  for debugging

We do not use any of this data to target advertising, build user
profiles, or sell to third parties.

---

## 8. Your choices

- **Change telemetry mode** at any time: **Tools → Privacy**. Changes
  take effect immediately — no restart required — except on a page
  that sends no telemetry because of Global Privacy Control or because
  its address turns telemetry off (both below). There the panel says
  so, and the mode you pick is saved for the next page you open where
  neither applies
- **Your browser's Global Privacy Control setting**, a setting in some
  browsers that asks websites not to sell or share your data. If it is
  on when a page of the app opens, that page sends no telemetry,
  embedded or not, whatever your mode. Some browsers and privacy
  extensions turn it on by default. The app checks it only as a page
  opens, so turning the setting on or off takes effect the next time
  you open or reload a page of the app; moving around inside the app,
  such as opening another dataset, doesn't count. On such a page the
  app doesn't show its first-run privacy notice, since nothing it
  describes is collected; the notice appears on the first page you
  open without the signal, and your chosen mode applies again there.
  The desktop app runs in its own window, not in your browser, so your
  browser's setting does not reach it; use the Privacy panel there
- **Inside another site's page** a mode you chose on this site does
  not reach the frame, and the minimal embedded view has no Privacy
  panel at all (section 2). Three things stop an embedded view from
  sending telemetry instead:
  - **Your browser's Global Privacy Control setting**, as above.
  - **The site embedding the app.** It can turn telemetry off for
    everyone who sees its embed, by adding `telemetry=0` to the
    address it embeds.
  - **A browser content blocker** that blocks requests to this site's
    `/api/ingest`.
- **The same `telemetry=0` works on any address of the app**, not only
  an embed: a page opened with it sends no telemetry, the first-run
  notice isn't shown, and the Privacy panel says so. Your own setting
  stays as you left it for pages opened without it. `telemetry=1` never
  overrides your choice: your mode stays as you set it, and Global
  Privacy Control still applies. (The desktop app has no address you
  can change; use the Privacy panel there.)
- **Disable telemetry entirely**: pick "Off" in the same panel
- **Run a telemetry-free build**: the source code is public; you or
  someone you trust can build the app with the compile-time
  telemetry flag disabled. Those builds emit nothing
- **Use Orbit with a self-hosted AI** (for example, Ollama on your
  own computer) so the AI that answers you is your own. Your message, or
  words from it, still goes to our search service to find datasets
  (section 4). Configure this under Orbit settings. (If you speak your messages, the voice
  engine hears them first; see section 4)
- **Choose where your voice goes, or don't use it.** Type instead of
  speaking, keep **Hands-free** set to Off, and pick the **Voice
  engine** whose handling you prefer (section 4). In open-mic and
  wake-word modes, the microphone button mutes the microphone until
  you reload the page or change a voice setting
- **Avoid rating Orbit replies** if you do not want the conversation
  stored for feedback. Ratings are opt-in — nothing is sent unless
  you click thumbs-up or thumbs-down
- **Decline crash reports** when prompted — the app works the same
  either way
- **Request feedback, rating, or crash-report deletion**: contact us
  (section 1)
- **Use the app completely offline**: the desktop build supports
  offline dataset caching. With offline-only use and a self-hosted
  or disabled Orbit, and no voice input, no data leaves your machine

You do not need to accept any analytics, any Orbit rating, or any
crash report to use the app. Turning everything off does not disable
any feature.

---

## 9. Children's privacy

Terraviz is an educational tool and is used in classrooms.
We collect no personal information from any user, regardless of age.
Essential-mode analytics contain no information that could identify a
child (or anyone else) individually. Research mode, Orbit ratings,
and feedback submissions are opt-in actions requiring explicit user
input, and school administrators deploying the app should consider
whether their policies permit them. The Orbit AI docent sends
messages to a third-party AI provider to generate replies; school
administrators should evaluate that too.

Voice needs the same care. With the default voice engine, a browser
such as Chrome sends what a student says to its maker's servers
(section 4), and a hands-free mode keeps the microphone on in a room
full of people. We ask anyone running Terraviz as a public exhibit or
kiosk with a hands-free mode to post signs saying the microphone is
on, since an in-app notice cannot reach everyone within range of it,
and to set the **Voice engine** to **Cloud (Cloudflare)**, so that
visitors' voices do not go to a browser maker (the desktop app has no
Cloud engine). At an exhibit, its operator may already have chosen
**Start listening**, so you may not see Orbit's notice; the sign is
how you are told.

---

## 10. International users

This app is developed in the United States. Cloudflare's global
network means events are handled close to you, but ultimately land in
Cloudflare's storage which may be located outside your country.

Rights that may apply to you depending on your jurisdiction (GDPR,
CCPA, UK DPA, and others) — including the right to access, correct,
or delete personal data — are available on request. Because the
telemetry we collect is anonymous and carries no identifier linked
to you, "access" and "deletion" mostly apply to feedback submissions,
Orbit ratings, and crash reports (section 5 and the Crash reports
subsection in section 3).

*[To be refined by legal review before release — this section
intentionally hand-wavy in the draft.]*

---

## 11. Changes to this policy

Material changes will be announced in the app's changelog and in the
GitHub repository. The "Last updated" date at the top of this page
reflects the most recent change.

---

## 12. Contact

*[TBD — populate before release. Expected: a project email, a GitHub
issue link, and a postal contact if any federal or jurisdictional
requirement applies.]*
