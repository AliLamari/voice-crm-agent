# ARCHITECTURE.md — Voice Agent for EspoCRM

Companion to `docs/PRODUCT.md`. PRODUCT.md says what the prototype must do;
this file says how it is built and why. Behavior wins over this document: if
they disagree, PRODUCT.md is right and this file is buggy.

## 1. Principles

1. **One event log is the source of truth.** Session state, transcript, step
   indicator and debug panel are projections of the same stream. Nothing is
   shown to the user that is not backed by an event.
2. **The model proposes, the runtime disposes.** The LLM picks a tool and its
   arguments. Validation, preconditions, locking, navigation and saving belong
   to code. No invariant is enforced by a prompt.
3. **The runtime speaks.** Spoken confirmations of success are composed from
   `ToolResult`, never from model prose. The agent cannot claim what it has not
   observed.
4. **Fast paths are deterministic.** Confirm, cancel and single-field
   corrections are resolved without a network call, because they are the
   invariant-critical turns and because they must feel instant.
5. **Speech is never silent for long.** Every step has a spoken acknowledgement
   and a progress line; latency is covered by words, not spinners.

## 2. Runtime shape

One Bun process. One Playwright Chromium (headless by default, bundled, one tab). One
static page served by the same process. One browser lock.

```
browser mic ──VAD──▶ utterance wav ──▶ STT ──▶ TurnRouter
                                                 │
              ┌──────────────────────────────────┼──────────────────────┐
              ▼                                  ▼                      ▼
        L0 deterministic gate            L1 small model gate     L2 agent loop
        (confirm/cancel/correct)         (paraphrase, multi-slot) (LLM + tools)
              │                                  │                      │
              └──────────────┬───────────────────┴──────────────────────┘
                             ▼
                     Session (state machine)  ──▶ ActionQueue ──▶ CrmAdapter ──▶ Playwright
                             │
                             ├──▶ EventLog ──▶ WebSocket ──▶ UI (transcript, step, debug)
                             └──▶ SpeechComposer ──▶ TTS ──▶ browser audio
```

### Display layer (verified)

The card that shows the CRM is a canvas fed by CDP, not an iframe: the demo
answers with `x-frame-options: DENY` and `frame-ancestors 'self'`, so embedding
is blocked by the site itself.

- Viewport is pinned with `Emulation.setDeviceMetricsOverride` to 1440×900 at
  `deviceScaleFactor: 1`, so canvas CSS pixels map to page pixels with a single
  ratio no matter how the card is laid out.
- `Page.startScreencast` with jpeg quality 90 (60 for the seed frame),
  `maxFramesInFlight: 1`,
  `sendLastFrame: true`. The ack after each send is load-bearing: one missing
  ack stalls the stream permanently.
- The screencast is **change-driven** — a static page emits no frames. A client
  that connects onto an idle screen is seeded with one
  `Page.captureScreenshot` frame, otherwise it stares at a black canvas.
- Input returns through `page.mouse` / `page.keyboard`, serialized in a chain:
  `pointerdown` and `pointerup` arrive in the same tick, and an unawaited pair
  reaches the page as up-before-down — a click that never happens.
- **Leaving the picture is an input too.** Coordinates from the visitor's
  canvas are clamped to the viewport, so the last move still lands on whatever
  sits at the edge and the CRM keeps its hover frame forever. The page therefore
  sends `{type:"mouse", action:"leave"}` on `pointerleave`, `pointerout` with no
  `relatedTarget`, window `blur` and a hidden tab; the server calls the frame
  layer's own clear. The green hand fades after four quiet seconds and comes
  back on the next move, ring or wave.
- Agent cursor targets come from `boundingBox()` of `[data-name=...]` and are
  drawn in our own SVG overlay. The CRM's DOM is touched only to turn off the
  browser's elastic edge: one `<style>` element plus `data-no-elastic-x/-y`
  attributes on scrollers (see below). No layout is altered, no element moved.
- Launch seam: `BROWSER_CDP_URL` switches to `connectOverCDP` for a remote
  browser; nothing downstream changes.

`bun run smoke` is the gate for this layer: it drives a real click through the
input queue, scrolls a panel from its top, and exits non-zero unless every check
passes (12 checks): menu visible, panel scroller present, scrolled > 0 px, ≥ 15
frames inside the gesture window, max frame gap < 120 ms, no backward step, the
edge rule applied to that scroller, wheel→frame < 150 ms, the deltaMode mapping
for pixels/lines/pages, the click changed the URL, click→frame < 300 ms, and the
three contact fields exist. A crash still closes the browser and exits 1. Two consecutive runs on EU: 30 and 29 frames,
max gap 18–22 ms, click→frame 80 ms, both PASS, no orphan Chromium.

### Scrolling (verified)

Three anchors were used, because `scrollTop` alone hides the compositor's
overscroll entirely: the scroller's `scrollTop`, the document's `scrollY`, and the
pixel shift of the panel inside the streamed frames.

- Wheel deltas are forwarded untouched: fractional `deltaY`, `deltaX` and
  `deltaMode`. `0` are pixels and pass through; `1` (lines) is multiplied by the
  scroller's real `line-height` (22 px in EspoCRM; the old hardcoded 16 px lost a
  quarter of the distance); `2` (pages) by its visible height. One function,
  `scaleForMode`, makes that decision and the smoke gate asserts all three.
  Verified: 60 events × 4.4 px = 264 px exactly; 12 lines = 264 px.
- A gesture is delivered as one wheel event per animation frame with the deltas
  summed on both ends (client: one message per frame; server: one wheel per queue
  task), and nothing waits for an acknowledgement. The server-side accumulator
  was measured against a build that forwarded every socket message directly:
  wheel→frame was 22 ms in both, so the second stage costs nothing measurable and
  stays for burst protection.
