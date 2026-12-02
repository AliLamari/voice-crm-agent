# PRODUCT.md — Voice Agent for EspoCRM

## 1. What this is

A small prototype of a voice-driven agent that performs real work in a web app
through the browser. The user speaks; the agent navigates the app, fills the
form, asks for confirmation, saves, and verifies the result — out loud.

Target app: EspoCRM public demo, `https://demo.us.espocrm.com/` (English UI,
one click on "Login"; password is pre-filled). Verified against EspoCRM 10.1.5.

This is a take-home prototype, not a product. One workflow, done end to end,
with the failure modes handled honestly.

## 2. Who it is for

- A reviewer who opens the app, speaks one sentence, and watches a real contact
  appear in a real CRM.
- A developer who reads this file and can run, test, and extend it.

## 3. The one workflow

Create a contact, correct it mid-flight, confirm, save, verify.

User:    Create a contact for John Miller, john@example.com
Agent:   Opening Contacts. I have John Miller, john@example.com. Save?
User:    Wait — last name is Müller, not Miller.
Agent:   Corrected the last name to Müller. Save now?
User:    Yes.
Agent:   Saved. I can see the contact, John Müller, john@example.com.

Why this workflow: it exercises navigation, form filling, missing-data
questions, interruption, confirmation, and result verification. Stage changes
are easier but demonstrate less.

## 4. Non-goals

Explicitly out of scope. Do not build these:

- Docker, Xvfb, noVNC, remote browser streaming, browser-as-a-service.
- Deployment as a feature: CI, images, infrastructure as code. One throwaway
  host may serve the public instance for review (ARCHITECTURE §13), but nothing
  in the code exists to deploy itself.
- A universal crawler or support for other sites.
- Arbitrary JavaScript execution by the model.
- Deleting or editing records created by other people.
- Realtime speech-to-speech as a requirement.

The prototype runs locally: one server, one Chromium (headless by default, `HEADFUL=1` to watch it), one browser tab.

## 5. User-visible behavior

### 5.1 Layout

Single page, dark shell, two regions:

- **The CRM itself**, streaming live into a rounded card that fills the left
  side. It is the real browser at real speed — every click and keystroke goes
  to the real app, nothing is a recording or an animation. The visible Chromium
  window is this page, not a second window.
- **The agent rail** on the right: state with elapsed time (`Listening 0:19`),
  the running transcript, contextual chips for what the agent can do next
  ("You opened Contacts"), a text field as an alternative to speech, and the
  pause / microphone / end controls.

Also on the page:

- Current step: `Looking at the page`, `Opening the form`, `Filling contact`,
  `Waiting for confirmation`, `Saving`, `Verifying`.

Visual reference: `https://supercedric.com/d/acme-2` — the layout, spacing and
tone, not the branding.

### 5.2 Conversation rules

- The agent asks only for data it cannot infer (at minimum: last name).
- Before saving it reads back every field it filled and waits for an explicit
  "yes". "Okay", "sure", "go ahead" count; silence does not.
- "Wait", "stop", "cancel" aborts at the next checkpoint. A save already in
  flight is allowed to finish, then reported truthfully.
- A correction applies only to the named field. It must not restart the whole
  flow or create a second draft.
- An unrelated question ("what is a Contact?") is answered from the current
  page context without losing the draft.
- The agent never claims success it has not verified. If verification fails, it
  says what it sees.

### 5.3 States

`IDLE → LISTENING → THINKING → EXECUTING → AWAITING_CONFIRMATION → VERIFYING → DONE`
plus `INTERRUPTED` and `FAILED`. Every transition is logged with a timestamp.

## 6. Invariants

1. No save without an explicit confirmation in the current turn.
2. One browser session per app session; one action at a time (serialized queue).
3. Known operations use prepared knowledge; every step re-reads the live page
   before acting. No blind clicking.
4. Success means the saved record was re-opened and its fields compared. A
   successful click is not success.
5. The model chooses among a fixed tool set. No `eval`, no arbitrary selectors
   from the model, no direct API calls to bypass the UI.
6. Test records use a unique prefix (`Voice Test <timestamp>`) and are never
   deleted by the agent.

## 7. Technical shape

- Runtime: Bun (or Node) + TypeScript.
- Browser: Playwright, one bundled Chromium (headless by default), one tab.
- Display: CDP `Page.startScreencast` feeds frames to a helper tab in the same
  Chromium, which encodes them as VP9 (60 fps, ~6 Mbit/s); the page decodes with
  WebCodecs and paints a canvas. Pointer and keyboard events go back through
  Playwright, so the streamed card is genuinely interactive. No second window
  for the reviewer to chase.
