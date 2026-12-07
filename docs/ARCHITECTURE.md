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

The queue is drained at two places in `runTurn`, and nowhere else:

- **after each batch of tool calls** — the line goes into the conversation as the
  visitor's speech, and the model decides on its next call whether to fold it
  into what is left or finish the current step first;
- **before a final answer is said** — a line that arrived while the answer was
  being written supersedes it, so the visitor is not answered over after they
  have already moved on. This one matters: without it the answer to a stale
  question is spoken and the correction waits for a whole turn.

Anything the turn never reached at a boundary is shifted off the queue after the
turn and becomes the next turn, so no line is dropped.

The injected line is a `user` message that says who said it and when: "said while
you were working… takes precedence… never redo a finished step". The prompt rule
says the same thing, because a message is not a contract.

Measured on the queue gate (`bun run queue`): a follow-up ("open its record") is
acted on in ~1.4 s inside the running turn, with one answer; before this it took
~10 s and an extra turn. A correction ("no, contacts instead") takes 3.5–13 s:
sometimes it folds at the next boundary, sometimes the model has already begun to
answer and it becomes the next turn. The end state is right in every run; the
variance is the model's, not the queue's. The third candidate — a new line
cancelling the rest of the turn — was not built: it throws away work, and on a
demo where half a form is made of it, the visitor would see it all dropped.

**Speech, not volume.** The browser runs Silero VAD v6 (`@ricky0123/vad-web` over
`onnxruntime-web`, both served from `node_modules` at `/vendor/vad/`) inside an
audio worklet: 32 ms frames, Silero's own "lazy 0.5" (0.5 to start, 0.35 to
hold), 700 ms of silence to end a sentence and 250 ms of speech to count one.
The library's defaults (0.3/0.25, 1400 ms, 400 ms) are tuned for chopping long
recordings: 1400 delayed every line by over a second, and 400 threw away "да".
The capture opens on the first speech frame rather than when the model has
confirmed 250 ms — waiting left a short word as 130 ms of tail, which
transcribes to nothing. The **recorder itself runs for the whole visit**, cutting
a chunk every 250 ms, so opening a window never pays the recorder's start-up: the
window keeps ~800 ms of pre-roll from the ring (chunks older than the window are
dropped, all of it is kept while a sentence runs) and the session's first chunk
carries the WebM header, which is put back in front of every blob — a stream cut
after the header is one no decoder opens. Measured on a fake microphone: a
sentence with 1.5 s of silence before it arrives as 23 kB, 3.3 s, ~1 s of it from
before the detector fired, and transcribes complete. It drives the `hearing you…` line, the barge-in
that cuts the agent off — with a higher bar than the capture: 300 ms above
`max(0.03, 4 × the noise floor)`, because at the capture floor (0.008) the
agent's own speaker leak cut it off mid-sentence after 150 ms (measured as a
complaint, fixed by the bar; the event is logged with both numbers) — and one
decision energy cannot make — the capture window
is dropped instead of transcribed when the model heard no speech in it. An energy
threshold stays underneath for the first second, for barge-in, and forever if the
model cannot load; a capture is capped at 15 s so a loud room cannot hold the
recorder open, and four speechless windows in a row stop the drop gate (a deaf
demo is worse than a noisy one) until speech is heard again. With the model
loaded, the capture window itself follows it — start on real speech, end on its
redemption — so a quiet voice the energy threshold never reached is still
recorded; that mismatch (the note said "hearing you" while the recorder never
opened) is exactly why a visitor could speak and see nothing happen. The note
then goes `hearing you… → transcribing… → working on it…`, so the second between
the sentence and the answer never reads as "it did not hear me". Every path that
drops an utterance answers the viewer — speech off, budget gone, another line
being transcribed, nothing heard — and the page clears the status on any of them
or after twelve seconds, because a status with no answer behind it reads as a
frozen demo. Measured with a synthetic microphone: a room with six claps gives
zero `hearing you…` ticks and six dropped windows; spoken Russian gives 39 ticks,
one STT request at 819 ms and the right turn. The limit is honest: any VAD
distinguishes speech from noise, not the visitor's voice from another person
talking in the room — that would need a wake phrase or push-to-talk.