- Tagging elements to turn off the elastic edge reads layout, so the `scroll`
  handler is throttled to twice per second per element: forcing layout on every
  scroll event would compete with the scroll being measured.
- The page never scrolls under a panel: `scrollY` stays 0 and the wheel does not
  chain. Hit testing follows the rendered content.

### Transport (measured)

There is one path, and nothing else is sent to a viewer:

```
CDP screencast (JPEG, loopback only)
  → helper tab inside the same Chromium: VideoEncoder, VP9, realtime
  → WebSocket (one chunk per frame, 9-byte header)
  → viewer: VideoDecoder → canvas
```

The JPEG is a source, never a deliverable; Bun never touches a codec.

| | value |
|---|---|
| steady-state scrolling | 59–60 fps, **5.7–6.7 Mbit/s** at 1440×900 |
| idle dashboard | 0 frames, 0 bytes — the screencast is change-driven |
| slow scroll | ~1 Mbit/s |
| frame age (public, Cloudflare) | 34–39 ms median, 53–58 ms p95 |
| one wheel → first frame | 120–139 ms |
| CPU, Bun process | 7–14 % |
| CPU, encoding tab | ~11–17 % of a core on the 8-core VPS |

Why 1440×900 and not the 1180 the first build used: the card is ~1387 CSS px
wide, so a 1180-wide stream is upscaled and text looks soft no matter what the
bitrate is. At the same ~6 Mbit/s the wider stream is visibly sharper.

What actually reduces bytes, in order of effect:

1. **A video codec.** Full JPEG frames cost ~56 Mbit/s at 60 fps; VP9 deltas cost
   ~6. Same picture, one tenth the bytes.
2. **Native width.** Removes the upscale instead of paying for it.
3. **Backpressure.** `backpressureLimit: 512 KB` (Bun's default is 16 MB, i.e.
   ~2 s of stale picture) and `send()` returning 0 is counted in `dropped=`.
   Dropping only bounds the queue: under a 10 Mbit/s shaper the frame age stayed
   at ~1.7 s until the bitrate itself came down.

Rejected, with the number that rejected it:

- **JPEG frames to viewers**: 43–58 Mbit/s over the public path.
- **ffmpeg/x264 as the encoder**: better per bit — 53.1 dB (veryfast) and 57.0 dB
  (medium) against 48.5 dB for the browser at equal bitrate on 1188 recorded
  frames — but a steady 3-frame pipeline delay (~50 ms) survived every setting
  meant to remove it (`-tune zerolatency`, `rc-lookahead=0`, `-threads 1`,
  `-flush_packets 1`). Measured frame age 99–137 ms against 34–39, and crops of
  small text were indistinguishable. Removed from the tree.
- **WebRTC**: would add congestion control and adaptive bitrate, which this does
  not have — if the link cannot carry ~6 Mbit/s the picture degrades. It also
  needs TURN/UDP, and the gain was never measured, so it stays out.

Two things make the transport usable rather than merely fast: a viewer that joins
mid-stream gets one still image plus a keyframe (a delta without its key is
garbage), and every frame carries a send timestamp so the page can report its age
— the client measures the clock offset with ping/pong.

There is no fallback. A browser without `WebCodecs` shows that it cannot decode
the stream instead of silently receiving nothing.

The module layout and its dependency rules are in §13.

### Rubber band: deliberately absent

Chromium's elastic edge is compositor physics driven by real input gestures.
Measured here:

- With the wheel injected over CDP, an inner panel pulls 2.4–8.5 px depending on
  how the same distance is split into events, and the body pulls about 2 px.
- `overscroll-behavior: none` drops that to exactly 0, which identifies it as the
  browser's own effect.
- A native `Input.synthesizeScrollGesture` at an inner panel's edge produces no
  animation at all (2 frames, 0 px). The gesture path is not reachable either —
  it did not scroll the panel.
- A finger-written elastic layer was built, tuned, and removed: it matched
  Chromium's own curve (peak 19 px at 276 ms vs the reference 16 px at 270 ms,
  settling by 676 ms vs 700 ms) and still read as wrong in the card, because the
  behaviour it imitates never exists in headless Chromium in the first place.

Decision: no fabricated edge. The card shows exactly what the browser renders;
a headless browser simply has no rubber band to show.

The page turns the effect off with `overscroll-behavior-x` / `-y: none`, but the
rule is applied per element and per axis, never with `*`:

