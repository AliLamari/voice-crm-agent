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

The module layout and its dependency rules are in §12.The module layout and its dependency rules are in §12.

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

## 3. Event log

Every state change, tool call, tool result and utterance appends one event:

```ts
type Event =
  | { t: "state"; from: State; to: State; reason: string }
  | { t: "user"; text: string; confidence?: number }
  | { t: "agent"; text: string; kind: "ack" | "question" | "result" | "error" }
  | { t: "tool"; name: ToolName; args: unknown; ms: number }
  | { t: "toolResult"; name: ToolName; ok: boolean; result: ToolResult }
  | { t: "draft"; revision: number; fields: Partial<Contact>; change: string }
  | { t: "note"; text: string };
```

`seq` and `ts` on every event. The UI renders the log; a `--replay <file>` mode
replays a log into the same UI for debugging without a browser.

## 4. Turn routing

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

**L1 — small model gate.**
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
Tool-calling model with the six tools from PRODUCT.md §7.1, the live page
snapshot and the draft. Produces `openContactForm`, `fillContactField`, etc.
Its prose is not spoken; only its tool calls are executed.

Why this order: a network gate on "yes" would add 200–500 ms to the most
frequent turn *and* make invariant 1 (no save without confirmation) depend on
an external service. L1 buys tolerance for messy ASR paraphrases; L0 keeps the
invariants local.

### ASR accuracy lever

Verbatim names and emails are the main failure source. The STT request carries
`keyterms` / `prompt` with domain vocabulary (`EspoCRM`, field names, the
contact name already in the draft, the exact email as typed). Every readback
repeats the value, and values are never auto-corrected; a mis-heard name is a
question, not a guess.

## 5. State machine

```
IDLE → LISTENING → THINKING → EXECUTING → AWAITING_CONFIRMATION → VERIFYING → DONE
             ▲          │          │                │                 │
             └──────────┴──────────┴────────────────┴──── INTERRUPTED / FAILED
```

- `interrupt` is a flag, checked **between** queue steps (checkpoints), never
  inside a step.
- `EXECUTING` during `saveDraft` is a critical section: interrupt is latched and
  applied after the save resolves, then reported truthfully.
- `FAILED` always carries the step name, the error and a screenshot path.

## 6. Draft, revision, confirmation binding

```ts
type Draft = {
  fields: { firstName?: string; lastName?: string; email?: string; phone?: string };
  revision: number;              // increments on every accepted change
  source: Record<string, string>; // field → utterance that set it
};
type PendingConfirmation = { revision: number; snapshot: Partial<Contact>; at: number };
```

- A confirmation is bound to `pendingConfirmation.revision`. Any edit bumps the
  revision and voids the confirmation; the agent asks again.
- `saveDraft` refuses when `pendingConfirmation.revision !== draft.revision`.
- Before confirmation is spoken, `readDraft()` reads the **live DOM** and the
  draft is reconciled with it. A divergence (autocomplete, a human clicking in
  the visible window) is spoken and requires a fresh "yes".
- A correction touches one field and re-reads back only what changed plus the
  fields whose values depend on it. No second draft, no reopened form.

## 7. Tools

Each tool is a thin, validated wrapper; the model never selects a CSS selector,
never passes JS, never calls the CRM API.

```ts
type ToolResult =
  | { ok: true; state: PageSnapshot; screenshot: string; changed?: string[] }
  | { ok: false; error: ToolError; state?: PageSnapshot; screenshot: string };
```

Common envelope for every tool: argument validation (field names from a closed
enum, values length-capped), 10 s timeout, one entry in the `ActionQueue`, one
screenshot to `screenshots/<seq>-<tool>.png`, one `toolResult` event.

## 8. CRM adapter

Two layers so the EspoCRM specifics stay readable and replaceable:

- `snapshot.ts` — DOM → `PageSnapshot`: `{ url, view, fields: {name, value,
  editable}[], required: string[], validationErrors: string[], buttons: string[] }`.
  Built from `[data-name]` attributes and `data-action` values, never from
  visible labels (PRODUCT.md §7.2).
