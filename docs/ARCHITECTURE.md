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

One Bun process. One Playwright Chromium (headful, bundled, one tab). One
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
src/core/     events.ts, session.ts, stateMachine.ts, queue.ts, confirmation.ts
src/agent/    router.ts (L0), gate.ts (L1), llm.ts (L2), tools.ts, speech.ts
src/crm/      selectors.ts, snapshot.ts, adapter.ts
src/voice/    stt.ts, tts.ts, vad.ts (client), cache.ts
src/server/   index.ts, ws.ts, config.ts, log.ts
src/web/      index.html, app.js, mic.js
tests/        router.test.ts, confirmation.test.ts, tools.test.ts, stateMachine.test.ts
```

Interfaces `Stt`, `Tts`, `Llm`, `CrmAdapter` are the only seams. Swapping in a
Realtime speech-to-speech API replaces `voice/*` plus the turn routing entry
point; the state machine, confirmations and CRM adapter stay untouched.

## 13. Configuration

Env only, no secrets in the repo (`OPENROUTER_API_KEY` in `.env`, ignored):

```
STT_MODEL, STT_LANGUAGE=en
GATE_MODEL          # L1 small model
AGENT_MODEL         # L2 tool-calling model
TTS_MODEL, TTS_VOICE
CRM_BASE_URL=https://demo.us.espocrm.com/
```

Model ids are env, not constants: the choice is expected to change after the
first latency measurement.

## 14. Deferred (decided defaults)

- No persistence: state in memory, event log written to `logs/<session>.jsonl`.
- No queue persistence, no retries of a failed tool beyond one snapshot re-read.
- No multi-turn memory beyond the current draft and the last page snapshot.
- `--replay` and the screenshot log are the debugging story; no external
  observability.