- `* { overscroll-behavior: none }` also disables **scroll chaining** on every
  scroll container on the page, body included. Per-element tagging keeps the rule
  where it is wanted and leaves the chain intact. The reported symptom ("scrolls
  only over an event", "only from the right edge") is what prompted this split;
  it was not reproduced in a controlled measurement, so the causal link between
  the two stays unproven — the split is right on its own merits either way.
- The root (`html`, `body`) gets the attribute unconditionally, even with a zero
  scroll range — a dashboard does not scroll, but list views do.
- Every other element is tagged when a wheel targets it or when it fires `scroll`,
  but only if it actually has something to scroll on that axis. The two axes are
  tagged separately (`data-no-elastic-x`, `data-no-elastic-y`) because
  `overscroll-behavior-x` and `-y` are independent: a vertical-only panel keeps
  passing horizontal wheels to its parent.
- "Can it scroll" is not a property of the element; it is
  `(overflowY is auto|scroll) && scrollHeight > clientHeight + 1`, and the same
  for the horizontal axis. The `+1` absorbs rounding, nothing more.
- Tags are removed when an element stops scrolling, otherwise its children could
  no longer chain through an emptied panel.

Verified after the change: calendar empty area 0→291 px, My Activities 0→200,
My Cases 0→89, while the body and every panel report `overscroll-behavior-x` and
`-y: none`. The one dead spot found (a day-grid overlay with no scrollable ancestor)
is dead in a real browser too.

Axis matrix on a synthetic page (100 % deterministic): a vertical-only panel
scrolls on `dy` and passes `dx` to a horizontally scrolling parent; a
horizontal-only parent passes `dy` to the page; the page itself scrolls on `dy`.
`deltaX` is forwarded end to end, so horizontal wheels are no longer dropped.

## 3. Site map

The map is what the agent knows about the app before it touches it: which
sections exist, where they live, what a visitor can do in each. The live DOM is
what it knows once a section is open. A turn uses both — the map chooses the
section and the vocabulary, the page supplies the state.

Built by `scripts/crawl.ts` (`bun run crawl`): a Playwright run on the demo's own
profile that logs in, reads the navigation (top menu and sidebar), opens every
entry, and records one JSON object per section in `site/espocrm.json`. Built:
103 sections — the 48 navigation entries, the Administration hub with its 53
pages, and Scheduled Jobs — in about six minutes. It runs on its own profile and cancels every form
it opens, so it never writes a record.

The menu's headings are knowledge too. `Activities`, `Support`, `Sales &
Purchases` are containers with no route of their own, so they can never be
sections; the same read records them as `groups` (heading → the sections under
it, plus `parent` for the two nested cases). `bun run crawl:nav` refreshes that
block alone — login, one read of the menu, no page opened and no model call —
which is why `lookupSection("Activities")` answers with its five sections
instead of refusing with a list of a hundred labels.

```
{
  "app": "EspoCRM 10.1.5",
  "builtAt": "2026-12-03T…",
  "sections": {
    "Contact": {
      "label": "Contacts",
      "route": "#Contact",
      "what": "People and companies' contacts; the CRM's main list.",
      "list":   { "columns": ["Name", "Email", "Account"], "actions": ["create", "search"] },
      "create": { "fields": ["firstName", "lastName", …], "required": ["firstName", "lastName"] },
      "detail": { "actions": ["edit", "delete", "stream"] }
    }
  }
}
```

**Semantic pass (measured).** Before building one, four questions were tried in
parallel against six real screens — kind, field meanings, primary action, one-
sentence summary — on `z-ai/glm-5.3-flash` and `anthropic/claude-haiku-5.5`,
with a structural snapshot of the page (inputs, label/value pairs, buttons,
rows, 0.6–1.6 KB):

| facet | result |
|---|---|
| kind | rules win: `has.table` / `has.record` / `has.form` are exact; both models confused the dashboard with a list or "other" |
| field meanings | Haiku 100% (4/4, 3/3, 3/3 on form, form, record); GLM lost two of six answers to truncated JSON, and its 0% rows are that failure |
| primary action | unreliable from labels alone ("Case" for "Create Case", `null` for "Edit"); structure decides: `.header-buttons [data-action=create]`, `.detail-button-container [data-action=save]` |
| summary | good on both, one sentence as asked |
| latency, 4 parallel calls | 1.8–8.4 s, Haiku median ~3.7 s |

Conclusion: the parallel-facet idea is worth it **offline**, in the crawler,
where its output is cached in the map by a structural hash; it is too slow for a
spoken turn and adds a failure mode there. Structure and kind stay rules;
semantic naming uses one call (fields + summary), not four. Haiku is the model
to trust here; GLM Flash is cheaper but broke JSON on a third of the screens.

Rules that keep the map honest:

1. **Built offline.** The crawl never runs inside a turn; a turn reads the file.
2. **Committed, one file.** Regenerated when the app changes, not on every start.
   Startup compares the navigation labels with the map and logs a mismatch; a
   stale map is a warning, never a crash.
3. **Retrieved, not pasted.** A turn gets the current section plus its one-hop
   neighbours — the whole file would cost more tokens than the conversation.
4. **Never the truth.** Invariant 7.3: every action re-reads the live page. The
   map may be wrong about the app; the page cannot be wrong about itself.
5. **Descriptions are written once.** `what` is generated at crawl time from the
   section's own text, and the section keeps a `textHash` of that text. A
   re-crawl reuses `what` while the hash matches, so only changed screens cost a
   model call; answering "what is this page" then costs nothing at runtime.

## 4. Event log

**As built.** One array in `server.ts`: `{ at: number; kind: "agent" | "user" |
"tool" | "error"; text: string }`. Every append is broadcast as `type: "event"`,
and the last lines are kept for the suggestion model. Nothing is replayed: the
chat is what the page has shown since it loaded, so a row never appears without
a step behind it, and a reload begins with an empty feed. A socket that
reconnects without a page load keeps the chat already on screen.

**Design target, not built.** A structured event carrying state transitions,
tool arguments and results, and draft revisions, plus a `--replay <file>` mode
that feeds a saved log into the same UI without a browser. It becomes necessary
when a conversation has to be read after the fact; with one process holding
everything in memory it is not needed yet.

## 5. Turn routing

Three stages, tried in order. Each stage declares what it may produce.

**L0 — deterministic gate (0 ms, no network).**
Regex + grammar over the transcript, scoped by current state:

| Input | Recognised in state |
|---|---|
| `yes`, `yeah`, `sure`, `okay`, `go ahead`, `save it`, `do it` | `AWAITING_CONFIRMATION` |
| `no`, `wait`, `stop`, `cancel`, `hold on` | any active state |
| `last name is X`, `change the email to Y`, `<field> …<value>` | any active state |

L0 is the only stage allowed to emit `confirm`. It is intentionally narrow: a
miss goes to L1, and a false positive is worse than a miss.

**L1 — small model gate (designed, not built).**
Small, fast chat model with a 200-token prompt and a JSON-schema response:

```ts
{ intent: "confirm" | "cancel" | "correct" | "new_task" | "question" | "unclear",
  slots: { field?: string; value?: string }[],
  confidence: number }
```

Rules: `confidence < 0.7` → treated as `unclear` (agent re-asks, never acts).
L1 may not emit `confirm` unless the transcript contains an affirmative token
found by L0 as well — the deterministic gate has the final say on the
irreversible turn. Published miss goes to L2 only when intent is `new_task` or
`question`.

**L2 — agent loop.**
Tool-calling model with the tools from PRODUCT.md §8.1, the live page snapshot
and the draft. Produces `navigate`, `click`, `type`, `submit` and the read tools,
plus the one sentence it says about each step. Its words are spoken; the step only
happens when the tool call runs.

**As built.** L0 and L2 only. L1 was dropped on purpose: Haiku 5.5 follows the
short prompt at ~1 s, and a second model in front of it added latency without
catching the misses that matter — a missed "yes" is a re-ask, not a wrong save.

Why this order: a network gate on "yes" would add 200–500 ms to the most
frequent turn *and* make invariant 1 (no save without confirmation) depend on
an external service. L1 buys tolerance for messy ASR paraphrases; L0 keeps the
invariants local.

### ASR accuracy lever

Verbatim names and emails are the main failure source. A domain `prompt` was
tried and removed: on silence the recognizer answers with the prompt itself,
translated — that is how a quiet room once became "Контактные имена в этом
демо…". Measured without it, "Джон Миллер" still transcribes correctly, so the
hint is off by default (`VOICE_STT_PROMPT`). The levers that remain are the
language hint on every request, the capture quality, and the readback: values
are never auto-corrected, and a mis-heard name is a question, not a guess.

## 6. State machine

```
IDLE → LISTENING → THINKING → EXECUTING → AWAITING_CONFIRMATION → VERIFYING → DONE
             ▲          │          │                │                 │
             └──────────┴──────────┴────────────────┴──── INTERRUPTED / FAILED
```

- `interrupt` is a flag, checked **between** queue steps (checkpoints), never
  inside a step.
- `EXECUTING` during `submit` is a critical section: interrupt is latched and
  applied after the save resolves, then reported truthfully.
- `FAILED` always carries the step name and the error.

**As built (stage C).** There is no table of states yet: one turn is
`listen (client VAD) → think (model) → execute (tools) → await confirmation
(gate) → verify`. The browser is owned by one turn at a time. The full table
waits for an interrupt/pause UI that can act on it.

**A line said while a turn runs.** The page used to hold one pending utterance
and send it after the turn; a second line overwrote the first, so everything said
during a long turn was lost except the last. Now the page sends every utterance
at once and the server keeps them: `pendingLines`, in the order heard, each
already transcribed. The visitor's row appears in the chat the moment it is
heard, not when it is finally used — the row is a record of the conversation, not
of the turn's internal order.

The queue is checked in `runTurn` and nowhere else:

- **after each batch of tool calls** — the turn stops there, with the tool
  results already in the conversation;
- **before a final answer is said** — a line that arrived while the answer was
  being written supersedes it, so the visitor is not answered over after they
  have already moved on.

Before deciding, a boundary waits for anything being recognised (`settleAudio`):
the words probably change what the next step should be, and stepping past them
means doing that step twice. The wait covers both halves — the visitor still
talking (`{type:"speaking"}` sent by the page at the moment the dots appear, and
cleared when the capture window closes) and the clip being transcribed — and is
bounded at 20 s so a monologue cannot freeze the demo. Measured with a fake
microphone talking through a turn: `step waited 6015ms for the visitor to finish`.
A clip that turns out to be nothing leaves the queue empty and the turn simply
continues.

Typing and speech are the same path: a typed line while a turn runs joins
`pendingLines` instead of being refused with "still working", and the composer
stays open during a turn. That is also how the queue is checked — `TEXT=1` drives
the gate through the composer, deterministically and without a recognizer.

The stopped turn is followed by a new one carrying that line, and the model sees
both: what it already did, and what was just said. It decides the rest from
there — new steps, an adapted plan, or an answer first. Nothing is replayed from
the start; nothing waits for a whole turn to finish.

This is the shape of a multi-step turn: the plan is not a contract, it is what
the model was doing. A step boundary is the only safe place to stop — the tool
that was running has finished, and nothing is half-done.

Measured on the queue gate (`bun run queue`, TESTING): a follow-up ("open its
record") is acted on 1.5 s after it is said, a correction ("no, contacts
instead") 2.4 s, two quick clips 2.6 s. Before this, a line waited for the whole
turn to finish — 10 s and an extra turn, and the stale answer was spoken first.

**A search that finds nothing is not a reason to wait eight seconds.** The list
filter used to be waited on by "the rows changed"; an empty result never changes
anything, so every miss paid the full timeout, and the wildcard retry paid it
twice — measured: `searchList("Irving")` on Contacts took 8.1 s, and two searches
in a row took 16 s. It now waits for the list to settle (three quiet samples,
2.5 s cap): the same searches take ~0.8 s.

**Espo's own date controls are typed, not filled.** A birthday or a date-time
control keeps its state in the widget (`autocomplete="espo-…"`), not in the
input: `fill("23.03.1985")` looks right until the field is left, and then the
widget writes its empty state back. Measured on the contact's Birthday: `fill`
left `""` every time, and the agent told the visitor three times that the app
would not take a date. Those fields are now typed key by key (`typeThroughMask`);
a field that holds the value keeps the fast `fill`. Measured after the fix:
`typeInto("f13", "23.03.1985")` → `value: "23.03.1985"`, and `readPage` reads it
back.

**A line that is not words.** A recognizer handed noise invents a sentence, and
there is no deterministic test for it: the judgment is the model's. When a
*spoken* line does not read as an instruction, the model calls `inaudible`, the
log says "heard nothing intelligible", and the answer asks for the line again
without repeating it. A line the visitor *typed* can never be inaudible — the
turn remembers how it arrived (`currentLineVia`) and the tool refuses, telling the
model to answer what was written.

**Two clips, one recognizer.** A line spoken while the previous clip was still
being transcribed used to be refused — "say it again in a moment" — so a viewer
who carried on talking lost the words, and the line never reached the turn queue
at all. Clips now wait in `audioQueue`, in the order they were spoken, and are
transcribed one after another; transcription never waits for a turn, only for the
previous clip. A transcribed line always goes to `pendingLines` and then to
`drainQueue`, which either folds it into the running turn or starts the next one
(a `turnClaim` flag closes the gap between starting a turn and `turnBusy` being
set, so two clips landing together cannot start two turns). Measured with two
clips 600 ms apart: all three lines reached the chat, no refusal, the last request
was carried out inside one turn in 2.5 s.

**A session that expires mid-visit.** The shared demo instance drops its login
now and then, and the streamed page then sits on the login form: the visitor
cannot press anything (the picture is one-way) and every navigation waits out its
timeout — measured before the fix: `readScreen` on the login page returned a
"dashboard" whose digest was "Username / Language / This demo includes…", and
`openSection` failed after exactly 20 000 ms. `ensureSession` is called before
every page-level tool call (never for `inaudible` or `lookupSection`): if
`#login-form` is attached it re-runs `ensureLoggedIn` and logs `re-login
mid-visit`. Measured: a signed-out page re-entered in ~1 s, the next navigation
then took 325 ms. When the sign-in itself fails the tool returns "the CRM signed
out and could not sign in again" and the agent says so instead of pressing
invisible buttons.

**Privacy.** With a key set, recorded audio leaves the machine for OpenRouter,
and only then. Without a key no microphone is offered at all.

## 11. What may be said, when

| Event | Spoken |
|---|---|
| tool started | ack from a template (`Opening Contacts…`) |
| tool step exceeding 1.5 s | progress line (`Still filling the form…`) |
| tool failed | step name + what was seen + screenshot is in the log |
| `submit` ok | `Saved.` — nothing more |
| `verify` ok | readback composed from `VerifyReport` |
| `verify` failed | which values the record does not show, verbatim |

Model output never becomes a success claim. If the model wants to say
"Done!", it is discarded and replaced by the composed line.

## 12. Failure → user-visible behavior

Inherited from PRODUCT.md §9, mapped to code:

| Failure | Code path |
|---|---|
| Field missing | `type` finds no such handle on the live screen → typed refusal, the model reads the page again |
| Validation error on save | `saveAnswer` reads the cells with `.has-error` → agent asks for the missing value, stays in `EXECUTING` |
| Demo reset | login probe fails → re-login, report draft loss, back to `IDLE` |
| Browser crash | `page.on("crash")` + context-close handler → `recoverBrowser`: viewers see "restarting the browser", Chromium relaunches once, the encoder tab is recreated; actions refuse until `ready`. A failed relaunch asks for a reload. Verified by killing the Chromium process: status in 2–4 s, live again in 6 s, demo ran afterwards. |
| STT empty/garbage | empty text is not published; the turn is dropped, the user repeats. No re-ask loop: the model never saw it. |
| Interrupt during save | latch, let save finish, `verify`, report actual state |

## 12b. One demo per visitor

The page is public, so a second visitor must not see, drive or break the first
one's demo. The engine is the same single-session code as before; the separation
is one process per visitor:

- **Supervisor** (`src/web/supervisor.ts`, `bun run start`) serves the page,
  routes `/ws?s=<id>` to that visitor's engine, and proxies the socket. It does
  not touch the CRM, the model or the video; it copies bytes between two
  loopback sockets.
- **Identity.** The page keeps a random id in `sessionStorage`
  (`cedric-demo-session`) and puts it on the socket. A reload keeps the tab's warm
  engine but starts a new visit: `&fresh=1` tells the engine to drop the
  conversation, the draft and the event log, reset the engine's activity clock
  and go Home. A reconnect without a page load carries no `fresh` and keeps the
  session. A `generation` counter makes any turn still running from the previous
  page refuse its tools and drop its lines, and `startSession` re-checks it after
  its own awaits, so a Start meant for the old page can neither switch the new
  one to `live` nor greet into it.
- **One viewer per engine.** A duplicated tab copies `sessionStorage`, so it can
  arrive with an id that already has a viewer. The supervisor never attaches it:
  it answers `{type:"reassign", id:<new>}` and closes with `4002`; the page stores
  the new id and connects as a new visit, while the tab that already had the demo
  notices nothing. A reload looks the same on the wire, so the supervisor gives
  the old socket 300 ms before deciding the id is taken (measured: 21 reloads in
  a row, zero reassignments). Two viewers would mean doubled speech, two chats in
  one browser and one lease shared by two pages.
- **Pool.** A visitor is placed by `pickEngine` in `pool.ts`, a pure function with
  a table test: a warm engine nobody watches (after a 5 s grace, so a reload keeps
  its engine and a closed tab frees it), else a new process while
  `children + starting < MAX_SESSIONS`, else an ended demo whose thanks card has
  been up for 30 s, else a card nobody ever started (over 60 s: its visitor has
  nothing to lose), else `{type:"busy"}`. Handing an engine over is `POST
  /__reset`: a local reset and Home in the same browser, no Chromium launch and no
  login (measured: `hello` in 33 ms against 645 ms cold). `rebind` gives the
  engine a new id, a new `bornAt`, and the reset gives it a new activity clock, so
  no timer from the previous visitor can end the new one's demo early.
- **State is read, not polled.** `child.state` is taken from the `session` line as
  it passes through the proxy, not only from the 15 s `/__health` poll: a stale
  `intro` would let the pool hand a demo someone is speaking to to the next
  visitor, and would delay "ended" reuse by a quarter of a minute.
- **Isolation is total.** Each engine has its own Chromium (persistent profile
  per port, so the login stays warm), its own conversation, gate, language,
  events, screencast and encoder tab. A crash, a leaked timer or a runaway turn
  cannot reach another demo.
- **Limits.** `MAX_SESSIONS` (default 5) bounds simultaneous engines. Beyond it
  the card says so, retries on a 10 s countdown, and a `Start` pressed while
  waiting is honoured when a slot frees. A demo with no viewer is stopped after
  `IDLE_MINUTES` (10); an ended one after two minutes even with the tab open; a
  card nobody started after 15 minutes; a tab left open with no turn for 30
  minutes. An
  engine that misses two health checks in a row is hung, not busy: `stop` frees
  its slot at once and SIGKILLs the process after its own timeouts. Stopping
  calls `POST /__end` (a local goodbye: drop the conversation and the draft) and
  then kills the process. Nothing is changed in the CRM — not on End, not on a
  recycle — because it is one shared public demo.
- **Wallet.** One unit: a turn. Recognition and synthesis inside an allowed turn
  are not counted separately — three wallets that each ended the demo in their
  own way is what the demo had before, and one of them (300 transcriptions per
  process) was inherited across visitors because the engine is recycled. Each
  engine gets the visit allowance (`VOICE_TURNS_PER_VISIT`, 120) and its own
  usage file, so ten processes cannot overwrite one ledger and one visitor
  cannot spend the day for everybody. The allowance used to be `total / MAX_SESSIONS`;
  raising the cap then halved every visit, and a zero grant was read as a full
  one because the config floor was 1 — both fixed by making the allowance a
  constant and accepting 0 as a real grant. With nothing left in the pool, Start
  goes back to the card and says the day is over, once, instead of refusing every
  line inside a demo that looks alive. The ceiling is per demo; the **ledger is
  the supervisor's**: `.data/voice-pool.json` holds what is left of the day, a
  spawn takes `min(share, left)` out of it, and stopping an engine returns
  `share − spent` (read from its own usage file), so a recycled slot is not dead
  for the rest of the day. The per-port usage file is reset at spawn, because
  the grant — not the port's history — is what that demo may spend. A demo that
  outlives its UTC day returns nothing: its grant came from a wallet that no
  longer exists. The supervisor prints both the share and what the day has left
  at boot.
- **Cost.** One Chromium per *active* demo — a visitor who never presses Start
  still gets a warm engine (the socket opens on page load) but nothing is shared.
  Measured cold start: engine ready in ~0.6 s, app shell in ~2.5 s on this
  network; a warm profile is the same order. Five engines is the memory ceiling
  the box is sized for; typical concurrency is below one.
- **What is still shared.** The CRM itself: one Espo instance, one demo account,
  so records created by one visitor appear in another's list. `End` deletes
  nothing: it wipes the visit, not the app. True data isolation would be a tenant
  per visitor and is a separate decision, not something this layer can fake.
- **Internal surface.** Each engine answers `GET /__health` (ready, session
  state, viewers) and `POST /__end` and `POST /__reset` (guarded by
  `DEMO_TOKEN`), all bound to loopback.
- **The gate.** `bun run chaos` (`scripts/session-chaos.ts`) runs the four
  handovers against a supervisor of its own on `:4181` with engines from `:4401`
  and a 3 s intro window (`DEMO_FIRST_PORT`, `INTRO_REUSE_MS`): a tab closed
  mid-turn, a recycled engine's defaults, a dropped socket, five parked cards
  with a sixth visitor, and five live demos plus a sixth that waits and starts
  itself. Each scenario gets a fresh pool and its own log.

## 13. Modules

```
src/web/            the foundation: transport, the CRM adapter, our own page
  supervisor.ts       one demo per visitor: spawns an engine per session,
                      proxies /ws, recycles idle demos, splits the wallet
  pool.ts             the pool's decisions as pure functions: who gets the next
                      visitor, when to recycle, how to split the day
  server.ts           one demo engine: HTTP + WebSocket + screencast + input
  crm/browser.ts      Chromium session, profile, login, page-level rules
  crm/snapshot.ts     the draft's fields for the confirmation gate
  screen.ts           one page as data: kind, fields (f1…), actions (a1…), rows,
                      messages — rules, not a model
  act.ts              type/click/submit by handle; re-checks the handle first,
                      reads the app's answer to a save
  verify.ts           reopen a saved record and check it shows the typed values
  suggest.ts          three next lines from the live screen, written by a small
                      model and filtered; failing is allowed
  result.ts           the shared `{ ok, value } | { ok: false, code, message }`
  site/map.ts         loads site/espocrm.json and resolves a spoken section name
  crm/navigate.ts     opens a section by its map route (in-page, no reload)
  crm/search.ts       types into the list's own text filter and reads the result
  public/index.html   our page: the card, the chat, the composer, the mic
src/core/           the agent: one turn loop, the gate, tools, prompt
  agent.ts            runTurn: model → tools → results, 20 steps then a pause
  gate.ts             draft revision + confirmation binding + duplicate consent
  limits.ts           per-minute and per-process turn budget
  lease.ts            one driver per browser, expiring after two idle minutes
  spend.ts            the persisted daily turn ceiling
  tools.ts            the tool schemas the model sees
  llm.ts              OpenRouter chat, OpenAI-compatible
  prompt.ts           the system prompt
  context.ts          map section + live page → the model's facts              (next)
src/voice/          tts.ts (in-memory cache), stt.ts; the VAD lives in the page
scripts/
  crawl.ts            builds site/espocrm.json (with cached descriptions), exits
                      non-zero on a section that will not open
  tour.ts             every section: open, read, search, create → fill → cancel
  fuzz.ts             seeded sessions of safe steps with per-turn invariants
  voice.ts            one synthesized utterance through STT, turn and TTS
  harness.ts          a viewer for the gates: own server, profile, silent mic
  flow.ts             the end-to-end drill
  snapshot.ts         the CRM adapter gate
  measure.ts          the transport measurements
  session-chaos.ts    the session gate: handovers, drops, the busy card
site/espocrm.json    the map, committed (36 KB)
tests/              gate.test.ts, agent.test.ts, limits.test.ts (synthetic, no network)
```

The split is by dependency direction, not by layer name:

- `server.ts` may import `crm/`; `crm/` never imports the server.
- `core/` imports nothing from `web/`. Tool *contracts* live there; the screen
  implementations live in `web/screen.ts`, `web/act.ts` and `web/verify.ts`.
- `public/` is what the browser receives; nothing in it knows about EspoCRM.

That is what makes the foundation stable: the agent can be built, replaced or
re-tuned inside `core/` without touching the transport or the page.

Interfaces `Stt`, `Tts`, `Llm`, `CrmAdapter` are the only seams. Swapping in a
Realtime speech-to-speech API replaces `voice/*` plus the turn routing entry
point; the state machine, confirmations and CRM adapter stay untouched.

## 14. Configuration

Every value lives in **`src/web/config.ts`**, with the numbers the measurements in
§2 led to. Env vars only override them for a one-off run — a slower link, another
CRM, a local test — and nothing else in the code reads `process.env`.

| setting | default | why that value |
|---|---|---|
| `stream.width` | 1440 | the card is ~1387 px; 1180 is upscaled and softens |
| `stream.quality` | 90 | JPEG quality of the encoder's input, never sent to a viewer |
| `stream.bitrate` | 8 Mbit/s | VP9 target; lands at 5.7–6.7 Mbit/s on the demo |
| `crm.url` | demo.us | EU demo answers ~3x faster from here |
| `crm.profile` | `.browser-profile` | keeps the demo session across restarts |
| `voice.model` | `elevenlabs/eleven-flash-v2.5` | low-latency conversational TTS, $40/1M chars |
| `voice.suggestModel` | `anthropic/claude-haiku-5.5` | writes the three next-line chips; one tiny call per turn |
| language table | 8 rows | `src/web/languages.ts`: code, label, English name, ElevenLabs voice, greeting, three openers, 15 notices |
| `voice.sttModel` | `openai/gpt-4o-mini-transcribe` | one request per utterance, ~$0.003/min |
| `voice.agentModel` | `anthropic/claude-haiku-5.5` | followed the flow at ~1 s per call; gpt-5-nano needed reasoning and misread names without it |
| `voice.turnsPerMinute` | 40 | a minute window across all viewers; loose enough for two people talking at once, tight enough to bound a loop |
| `voice.turnsPerVisit` | 120 | one visit's allowance, independent of how many demos fit at once |
| `voice.dailyTurns` | 2400 | the day's only unit; persisted in `.data/voice-pool.json`, survives restarts (~$2.4/day worst case) |
| `MAX_SESSIONS` | 10 | simultaneous demos; each is a process with a browser, and typical traffic is one or two |
| `IDLE_MINUTES` | 10 | a demo nobody watches is stopped and its browser freed |
| `allowedOrigins` | loopback | a tunnel adds its own through `ALLOWED_ORIGIN` |

Test and ops seams are listed there too, so they are discoverable:
`HEADFUL`, `BROWSER_CDP_URL`, `SKIP_LOGIN`, `OSCROLL`, `ALLOWED_ORIGIN`,
`VOICE_TTS_MODEL`, `VOICE_DAILY_CHARS`, `VOICE_STT_MODEL`,
`VOICE_SUGGEST_MODEL`,
`VOICE_STT_LANGUAGE`, `VOICE_STT_PROMPT`, `VOICE_STT_TURNS`, `VOICE_AGENT_MODEL`,
`VOICE_TURNS_PER_MINUTE`, `VOICE_DAILY_TURNS`, `VOICE_TTS`,
`VOICE_STT`.

Each turn logs the model's own `usage.cost` and what is left of the day, e.g.
`turn 7.8s llm $0.00042 left today 299`. The visitor's own words are never
logged — the card promises nothing said is stored, and under systemd the console
is a file — so the line carries the cost, the duration and what is left. The
TTS side is bounded by `voice.dailyChars`, which is written to
`.data/usage.json` and resets with the day; the STT side by `voice.sttTurns`,
per process.

The model request sets `reasoning: { effort: "minimal" }`: tool choice needs no
chain of thought. Measured on gpt-5-nano, 4.8 s and 384 reasoning tokens became
0.75 s and none. Haiku ignores the field and answers in ~1 s.

`OPENROUTER_API_KEY` is the one secret: read from the environment, never from a
file in this repo. Without it the agent is silent and the header says `agent off`.

`ALLOWED_ORIGIN` is a comma-separated addendum to the two loopback origins. The
socket is what drives a logged-in CRM, so a page from anywhere else is refused
(403) until its origin is listed.

Model ids for the agent (`STT_MODEL`, `GATE_MODEL`, `AGENT_MODEL`, `TTS_*`) still
arrive through env; they get the same treatment when `core/` lands. Secrets stay
in `.env`, which is ignored.

The public port is fixed at `4173` and belongs to the supervisor. Demo engines
bind `127.0.0.1` on a port the supervisor assigns (`4301…`), so nothing behind it
is reachable from the network; a port collision is the supervisor's problem, not
a silent second public server.

The demo takes 20–40 s to render its dashboard after login (measured on both US
and EU: ~21 s to the app shell, 30–40 s until the dashlets appear). Anything
scripted against the dashboard must wait for it, not sleep a fixed second.

### Public instance

The same build runs on a VPS so a reviewer can open it from anywhere:
`https://cedric-demo.lamari.me`. There it is two systemd units on one host:

- `cedric-demo.service` — `bun run start`, `Restart=always`, listening on
  `127.0.0.1:4173` only;
- `cloudflared-cedric-demo.service` — a dedicated tunnel whose ingress forwards
  that loopback port. Cloudflare terminates TLS, which is why the client uses
  `wss` and why the public origin is in `ALLOWED_ORIGIN`.

Nothing is exposed on a public IP: the port is loopback and the tunnel is the
only way in. Deployment as a product feature stays out of scope (PRODUCT §5);
this is a hosting choice for review, not a deliverable subsystem.

Model ids are env, not constants: the choice is expected to change after the
first latency measurement.

## 15. Deferred (decided defaults)

- No persistence: state in memory, and the event log lives in the process — it
  disappears with a restart.
- No queue persistence, no retries of a failed tool beyond one snapshot re-read.
- No multi-turn memory beyond the current draft and the last page snapshot.
- `--replay` and the screenshot log are the debugging story; no external
  observability.

## 16. Build order

Vertical slices, each ending in something observable. Steps 1–3 prove the
browser without any AI; voice comes last because it is the easiest part to fake
and the hardest to debug.

| # | Slice | Done when |
|---|---|---|
| 1 | Chromium + display layer: launch, login, screencast into a canvas, input forwarded | click and typing drive the real UI; fps and input→frame measured; scroll exact on both axes — **done** |
| 2 | `snapshot.ts`: Contacts → create form → semantic field snapshot | field names match PRODUCT §8.2, screenshot of the form — **done** (`bun run snapshot`) |
| 3 | `actions.ts` + `bun run flow`: fill, read back, save, reopen by record ref, compare | contact exists in the demo, per-field `ok` on stdout — **done** (a rejected save and a cancelled draft are covered too) |
| 4 | Server + page shell: chat transcript, composer, stream state | a typed turn appears as bubbles with its tool steps — **done** (chat shell; a chip sends its line) |
| 5 | TTS from templates + canned-phrase cache | spoken ack and readback, audible gaps measured — **done** (in-memory cache; template parsing waits for the agent loop) |
| 6 | STT + client VAD, mic button | speech lands in the chat, latency measured — **done** (`Mic` in the composer; 736–1182 ms per utterance) |
| 6b | Silero VAD in the page | claps and knocks never read as speech and never reach STT — **done** (six claps: 0 `hearing` ticks, 6 windows dropped; spoken line: 819 ms to a transcript) |
| 7 | L0 gate: confirm / cancel / single-field correction | "yes" moves state; "cancel" leaves no record — **done** (`core/gate.ts`, `tests/gate.test.ts`) |
| 8 | L1 gate: small model with `confidence`, `unclear` → re-ask | a paraphrase confirms, mumbling re-asks |
| 9 | L2 agent loop with the tools | the PRODUCT §4.3 scenario end to end, by voice — **done** (7 tools, spoken turns of 6–10 s, mostly narration) |
| 10 | Failure handling + replay: browser crash, demo reset, log replay | killing the browser gives a clear error, not a hang — **crash recovery done** (killing Chromium: status in 2 s, live again in 6 s, next demo passes); log replay still open |
| 11 | `bun run crawl` → `site/espocrm.json` | every navigation section is in the file with label, route and views; a section that fails to open fails the run — **done** (103 sections, 47 lists, 58 create forms, `crawl: PASS`) |
| 12 | Section descriptions in the map | every section has `what`; a re-crawl of unchanged screens makes 0 model calls — **done** (49 described, 0 made on the second run) |
| 13 | `navigate(section)` over the map | "go home" and "open the calendar" move the real browser; an unknown name comes back with the known ones — **done** |
| 14 | `readPage()` + map section in the prompt | "What is this page?" and "how many cases?" answer from the live page — **done** (measured: "12 cases in total", page description, 2.1–3.7 s per turn) |
| 15 | `searchList(query)` | a case that is not among the visible rows is found by its words, including a word from the middle of the name (`*word*` retry); a query with no match answers "none" — **done** |
| 16 | `click(r1)` on a row | "what's in it?" opens the record through its row handle; a changed row is refused as stale — **done** |
| 17 | `lookupSection` from the map | "what do invoices do?" and "deals" answer from the map; an unknown word is refused with the section list — **done** |
| 18 | Session: intro card, greeting, End, Start again | the first click unlocks sound and the mic; the agent speaks first; End closes and a restart begins clean — **done** |
| 19 | `bun run scenarios` gate | its own server and profile on 4174; 19 checks from SCENARIOS.md, including the hero save; exits non-zero on a failed check — **done** (PASS twice in a row, port released after) |
| 19b | `bun run tour` gate | every section: open, read, search a token that cannot exist, clear, create → fill required → cancel — **done** (49/49, PASS twice) |
| 19c | `bun run fuzz` gate | seeded sessions of safe steps with per-turn invariants (turn ended, no error row, tool row for a claimed step, read after navigation, create never saves) — **done** (seeds 4242 and 777, 61 turns) |
| 19d | `bun run voice` gate | TTS → STT → turn → spoken reply over the page's socket; PASS twice (STT 1.0–1.2 s) |
| 20 | Mic as one session state, pause and End | the mic opens on Start, survives turns, pauses on its own button, closes on End — **done** | the mic stays on between turns; End closes it and the run |

One rule that outranks the order: **the confirmation gate exists before the
first save**. Step 3 has no voice, so confirmation arrives as an explicit
argument — but no code path may save without one, not even temporarily.

`src/core/` is deliberately absent from the early steps: the queue and the
transition table are formalized when the agent loop (step 9) needs them, not
before. Until then the shape is a guess.