- `adapter.ts` — the flow: ensure session (login button, password pre-filled),
  navigate `#Contact`, create, fill, save, verify.

**Identity for verification.** There is no id before saving. After save the
detail view URL carries the record id (`#Contact/view/<id>`); `verifyContact`
opens that URL, compares every filled field and returns a `VerificationReport`
with per-field `{expected, actual, ok}`. If the id cannot be read, fall back to
a search by the unique prefix `Voice Test <timestamp>` and report the weaker
match as weaker.

## 9. Voice

Verified against OpenRouter docs (STT/TTS guides, fetched 2026-12-01).

| Leg | Endpoint | Notes |
|---|---|---|
| STT | `POST /api/v1/audio/transcriptions` | base64 JSON or multipart; `wav`/`webm`/`mp3`; `language: "en"`; `keyterms`/`prompt` for names. **Request/response only — no streaming.** Provider timeout 60 s per request. |
| TTS | `POST /api/v1/audio/speech` | raw byte stream; `pcm` for lowest latency, `mp3` for storage; `voice` is model-specific; `instructions` for tone where supported. |
| LLM | `POST /api/v1/chat/completions` | L1 gate model and L2 agent model, both configured by env. |

Consequences:

- **Endpointing is client-side.** The page runs VAD on the mic stream with
  `echoCancellation: true`; on end-of-speech (≈500 ms of silence) it sends the
  whole utterance. Barge-in is therefore a client VAD event, not an STT event.
- **Latency budget** (end of user speech → first agent sound):
  VAD tail 500 ms + STT 400–900 ms + L0 0 ms / L1 250–600 ms + TTS first byte
  150–400 ms. Target < 1.5 s; canned lines land under it.