## 7. Draft, revision, confirmation binding

```ts
type GateState = {
  open: boolean;
  revision: number;               // bumps on every accepted change
  confirmedRevision: number | null;
  duplicatePrompt: boolean;       // the CRM asked "similar contact exists"
  duplicateOk: boolean;           // and the user answered that question
  // Deletion consent is bound to a record id and expires: the user said yes
  // while that record was open, and nothing else can use that yes.
  deleteTarget: { id: string; at: number } | null;
  fields: Record<string, string>;
  savedId: string | null;
  savedUrl: string | null;        // where the CRM opened the saved record
};
```

- `isYes` / `isNo` are deterministic and table-driven (`tests/gate.test.ts`):
  "yes", "okay", "save it" approve; "yes, but change the email", "no", "wait"
  do not. The model never decides whether a yes counts.
- A confirmation is bound to the revision it was given for. Any edit bumps the
  revision and voids the confirmation; the agent asks again.
- `submit` is refused by the server unless
  `confirmedRevision === revision`.
- A duplicate prompt is a second question: `markDuplicate()` voids the save
  confirmation, and `confirmDuplicate` stays refused until a new yes
  (`canConfirmDuplicate`). Editing a field voids that consent too.
- After saving, the values stay in the gate so `verify` can compare them
  against the record the CRM shows.
- A yes while a record is open also arms deleting that record for two minutes;
  opening another record, navigating, or saving clears it. `remove` is refused
  until that arm exists, and after the click it proves the record is gone by
  searching the list for its label — the record's old URL still renders a stale
  view, so the URL proves nothing.
- The gate binds consent for the *agent*. `End` is the visitor's own click, and
  it is deliberately local: the chat is wiped, the conversation and draft are
  dropped, and the CRM is left exactly as the visitor left it. No delete, no
  navigation, no cleanup. The CRM is one shared public demo whose data every
  visitor sees and whose host resets it on its own schedule; undoing a visitor's
  work at End would also undo somebody else's, and a demo that quietly deletes
  records is worse than one that leaves them.

## 8. Tools

Each tool is a thin, validated wrapper; the model never selects a CSS selector,
never passes JS and never calls the CRM API. The schemas are in
`src/core/tools.ts`.

An **edit** form keeps the record's `/view/` route, so the route alone cannot
tell it from a read-only view: a record whose own cells have editable controls is
a `form`. Without that, typing on an edit screen was not a draft and the gate
could never confirm the save. A view still has the Stream comment box (an
editable textarea with no cell), which is why only cell fields count.

A list is read as it is loaded: the CRM shows its first page (eight rows in the
demo), `total` carries the real count, and the foot's `Show more` is exposed as
a `list` action, so the model can click it and read again instead of declaring
the rest invisible. The snapshot holds up to 60 rows (~2–2.5k tokens).

What is read follows the role of the region, not the size of the page.
Structure first: fields, rows, actions and the app's messages. Text is added
only where structure says nothing — a dashboard, a calendar, a stream, a board —
as `digest`: up to 60 lines / 3 000 characters of the visible content, with the menu, the
footer, controls, hidden tabs, column headers and anything already reported as a
row or a field removed, and a closing `…` when the cap cut the rest. The cap is
the list's: a month of events is ~1k characters, and the old 600/8 read eight
events out of nine and left the rest behind `…`. Measured now: Calendar 19 lines
(771 B), Stream 22 (1.4 kB), Home 56 (2.3 kB) — all complete, no marker. Before
the cap, Home went from 183 characters of nothing to 433 of real stream entries,
while Contacts stayed at 4.2k of structured data with no digest at all. A board has no
pagination, so its own `.total-count` is the total — without it the model counted
the eight cards on screen and answered "eight" for forty-two.