- UI: one static page + WebSocket; no framework required.
- Voice: STT → LLM tool calling → TTS. Realtime API is a swap-in later.
- Session state: in memory.

### 7.1 Tools exposed to the model

| Tool | Purpose |
|---|---|
| `openContactForm()` | Navigate to Contacts and open create form |
| `fillContactField(field, value)` | Fill one field, reject unknown fields |
| `readDraft()` | Return current form values and missing required fields |
| `saveDraft()` | Click Save; only allowed after confirmation |
| `verifyContact(name)` | Re-open the record and compare fields |
| `cancelDraft()` | Abandon the form without saving |

Each tool validates arguments, has a timeout, and returns structured state plus
a screenshot path for the log.

### 7.2 Verified selectors (EspoCRM 10.1.5)

- Login: button `Login` (password pre-filled).
- Contacts: `#Contact`, create button `[data-action="create"]`.
- Fields: `[data-name="firstName"]`, `[data-name="lastName"]`,
  `[data-name="emailAddress"]`, `[data-name="phoneNumber"]`.
- Save: `[data-action="save"]`.
- Do not match on visible labels: the same instance serves German and English.

## 8. Failure handling

| Failure | Behavior |
|---|---|
| STT misheard a name or email | Read back the value; never save on a guess |
| Field not found / UI changed | Screenshot, stop, report the step that failed |
| Validation error on save | Read the message, ask for the missing data |
| Demo reset or session lost | Re-login, re-open Contacts, report that the draft was lost |
| Browser crash | Fail the session cleanly; no orphan processes |
| User interrupts during save | Let the save finish, then report the actual state |

## 9. Acceptance criteria

Executable definition of done. All must pass on a clean machine.

1. `bun install && bun run dev` serves the page on `127.0.0.1:4173` and drives a
   Chromium (headless by default; `HEADFUL=1` shows the window). The same build
   is reachable at `https://cedric-demo.lamari.me` for a remote reviewer.
2. Speaking "Create a contact for John Miller, john@example.com" ends with a
   saved contact that the agent re-opens and reads back correctly.
3. "Last name is Müller" before saving changes only the last name; exactly one
   record exists afterwards.
4. "Cancel" before saving leaves no record.
5. An unrelated question mid-flow does not lose the draft.
6. Killing the browser mid-flow produces a clear error, not a hang.
7. No save happens without an explicit "yes".
8. Transcript and step log are visible during the whole run.

## 10. Demo script (90 seconds)

1. Show the page, press the mic.
2. "Create a contact for John Miller, john@example.com."
3. Point at the browser filling the form.
4. Interrupt: "Wait, his last name is Müller."
5. Confirm: "Yes, save it."
6. Show the opened record and the spoken verification.
7. Optionally ask "What is a Contact?" to show context retention.

## 11. Open decisions (defaults chosen)

- Language: English UI and English speech. German demo is avoided.
- Voice: pipeline first, for debuggability; Realtime only if latency is poor.
- Record cleanup: none. Unique prefix, no deletes.
- Public link: not required for acceptance; add only if time remains.

## 12. Where things live

src/
  web/             the foundation; nothing here knows about the LLM
    server.ts        HTTP, WebSocket, screencast, input queue
    crm/             EspoCRM adapter: session, snapshot, actions
    public/          our page: canvas, later the transcript and mic
  core/            event log, session state machine, confirmations, tool contracts
  voice/           stt.ts, tts.ts
tests/             (planned) synthetic tests for slot extraction and tool validation
docs/PRODUCT.md       this file
docs/ARCHITECTURE.md  how it is built; behavior here wins if they disagree

## 13. How to verify

- `bun run typecheck` — types.
- `bun run smoke` — the gate for the display/input layer: drives a real click and
  a real wheel gesture, exits non-zero unless every check passes (frames, frame
  gaps, no overscroll, click latency, form fields).
- `bun run dev` — the live app on `127.0.0.1:4173`; the stream is VP9 encoded by
  the browser itself (ARCHITECTURE §2). The viewer needs `WebCodecs`: Chrome,
  Edge, Safari 16.4+ or Firefox 130+ on desktop.
- `bun run measure [url] [--throttle]` — traffic, fps, worst frame gap, frame
  age at paint and one-wheel latency over three scenarios; defaults to the local
  app, takes the public URL as an argument. `--throttle` shapes the client to
  10 Mbit/s and 80 ms, which is how the fps/quality tradeoff was measured. Exits
  non-zero if the wheel never reaches a scroller.
- Synthetic tests for the agent logic (slot extraction, tool validation,
  confirmation gating) do not exist yet; they land with `core/`.
- Acceptance checklist in section 9, run manually before recording.