- **TTS cache.** Fixed phrases ("Save?", "Opening Contacts", "Cancelled", "I
  could not find that record") are synthesised once at startup, cached as files
  in `cache/tts/` keyed by `hash(text + voice)`, and replayed locally.
- **Never mute the mic while speaking** and never trigger on your own voice:
  client VAD is gated for a short tail after speech output starts, plus browser
  echo cancellation. If the user talks over the agent, TTS stops on the VAD
  event within ~100 ms.

## 10. What may be said, when

| Event | Spoken |
|---|---|
| tool started | ack from a template (`Opening Contacts…`) |
| tool step exceeding 1.5 s | progress line (`Still filling the form…`) |
| tool failed | step name + what was seen + screenshot is in the log |
| `saveDraft` ok | `Saved.` — nothing more |
| `verifyContact` ok | field-by-field readback composed from `VerificationReport` |
| `verifyContact` failed | what actually differs, verbatim |

Model output never becomes a success claim. If the model wants to say
"Done!", it is discarded and replaced by the composed line.

## 11. Failure → user-visible behavior

Inherited from PRODUCT.md §8, mapped to code:

| Failure | Code path |
|---|---|
| Field missing | `snapshot` lacks the field → tool returns `fieldNotFound` + screenshot |
| Validation error on save | `validationErrors` from the DOM → agent asks for the missing value, stays in `EXECUTING` |
| Demo reset | login probe fails → re-login, report draft loss, back to `IDLE` |
| Browser crash | `page.on("crash")` + closed-context handler → `FAILED`, browser killed, no orphan process |
| STT empty/garbage | one re-ask, then `unclear` → ask user to repeat |
| Interrupt during save | latch, let save finish, `verifyContact`, report actual state |

## 12. Modules

```
src/web/            the foundation: transport, the CRM adapter, our own page
  server.ts           HTTP + WebSocket + screencast + input queue
  crm/browser.ts      Chromium session, profile, login, page-level rules
  crm/snapshot.ts     semantic snapshot of a page            (step 2)
  crm/actions.ts      typed actions: click, fill, scrollIntoView  (step 3)
  public/index.html   our page: canvas, later the agent rail
src/core/           everything LLM: event log, draft/revision/confirmation, tool contracts
src/voice/          stt.ts, tts.ts, vad.ts (client), cache.ts
tests/              router.test.ts, confirmation.test.ts, tools.test.ts, stateMachine.test.ts
```

The split is by dependency direction, not by layer name:

- `server.ts` may import `crm/`; `crm/` never imports the server.
- `core/` imports nothing from `web/`. Tool *contracts* live there; the EspoCRM
  implementations of those tools live in `crm/actions.ts`.
- `public/` is what the browser receives; nothing in it knows about EspoCRM.

That is what makes the foundation stable: the agent can be built, replaced or
re-tuned inside `core/` without touching the transport or the page.

Interfaces `Stt`, `Tts`, `Llm`, `CrmAdapter` are the only seams. Swapping in a
Realtime speech-to-speech API replaces `voice/*` plus the turn routing entry
point; the state machine, confirmations and CRM adapter stay untouched.

## 13. Configuration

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
| `allowedOrigins` | loopback | a tunnel adds its own through `ALLOWED_ORIGIN` |

Test and ops seams are listed there too, so they are discoverable:
`HEADFUL`, `BROWSER_CDP_URL`, `SKIP_LOGIN`, `OSCROLL`, `ALLOWED_ORIGIN`.

`ALLOWED_ORIGIN` is a comma-separated addendum to the two loopback origins. The
socket is what drives a logged-in CRM, so a page from anywhere else is refused
(403) until its origin is listed.

Model ids for the agent (`STT_MODEL`, `GATE_MODEL`, `AGENT_MODEL`, `TTS_*`) still
arrive through env; they get the same treatment when `core/` lands. Secrets stay
in `.env`, which is ignored.

The HTTP port is **not** configurable: one app, one port, `4173`. A second
instance exits with an explicit message instead of quietly taking another port —
that is how a dozen stale servers piled up during the scroll work.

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
only way in. Deployment as a product feature stays out of scope (PRODUCT §4);
this is a hosting choice for review, not a deliverable subsystem.

Model ids are env, not constants: the choice is expected to change after the
first latency measurement.

## 14. Deferred (decided defaults)

- No persistence: state in memory, event log written to `logs/<session>.jsonl`.
- No queue persistence, no retries of a failed tool beyond one snapshot re-read.
- No multi-turn memory beyond the current draft and the last page snapshot.
- `--replay` and the screenshot log are the debugging story; no external
  observability.

## 15. Build order

Vertical slices, each ending in something observable. Steps 1–3 prove the
browser without any AI; voice comes last because it is the easiest part to fake
and the hardest to debug.

| # | Slice | Done when |
|---|---|---|
| 1 | Chromium + display layer: launch, login, screencast into a canvas, input forwarded | click and typing drive the real UI; fps and input→frame measured; scroll exact on both axes — **done** |
| 2 | `snapshot.ts`: Contacts → create form → semantic field snapshot | field names match §7.2, screenshot of the form |
| 3 | `adapter.ts` + `bun run flow`: fill, read back, save, reopen by record ref, compare | contact exists in the demo, per-field `ok` on stdout |
| 4 | Server + page shell: step timeline, draft card, transcript, debug drawer | the scripted flow narrates itself live on the page |
| 5 | TTS from templates + canned-phrase cache | spoken ack and readback, audible gaps measured |
| 6 | STT + client VAD, mic button | speech lands in the transcript, latency measured |
| 7 | L0 gate: confirm / cancel / single-field correction | "yes" moves state; "cancel" leaves no record |
| 8 | L1 gate: small model with `confidence`, `unclear` → re-ask | a paraphrase confirms, mumbling re-asks |
| 9 | L2 agent loop with the six tools | the PRODUCT §3 scenario end to end, by voice |
| 10 | Failure handling + replay: browser crash, demo reset, log replay | killing the browser gives a clear error, not a hang |

One rule that outranks the order: **the confirmation gate exists before the
first save**. Step 3 has no voice, so confirmation arrives as an explicit
argument — but no code path may save without one, not even temporarily.

`src/core/` is deliberately absent from the early steps: the queue and the
transition table are formalized when the agent loop (step 9) needs them, not
before. Until then the shape is a guess.