The screen tools are generic: `readPage` returns the `screen.ts` model with
handles, `type`/`click`/`submit` act by handle and re-check it first, and
`submit` is the only way to save — `click` refuses submit and destructive
buttons, and the gate still decides whether this draft may be saved or this
record removed. A form that is not a record — no `/create` or `/view/` route and
no open dialog — is the one exception: its Save applies the change the visitor
asked for, so `submit` does not wait for a second yes there; the tool reports
"applied the change" and the agent reads the page back. `confirmDuplicate` answers the app's duplicate prompt after a
separate yes; `verify` reopens the saved record.
Every tool call is logged to the console with its arguments, outcome and
duration (`tool type fieldId=f3 value=Held ok 480ms "status = Held"`): the chat
shows what happened, the log says why a turn spent seconds on one screen.

`searchList` sends the visitor's word to the app's filter and, when the app finds
nothing, retries once as `*word*` — Espo matches from the start of the value, so
"boss" misses "Meeting with Boss" while "*boss*" finds it. The engine means the
substring a person means.

The map and list tools (`navigate`, `lookupSection`, `searchList`) sit alongside
them; a row is opened by `click(r1)`, so there is no separate record tool.

```ts
type ToolOutcome = { ok: boolean; content: string; log?: string };
```

`content` is the JSON the model reads; `log` is the one line the chat shows
("lastName = Müller", "saved Anna Weber"). Refusals are *content*, not crashes: a
save without confirmation returns "refused: the user has not confirmed this
exact draft", and the model asks. Argument validation happens in the adapter
(closed field enum, empty values rejected).

## 9. Reading and acting

Three layers, so the EspoCRM specifics stay readable and the engine stays general:

- `screen.ts` — one page as data: kind, fields with handles, actions with
  handles and roles, visible rows, and the app's own messages. Rules decide the
  structure: `.record` with `.field` is a record form, `.list th` is a list, an
  open `.modal` is a dialog whose buttons are actions. Each handle is written
  onto its element as `data-agent-handle`, so an action finds it again without a
  selector. EspoCRM enums are a hidden `<select>` plus a selectize widget; the
  visible wrapper carries the handle, the chosen items are the value, and the
  **choices come from `select.selectize.options`** — the mirrored `<select>`
  holds only the current one, which is why "Theme = Dark" looked impossible for
  a while. A cell on an inactive tab is not on the screen and is skipped, not
  reported as read-only. A tab strip (`button[data-tab]`) and an administration
  hub's links (`.admin-content-section a[href^="#"]`) are actions like any other,
  with `role: "tab"` for the former; without them Preferences and Administration
  were pages the agent could see but not enter. The site hints — `data-name`,
  `.field`, `data-action`, selectize — live in that one `evaluate`. A screen with
  no list (a calendar, Home, a stream) hands its own words as `digest`, labelled
  `digestFrom` ("the page's own words (Calendar)"): unlabelled, the model read its
  own page as metadata, answered "this page has no list" and went looking for
  what it already had. Up to 60 rows are read at once (~2–2.5k tokens); "Show
  more" remains for the rest, and a page that is nothing but controls (the
  Administration hub, 69 links) still hands over no text. The mailbox
  sidebar (`.folders-container a[data-action="selectFolder"]`) is actions with
  `role: "folder"`, because an Emails section without its folders reads as an
  empty page: the section opens with "No Data" until a folder is chosen. A
  read-only value is read with its buttons and closed dropdowns filtered out, so
  an email's "To" is the address, not "Create ContactCreate Lead…". A row is
  only a row when it carries a visible link to a record: the job queue and the
  extensions list have none (their only `/view/` anchor is the zero-size "View"
  entry in the row's dropdown), and in a kanban board the card's dropdown link
  comes first in the DOM, so the name field's anchor is taken instead.
- `act.ts` — `type`, `click`, `submit`: re-read the page, prove the handle still
  names the same labelled thing, then act. A select is opened, filtered and an
  option taken; a lookup opens the app's own picker, searches it and takes a row,
  then proves the hidden id was set — a typed name alone is not a link. A select
  choice rebuilds the control and drops its handle, so the proof is read from
  the field's cell by name; reading it from the marked element waited out a
  locator timeout on every change (measured 33 s per select, now ~0.1 s). `click`
  refuses submit buttons; `submit` takes `{ confirmed: true }` and reads the
  app's answer: a record, the cells it rejected, a duplicate prompt, or — on a
  settings page, which saves in place — the Save button going and the CRM's own
  "You have not modified the record" for a no-op. `saveResult` reports a
  in-place save as "applied the change" and a no-op as "unchanged", because a
  save that worked must never be described as a failed record save. A click that
  can repaint a list waits for the list, not for the click: Espo paints the new
  view before its data lands (opening the Drafts folder shows "No Data" for a
  moment), and a read in that window said "the folder is empty" while two drafts
  were on their way. When the hash changed, the app's fetch is allowed to land
  (`networkidle`, 3 s cap) and then the list must stand still — rows up, or its
  own "nothing here" — before the next read. Measured: a folder click returns in
  ~370 ms with the rows already in the DOM; before, the read 4 ms later saw an
  empty list. A date-time
  cell is two controls with one value: `type` splits "08.12.2026 12:00" in
  `datetime.ts` (pure, table-tested), commits the date through the widget
  (`change` + `update` + `hide` — hiding without the commit writes the old date
  back, measured), and dismisses the calendar, which otherwise sits over the next
  control and makes its clicks time out. The second half is read again after the
  first: Espo re-renders it, so a handle from before the swap waits out the whole
  timeout.
- `verify.ts` — reopens the saved URL, reloads so the values come from the CRM,
  and checks that every typed value is shown. Comparison is by value, not by
  field name, because a detail view may merge two fields into one cell.

`crm/snapshot.ts` still reads the draft's fields for the confirmation gate, and
`scripts/snapshot.ts` remains its own adapter gate.

**Duplicate prompt.** EspoCRM answers Save with a modal when a contact with the
same name may already exist (the check is on the name, not the email), so
nothing is created until that prompt is answered. `submit` reports the duplicate,
the gate asks the user a second question, and `confirmDuplicate` clicks the
prompt's Create. While that prompt is open, a plain `click` cannot press Create.

**Identity for verification.** There is no id before saving. After save the
detail view URL carries the record id (`#<Scope>/view/<id>`); the gate stores
that URL and `verify` reloads it. A value that is not shown is reported as
missing, never assumed.

### Leaving a form

A hash-router moves the URL before the view: leaving a form with unsaved edits
sets `location.hash` to the new route *and* raises `.modal.dialog-confirm`
("Are you sure you want to leave the form?"), with the form still on screen
behind it. `crm/navigate.ts` therefore waits for the view, not for the URL:
`settle()` polls the page, and when the prompt it raised belongs to a form we
were leaving (`fromForm`, from the URL at the start) it clicks the prompt's own
`button[data-name="confirm"]` — the visitor's request to go somewhere is the
answer — then waits for the prompt to go and the route to match. Anything else
staying up is reported as `page-error` with the dialog's own words, so the model
asks instead of claiming it opened a page. The result carries `droppedDraft`, and
the tool says "left the unsaved form". `goHome()` no longer trusts the hash
alone: Home means empty hash **and** no prompt **and** no `.record` — the hash
was already empty while the previous page was still on screen, which is how a
Start after a reload kept the old form.

The reader gives the prompt's answers their own roles from `data-name`
(`confirm`/`cancel`), because the labels belong to the app's language: "Yes"
used to arrive as role `other`.

## 9b. The pointer layer

`crm/pointer.ts` draws the agent's hand and the visitor's hover frame **inside
the CRM page**, not on our canvas. The screencast streams whatever the page
shows, so one DOM element is all it takes: no pixel work, no second coordinate
system to keep in sync, and the same pixels at every canvas size.

- **The arrow.** `installLayer` appends one fixed `#agent-pointer` host
  (`pointer-events: none`, `z-index: 2147483647`) with an SVG arrow (the demo's
  green on a white outline — a black arrow is indistinguishable from the
  visitor's own cursor), a ring and a ripple. It is installed lazily before each action, so a Backbone repaint or a
  full reload cannot leave the page without it. `pointAt` scrolls the target into
  view, reads its box, and animates the arrow there in ~300 ms
  (`requestAnimationFrame` with an ease-out and a timer floor for a parked page).
  `clickWithPointer` points, fires the ripple, then lets Playwright click.
- **The hover frame.** `installHover` adds the same script through
  `context.addInitScript`, so every document the CRM loads has it. A capture-phase
  `pointermove` finds the nearest pressable ancestor (`a[href]`, `button`,
  `[role=button]`, `[data-action]`, form controls), paints one fixed frame around
  it and nothing else. Scrolling and resizing redraw the frame while it is up.
- **The hand cursor.** The page cannot reach our socket, so the flip is a CDP
  binding: `context.exposeBinding("__agentHover", …)` is called only when the
  state changes, and the server broadcasts `{ type: "cursor", shape }`; the panel
  sets `canvas.style.cursor`. Movement costs nothing.
- **`highlight(target)`** rings a handle, an area or a menu item for ~5–6 s with
  the same frame. Areas are a small table of words to selectors (`act.ts`
  `regionSelector`: list, form/record, toolbar, menu, search, folders,
  dashboard), table-tested, so "this list" can be shown without the model
  inventing a selector. A handle is still resolved through the same check as
  every action, and a target that is not on screen is refused.
- **When the target goes, the arrow goes.** After a move the arrow remembers the
  element under its tip; if that element is detached or has no box, the arrow
  fades out (180 ms) until the next move. The hover frame does the same, checked
  every 250 ms.
- **Off by default.** `CRM_POINTER=1` is set by the demo supervisor only. Gates
  (`tour`, `flow`, `chaos`, `scenarios`) run without it. Measured cost with it on:
  a board-row click 439 ms versus 109 ms without (one 300 ms glide), a section
  change +293 ms.

## 10. Voice

Verified against OpenRouter docs (STT/TTS guides, fetched 2026-12-03).

| Leg | Endpoint | Notes |
|---|---|---|
| STT | `POST /api/v1/audio/transcriptions` | base64 JSON; `webm`/`wav`/`mp3`; `language` = the session's code; `prompt`/`keyterms` for names. **Request/response only — no streaming.** |
| TTS | `POST /api/v1/audio/speech` | raw bytes; we ask for `mp3` (128 kbit/s ≈ 16 KB/s, ~36 KB per line). `voice` is model-specific. |
| LLM | `POST /api/v1/chat/completions` | one OpenRouter key covers all three legs. |

**TTS as built.** `voice/tts.ts` calls `/audio/speech` with
`elevenlabs/eleven-flash-v2.5` ($40 per 1M characters, ~250 ms per line), the
session's voice and an explicit `provider.options.elevenlabs.language_code`, so a
German line is not read with English phonetics. Results are cached in memory by
`model|voice|language|text` (20 MB / 500 entries), so a repeated demo line costs
nothing and starts instantly, and the same words in another language are a
different recording. The
character budget (`voice.dailyChars`, 60k ≈ $2.4 a day) counts only cache
misses, is written to `.data/usage.json`, and turns the voice off with one
honest line in the chat when the day's budget is gone — a long-lived server
recovers at midnight instead of staying silent. No key means no voice and the
header says `agent off`.

**The language is chosen, not guessed.** `web/languages.ts` holds one row per
offered language — English, German, French, Spanish, Italian, Dutch, Polish,
Russian — with the greeting and three opener chips written in it, the voice the
TTS uses, the English name the prompt asks for, and the code the recognizer
takes. The session starts in `VOICE_STT_LANGUAGE` and changes only when a page
sends `{type:"language", code}`; the same message rewrites the one language line
of the system prompt, and the broadcast carries the new openers, so the reply,
the chips and the strip follow. The picker sits on the intro card and in the
header; a page adopts its browser's language only while the demo has not
started, and a manual choice is kept in `localStorage` so a reload does not undo
it. No detector runs on the audio: a phrase like "open cases" cannot be told
from Dutch or German, and a wrong guess is worse than a chosen default.

The same row carries `notice`: the fifteen sentences the server says on its own,
without the model — the turn budget, another visitor driving the browser, a mic
that is off, a recording that is too long, a failed turn. They are read through
`notice(key)` at the moment they are said, so a refusal follows the picker; the
technical reason (`OPENROUTER_API_KEY is not set`, an exception) goes to the
console in English. A table test checks every row against the English key set and
rejects a row copied from English. Measured on a single engine with the daily cap
spent: a Russian chat got "дневной лимит демо исчерпан — спасибо, что
попробовали", an English one "the demo's budget for today is used up — thanks
for trying it".

**When the guess is still wrong.** Measured: `gpt-4o-mini-transcribe` transcribes
the spoken language even when a wrong `language` hint is forced (Russian audio
with `language: "en"` came back as `"Открой контакты."`), so the recognizer is not
the fragile part — dropping non-Latin text was. Two guards remain. A transcript
that is empty or an echo of the prompt is retried once without a language hint;
if that fails too, no turn is made. Nothing switches the session language after
that: early versions moved to Russian on any Cyrillic transcript, and one Russian
line then turned every later English answer Russian. The picker is the only
thing that changes the language, so a visitor always gets what they chose — the
recognizer copes with the wrong hint by itself (measured above). The choice is
also repeated next to every user line, because the model otherwise mirrors the
line it is answering: measured, Russian input in an English session came back
Russian until the reminder was added, and English in a Russian session did the
same.

**The first paint is finished, not patched.** The language table (labels and
every UI string) is inlined into the page by `page.ts` at serve time, so a fresh
tab paints a filled language picker in the visitor's own language before any
socket exists. Serving the raw HTML left an empty picker in English for the
~0.6 s an engine takes to spawn, then the card redrew itself in another language;
`hello` still carries the same list, and the inline copy is only for that first
paint.

**Voice off is the visitor's switch.** The avatar in the chat head sends
`{ type: "mute" }`; the server drops the line before synthesis, so a muted demo
costs no TTS and runs faster, while the words still land in the chat. The state
lives on the server and rides in `hello`, so a reconnect keeps it; a reload
resets the local session and `Start` turns the voice back on, because a muted
greeting reads as a broken demo.

**Suggestions after a turn.** `suggest.ts` makes one small `response_format:
json_object` call with a brief of the screen as it is now (section, kind,
columns, first rows, field labels, buttons) plus the last exchange, and keeps at
most three lines that are short, unique and non-destructive (`cleanChips`). It
starts the moment the answer line is written — the screen is already final — so
the lines are written while the answer is still being spoken, not after it. Only
an answer to a turn triggers it: the opening greeting leaves the fixed openers
alone. The call runs with reasoning off: three short lines needed none, and the
same prompt took 2.4 s with it on against 0.7 s with it off. It never blocks the
turn, and a newer turn or `End` bumps a serial so a late answer is dropped. No
call, a slow call or an unusable answer leaves the previous chips in place — the
demo never waits on them.

**The waves are the real voice.** The page attaches an `AnalyserNode` to each
speech element and reads its RMS every frame, smoothing up fast and down slowly.
The rings are driven by **onsets in the voice**, not by a timer: each frame takes
the 256-bin spectrum, sums the positive frame-to-frame changes (spectral flux),
and fires when that crosses 1.5 × its own slow average — the crossing, not every
frame above it. 150 ms is the floor between rings, and a held vowel (no onsets)
gets a heartbeat at 950 ms. Each ring scales from 0.98 to 1.42 (34 → 48 px) and
fades over 1.2 s; its peak opacity follows the level (0.5–0.85), and every other
ring is blurred by 0.7 px at 45% of that. A 16%-opacity ring stays around the
mark at rest. The size is capped by the card's corner: past ~50 px the top-left
arc would be clipped. Without an analyser the page falls back to a synthetic
level and the heartbeat alone drives the rings.
`prefers-reduced-motion` skips the loop and the rings entirely.

**Narration stays in step.** The server sends a line, then waits for the viewer's
`spoken` ack (20 s cap) before the script continues. That is why a demo takes
~20 s with sound instead of ~8 s. If no viewer is connected the line is not
synthesised at all — paying for audio nobody hears is waste.

**STT as built.** `voice/stt.ts` posts one base64 `webm` utterance to
`/audio/transcriptions` with `openai/gpt-4o-mini-transcribe`, `language: "en"`
and a prompt that names the demo's people. Measured 736–1182 ms for 1.6–8 s of
speech; add the page's 700 ms VAD tail and upload. The page records while the
agent speaks too, only to hear the barge-in; a captured line is not uploaded
while a turn runs, it waits for the turn to end. `voice.sttTurns` (300) caps
requests per process. The composer posts the same `text` message, so there is
one entry point for words.

**Silence is not speech, twice over.** Two gates keep a quiet room out of the
conversation: the page uploads only after 200 ms of voice above its own noise
floor (four VAD ticks), and the server drops a transcript that is mostly the
STT prompt (models answer silence by repeating their prompt — observed four
times out of seven utterances on the live demo). Measured with a synthetic
silent microphone: 4 s of silence sends 0 utterances, a 900 ms tone sends 1, and
the resulting prompt echo is logged as `stt … ignored`, with no turn and no
spoken reply.

**A line that is not words is marked, not acted on.** A recognizer handed noise
invents a sentence — Chinese for a door, Turkish for a chair — and there is no
deterministic test for "this is not speech": a script check only sees alphabets
(a Turkish hallucination is Latin, like English), and a language detector costs a
call and still fails on a two-word command. The judgment therefore stays with the
model, and the screen is kept honest a different way: when the line does not read
as an instruction or a question about this CRM, the model calls `inaudible`: the
log says "heard nothing intelligible" and the answer is one short sentence asking
them to say it again, never a repeat of the invented words. The visitor's row
stays as it was heard — it is their speech, and hiding it made the chat lie in
the other direction (a line that was said appeared never to have been said). The
transcript text is never logged. The judgment is the model's, but the *remark* is
deterministic: prose is never parsed to guess whether an answer meant "I did not
catch that". Measured with speech synthesized by our own TTS and played into a
fake microphone: Chinese speech → the log said "heard nothing intelligible", the
answer asked to repeat in Russian, and the CRM was not touched (see TESTING, "A
line that is not words").

The echo gate above stays deterministic on purpose: it is not a judgment about
meaning, it is the model quoting its own prompt back. A rejected clip keeps the
length rule — under 700 ms of voiced sound it is dropped in silence with a
`{type:"unheard"}` that only closes the "transcribing…" state, longer gets the
localized "did not catch that".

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
- **Wallet.** Each engine gets `max(1, floor(total / MAX_SESSIONS))` of the daily
  turns and characters (`VOICE_DAILY_*` passed by the supervisor) and its own
  usage file, so five processes cannot overwrite one ledger and one visitor
  cannot spend the day for everybody. The ceiling is per demo; the **ledger is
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
| `voice.dailyChars` | 60 000 | paid characters per day (≈$2.4), cache misses only, persisted |
| `voice.sttModel` | `openai/gpt-4o-mini-transcribe` | one request per utterance, ~$0.003/min |
| `voice.sttTurns` | 300 | hard cap on transcribed utterances per process |
| `voice.agentModel` | `anthropic/claude-haiku-5.5` | followed the flow at ~1 s per call; gpt-5-nano needed reasoning and misread names without it |
| `voice.turnsPerMinute` | 40 | a minute window across all viewers; loose enough for two people talking at once, tight enough to bound a loop |
| `voice.dailyTurns` | 600 | persisted in `.data/usage.json`, survives restarts (~$1.4/day worst case) |
| `MAX_SESSIONS` | 5 | simultaneous demos; each is a process with a browser |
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
