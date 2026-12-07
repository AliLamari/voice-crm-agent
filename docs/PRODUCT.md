# PRODUCT.md — Live demo agent for EspoCRM

## 1. What this is

A page that runs a live demo by itself. A visitor opens it, allows the
microphone once, and talks to an agent that is driving a real CRM in a real
browser on the left: it navigates, explains what is on screen, answers questions
about the application, and does real work in it — out loud, in the order the
visitor asked.

Target app: EspoCRM public demo, `https://demo.eu.espocrm.com/` (English UI, one
click on "Login"; password is pre-filled). Verified against EspoCRM 10.1.5.

This is a take-home prototype, not a product. One app, three capabilities, done
end to end, with the failure modes handled honestly.

## 2. Who it is for

- A reviewer who opens the link, talks once, and understands within a minute
  what the agent is, what the app on screen does, and that it is really acting.
- A developer who reads this file and can run, test, and extend it.

## 3. What the agent knows

The agent has two sources of knowledge, and they answer different questions.

### 3.1 The site map — what the app is

A crawl of the target app, stored as `site/espocrm.json` and built by
`bun run crawl`: every section reachable from the navigation, its route, its
visible columns and buttons, the fields of its create form, and one sentence
saying what the section is for. The description is written once from the
section's own text and cached by a hash of that text, so a re-crawl only pays
for screens that changed.

This is what lets the agent answer "what is this page", "what can you do here",
"where do deals live" without blindly exploring, and what lets it choose a
section instead of guessing. The map is built once and refreshed when the app
changes; it is not rebuilt on every start.

The map is knowledge, never truth: it says where things are, the live page says
what is there now (invariant 7.3). Built: 103 sections — the 48 navigation
entries, the Administration hub with its 53 pages, and Scheduled Jobs — with 47
lists and 58 create forms on EspoCRM 10.1.5, in about six minutes.

### 3.2 The live page — what is on screen now

Read from the real DOM at the moment of the question or action: current section,
how many records the list shows, which values the form holds, which buttons are
present, what the CRM itself just said (validation error, duplicate prompt).
A mailbox is folders as well as messages: `Inbox`, `Sent`, `Drafts` and the rest
are actions, so "open the drafts" is a click and never a search — the search box
filters messages inside the folder that is open.

### 3.3 What it is not

- Not a crawler for the open web. One target app, reached through its own UI.
- Not an API client. Every action goes through the page the visitor sees.
- Not a general assistant. Questions outside this app get one honest sentence.

## 4. The three capabilities

| # | Capability | Must do | Status |
|---|---|---|---|
| 4.1 | Explains the app | says what a section is for, and narrates each step it takes before or while taking it | narration built; section knowledge not built |
| 4.2 | Answers questions about it | grounded in the map and the live page, one short sentence, never invents a section or a field | built for sections, lists and record fields; the record's activity stream is not read yet |
| 4.3 | Does the work | creates a contact end to end: navigates, fills, reads back, waits for a yes, saves, verifies | built |

### 4.1 Explains

- Asked to go somewhere ("go back to home", "open the calendar"), it opens that
  section: the name is resolved through the map, so a plural or a synonym the
  map knows still lands. An unknown name is answered with the names that exist.
- While working, every action is introduced in words a non-expert understands
  ("Opening Contacts", "EspoCRM says a contact with that name exists"), not by
  reading URLs or selectors.
- Asked "what is this page", it names the section, says what it is for in one
  sentence, and names what the visitor can do there, from the map and the live
  page.
- Asked "what can you do", it lists capabilities that actually exist in code,
  not a generic assistant pitch.

### 4.2 Answers

- A question does not interrupt the work: the draft, the current section and the
  conversation survive it.
- Answers come from the map (what the section is, what its buttons do) or from
  the live page (counts, current values). If neither knows, it says so in one
  sentence instead of guessing.
- No answer may invent a section, a field, or a record that the sources do not
  show.
- A request to check, find or look is carried out in that turn: the agent never
  replies "I can check …" and never asks whether it should look. It answers from
  what it read, and asks only for what it cannot continue without — a required
  value, or a yes to save or remove.

### 4.3 Does the work

Create a contact, correct it mid-flight, confirm, save, verify.

```
User:    Create a contact for John Miller, john@example.com
Agent:   Opening Contacts. I have John Miller, john@example.com. Save?
User:    Wait — last name is Müller, not Miller.
Agent:   Corrected the last name to Müller. Save now?
User:    Yes.
Agent:   Saved. I can see the contact, John Müller, john@example.com.
```

Why this workflow: it exercises navigation, form filling, missing-data
questions, interruption, confirmation, and result verification. Section changes
are easier but demonstrate less.

## 5. Non-goals

Explicitly out of scope. Do not build these:

- Docker, Xvfb, noVNC, remote browser streaming, browser-as-a-service.
- Deployment as a feature: CI, images, infrastructure as code. One throwaway
  host may serve the public instance for review, but nothing in the code exists
  to deploy itself.
- A crawler for any app other than the target one, and no crawler at runtime.
- A scripted demo run: the page only ever shows the live agent.
- Arbitrary JavaScript execution by the model.
- Deleting or editing records created by other people.
- A guided tour of the app as a separate feature: pointing at a field the agent
  is filling is enough.
- Realtime speech-to-speech as a requirement.

The prototype runs locally: one server, one Chromium (headless by default,
`HEADFUL=1` to watch it), one browser tab.

## 6. User-visible behavior

### 6.1 Layout

Single page, dark shell. It opens on a small card: **Talk to the EspoCRM agent**,
one line about what it does, the language, one `Start` button and one honest
note that this is a demo and nothing said is stored. That one click is the only
thing the browser demands — it unlocks sound and asks for the microphone — so
everything after it is hands-free. The card is not where actions live: the
first thing to press is `Start`.

The same card says when every slot is taken: **All demos are busy**, one line
about the five demos running, and one button that retries and counts down to
the next attempt — the page also retries by itself, and a `Start` pressed in the
meantime starts the demo the moment a slot frees. While the picture has no frame
yet (the first seconds after `Start`, or a reconnecting socket) the frame shows
a quiet spinner instead of an empty box; it disappears on the first frame.

Two regions:

- **The CRM itself**, streaming live into a rounded card on the left. It is the
  real browser at real speed — every click and keystroke goes to the real app,
  nothing is a recording or an animation. The visible Chromium window is this
  page, not a second window.
- **The conversation** on the right, taller than the card and full height: a
  head that names the assistant and states what it is doing right now —
  `listening`, `hearing you…`, `transcribing…`, `speaking`, `working on it…`,
  `mic off — you can type` — with a colour dot that repeats it (green listening, amber voice, grey
  idle). `hearing you…` means a speech detector, not a volume meter: a clap, a
  door or a keyboard is not speech, and the line must not claim it is — the messages, then three opener chips, then a composer with the mic
  inside it, Pause, and End at the right edge. The agent's lines are bubbles on
  the left, the visitor's on the right, and every tool step is a quiet monospaced
  row between them — an English trace of what was done (`read Home`, `opened
  Contacts`), not a line addressed to the visitor, so it does not follow the
  panel's language. Agent lines are spoken aloud; with no `OPENROUTER_API_KEY`
  the header says `agent off`, the composer is closed and the mic stays disabled
  instead of pretending.
- The avatar in the chat head is the **voice switch**: click it and the agent
  stops speaking — the server stops synthesising, the words still appear — and
  the mark turns into a muted speaker. It is a different control from the input
  mic: what the agent says versus what it hears.
- **A form that is not a record applies its own change.** Administration is a
  page of links and Preferences is a page of tabs (Locale, General, User
  Interface, Notifications); both are actions, and every select reports the whole
  list it offers, not just the current value. Its Save is how a change takes
  effect, so the agent makes the change, applies it and reads the page back —
  it does not ask the visitor to confirm their own instruction. A save with
  nothing changed is answered honestly instead of as a failure. Asked to try
  several values, it repeats change → apply → read for each in one turn.
- **It reads the page the way a person does.** What can be clicked, typed or
  opened is read as structure; what a screen only says in words — a dashboard's
  stream, a calendar's entries, an empty board — is read as a short excerpt,
  never as the whole page, and an excerpt that was cut says so. The menu's
  headings (`Activities`, `Support`, `Sales & Purchases`) belong to what the app
  knows: asked "what is in Activities", it answers with the five sections under
  it, from the map, not from a guess.
- **The language is chosen, not guessed.** A picker on the intro card and in
  the header offers English, German, French, Spanish, Italian, Dutch, Polish and
  Russian. The demo starts in the browser's own language when it is one of them,
  otherwise English, and a manual choice is remembered in the browser. The
  choice drives our panel — the greeting, the openers, the speech recognizer,
  every reply, every suggestion and every control — and is never inferred from
  what was said. It does not drive the CRM: that is another site, driven through
  its own UI, so it keeps the language its instance serves (English), in the
  same way you would not retranslate a site you happened to be browsing. The
  choice is repeated to the model with every line. Nothing else changes it: a
  line spoken in another language is recognised (the recognizer copes with the
  language hint), but the reply stays in the chosen language — one stray Russian
  word used to turn every later answer Russian, and the model mirrors whichever
  language it is answering unless told again each turn. The demo's own lines in
  the chat follow the same picker: a refusal — the turn budget, a missing
  microphone, a recording that is too long — arrives in the visitor's language,
  while the technical reason stays in the console for whoever runs it.
- **Suggestions are written from the screen**, not from a fixed list: after
  every answer a small model proposes three short lines for what is on screen
  now ("Show recent activity", "What is this record?"), and the strip swaps to
  them. The opening greeting is not an answer: the three fixed openers stay
  until the visitor's first turn. The call starts with the answer line itself,
  so the new lines land about a second later — while the answer is still being
  spoken, not after it. They are hidden while paused, never offer deleting, and
  clicking one sends that line at once: if the agent is still talking, its voice
  stops first and the line goes as soon as the running turn closes.
- **Suggestions refresh in place.** While the next three lines are being written
  the strip shows empty shimmering pills of the same size, so no stale words sit
  under the answer and the strip never jumps or blinks.
- **The three dots mean "nothing to say yet".** They appear when a turn starts
  and go the moment the agent's first line arrives — not when its speech ends —
  so the chat never shows "thinking" over a finished answer.
- **Waves follow the voice**: while the agent speaks, a ring leaves its avatar
  on each attack in the voice — the spectrum's own rise, not a clock — and fades
  as it travels; a held vowel gets a slow heartbeat every ~0.95 s. Louder rings
  are brighter, every other one is softer and dimmer, and the glow behind the
  mark grows with the level. A calm ring stays around the mark at rest; with
  `prefers-reduced-motion` the waves are not drawn.
- **Three controls, three jobs.** The mic toggle only opens or closes the input:
  text still works while it is off. **Pause** (two bars → triangle) stops the
  whole conversation — microphone closed, the agent cut off mid-sentence, the
  composer disabled — until Resume. **End** finishes the demo: the conversation
  is wiped and the browser returns to Home, while the CRM is left exactly as it
  is — the demo instance is shared and resets on its own schedule. The suggestion strip is always one row: longer lines
  scroll sideways, with a fade only at the edge that hides something, and the
  wheel moves it when the pointer is over it. While the next set is written the
  strip shows empty shimmering pills, and it is hidden while paused.

Also on the page: the chat is the step log — every row comes from a step that
actually ran, and the CRM's own behavior (a rejected save, a duplicate prompt)
appears there as it happens. Throughput numbers are not shown.

Visual reference: `https://supercedric.com/d/acme-2` — the experience: the agent
starts talking, listens continuously, and a single End finishes it. Our layout
is our own.

### 6.2 Conversation rules

- The agent speaks first after `Start`: one fixed greeting in the chosen
  language that says what it is and what can be asked. It costs no model turn.
- It asks only for data it cannot infer (at minimum: last name).
- Before saving a record it reads back every field it filled and waits for an
  explicit "yes". "Okay", "sure", "go ahead" count; silence does not. A settings
  page is different: its own Save is how a change is applied, so the agent makes
  the change, saves it and reads the page back — it does not ask the visitor to
  repeat the instruction.
- "Wait", "stop", "cancel" aborts at the next checkpoint. A save already in
  flight is allowed to finish, then reported truthfully.
- Two lines in a row are both transcribed, even when the second arrives while
  the first is still being recognised: nothing is refused with "repeat it in a
  moment". A step boundary waits for a sentence that is on its way in, rather
  than doing the next step and redoing it a moment later.
- Typing works while the agent is working: a typed line joins the same queue as
  a spoken one, and the composer is never locked by a turn.
- The moment the agent hears a voice — the same moment the three dots appear —
  it stops taking steps and waits for the words (bounded, so a monologue cannot
  freeze the demo). Only when the line is known does it decide what to do next.
- An explicit save order counts wherever it stands: "ну и сохрани потом" saves,
  while "включи" or "нет, сохрани" does not.
- A line said while the agent is working is not lost and not merged: it appears
  in the chat at once, and the running turn stops at its next step — the tool it
  had already started is allowed to finish — and answers from there, with the
  work already done in front of it. The agent never restarts work it has
  finished; if the new line contradicts what it was doing, it drops the rest of
  that and does the new thing.
- While the visitor speaks, their side of the chat shows the same three dots the
  assistant uses: the state line alone was too quiet to notice, and the dots
  start when the speech detector confirms a voice — a knock or a cough never
  gets them — so they are up while the sentence is still being said. They stay
  through transcription and go as soon as the line itself lands; nothing is said
  there, the words are the bubble's content. If the window is dropped before it
  is sent (noise, a pause mid-sentence, a line queued behind a running turn) the
  dots go silently: nothing was sent, so there is nothing to show.
- The mic listens continuously once enabled. It ignores knocks and clicks: a
  recording uploads only after 200 ms of sustained voice, and the agent answers
  only real speech. The recording runs ahead of the detector by about a second,
  so the first syllable of a sentence is never cut off.
- Talking over the agent stops its speech within ~150 ms and the mic stays open;
  the line is sent as soon as the turn's current step finishes.
- A correction applies only to the named field. It must not restart the whole
  flow or create a second draft.
- A date and a time are one value: "08.12.2026 12:00" fills both controls of the
  field, the calendar closes behind it, and the end of a range is set after its
  start. The duration is the app's own arithmetic, never typed by the agent.
  A date the app keeps in its own widget (Birthday, a date-time control) is typed
  key by key: a value set in one go is thrown away when the field is left, and
  the agent must never tell the visitor the app will not take a date it never
  actually entered.
- "Open Calendar" from a form with unsaved edits leaves the form: the app's own
  "are you sure you want to leave?" is answered by the request that asked to go
  there, and the agent says the draft was not saved. Nothing is saved on the way
  out — a save still needs an explicit yes. `Start` after a reload always lands
  on Home, even when the previous visit left a form open.
- An unrelated question is answered from the current section and the map
  without losing the draft. A page that has no list — a calendar, Home, a stream
  — is answered from its own words; the agent does not search there and does not
  open another section because a search found nothing.
- The agent never claims success it has not verified. If verification fails, it
  says what it sees. An access or not-found page is content too: "403 — you don't
  have access to this area" is read as the page's own message, so the agent says
  it instead of inventing a description from the site map.

### 6.2b Pointing — the arrow, the frame and "where is X"

Everything the visitor sees of the agent's own hand is drawn **inside the CRM
page**, so it is part of the streamed picture at any canvas size:

- Before every click, typing and section change the arrow glides to the target
  (~300 ms) and only then does the action happen; a click leaves a short green
  wave. The arrow is the agent's own: the demo's green with a white outline and
  a soft shadow, never the operating system's black pointer, so the visitor can
  tell it from their own hand at a glance. No name tag.
- Whatever the **visitor's own mouse** is over that can be pressed gets a thin
  green frame and a faint fill, and the panel's cursor becomes a hand. A field,
  a link, a card and a menu item all count; nothing else does.
- The composer's End control is a door icon, not the word "End": in Russian
  "Завершить" took half the input, and the icon says the same thing in every
  language. Its name and tooltip stay translated for screen readers.
- "Where is the table?" is answered with the same frame, held for about six
  seconds, then it fades on its own. The agent says where it is in one sentence;
  it never answers that it cannot show something. When the answer is about a
  whole area — the list, the form, the toolbar, the menu, the folders — the frame
  goes around that area, so the visitor sees what the sentence is about.
- The arrow fades out when the thing under it disappears (a dialog closing, a
  list repainting) and after four quiet seconds with nothing to do; the next
  move, ring or click wave brings it back. A pointer parked over nothing reads
  like a glitch, and a hand that never leaves reads like a cursor.
- Taking the visitor's mouse out of the picture — off the edge, out of the
  window, to another tab — clears the frame, so the last element under the hand
  is never left ringed. The page reports the departure; the CRM hides the frame.
- The layer never intercepts input (`pointer-events: none`, top z-index) and is
  on only in the demo. The dialogue gate turns it on as well, because showing is
  what it tests; the other gates leave it off so their timings do not change.

### 6.3 States

Two layers. The **session** is `intro → live → ended`: `Start` opens a fresh
conversation, `End` closes it and drops the draft, `Start again` is a new one.
Everything a visit had — chat, draft, the agent's context, a muted voice, the
app's page — belongs to that visit; a new one starts from the plain card and
defaults. A session is a *page*, not a browser: a reload starts a new visit with
an empty chat and the app on Home, on the same warm browser. A dropped socket
that reconnects without reloading keeps the chat and the session. A new tab is
its own demo, and so is a tab duplicated with the first one's storage: the
second tab is moved to a browser of its own instead of sharing the first one's
chat, voice and screen.

Five visitors can run at once. The sixth sees **All demos are busy** on the same
card, with a retry that counts down and a page that keeps trying; a `Start`
pressed while waiting starts the demo as soon as a slot frees. A card nobody
ever started is not a demo: when every slot is taken, a visitor arriving may
take that browser, and the parked tab keeps its start card and gets a slot of
its own when its visitor presses `Start`.

`Start` and `End` both put the app on Home — a navigation, not a change of
data. What Home looks like is the demo instance's own dashboard (stream, my
activities, my cases, a calendar): a visitor may see a dashboard dominated by one
dashlet, and that is the shared instance's layout, not something the demo sets. `End` otherwise touches the CRM in no way: the visitor's records, edits
and deletions stay, because the CRM is one shared public demo that its host
resets on its own schedule and undoing one visitor's work would also undo
another's.
The **turn** inside a live session is
`IDLE → LISTENING → THINKING → EXECUTING → AWAITING_CONFIRMATION → VERIFYING →
DONE` plus `INTERRUPTED` and `FAILED`, each transition logged with a timestamp.
The mic is one state for the whole session, not a per-turn toggle: off at
`intro`, on after `Start`, toggled by its button, off at `End` and while paused.
While paused the chat carries one quiet line — "paused — press Resume to
continue" — with a `Resume` chip that ends the pause; the line is removed when
the pause ends and never repeats twice.

## 7. Invariants

1. No record is created or changed without an explicit confirmation in the
   current turn; a settings page applies the change the visitor asked for through
   its own Save.
2. One browser session per visitor's demo and one viewer per browser: no two
   tabs ever see or drive the same demo, and no visit inherits another's chat,
   draft, language or voice.
3. Every step re-reads the live page before acting. The map never substitutes
   for the page: no blind clicking.
4. Success means the saved record was re-opened and its fields compared. A
   successful click is not success.
5. The model chooses among a fixed tool set. No `eval`, no arbitrary selectors
   from the model, no direct API calls to bypass the UI.
6. Test records use a unique prefix (`Voice Test <timestamp>`) and are never
   deleted by the agent.
7. A claim about the app is either read from the map, read from the live page,
   or stated as unknown.

## 8. Technical shape

- Runtime: Bun (or Node) + TypeScript.
- Browser: Playwright, one bundled Chromium (headless by default), one tab.
- Display: CDP `Page.startScreencast` feeds frames to a helper tab in the same
  Chromium, which encodes them as VP9 (60 fps, ~6 Mbit/s); the page decodes with
  WebCodecs and paints a canvas. Pointer and keyboard events go back through
  Playwright, so the streamed card is genuinely interactive.
- UI: one static page + WebSocket; no framework required.
- Knowledge: `site/espocrm.json`, built by `bun run crawl`.
- Voice: STT → LLM tool calling → TTS. Realtime API is a swap-in later.
- Session state: in memory.

### 8.1 Tools exposed to the model

| Tool | Purpose | Status |
|---|---|---|
| `navigate(section)` | Open any section by name, from the map | built |
| `readPage()` | The screen as data: kind, fields (`f1`…), actions (`a1`…), rows, counts, and the app's own messages | built |
| `type(fieldId, value)` | Write into a field by handle — text, number, checkbox, a select option by name, or an existing record for a lookup; refuses when the handle no longer names the same field | built |
| `click(actionId)` | Press a button, dialog button, or a row (`r1`) to open its record; refuses submit buttons | built |
| `submit(actionId)` | Press a save button through the confirmation gate and report the app's answer | built |
| `confirmDuplicate()` | Answer the app's duplicate prompt with Create, only after a separate yes | built |
| `verify()` | Reopen the saved record and report which typed values it shows | built |
| `remove()` | Remove the record that is open — only after a yes for that exact record; then prove it left the list | built |
| `searchList(query)` | Type into the list's own filter and read what matches; a plain word is retried as `*word*`, because the app's filter matches from the start of the value; empty clears it | built |
| `lookupSection(name)` | What a section is for, from the site map | built |
| `highlight(target)` | Ring a handle, a row or a menu item for ~6 s and hold it there: the answer to "where is X?" or "show me X". Refuses a target that is not on screen | built |

**Show means point, never press.** "Show me X", "is there a button for X?",
"where is X?" are all `highlight`: the agent rings the thing and answers in one
sentence, and it never opens, clicks or searches in place of pointing. When the
thing is a row that is not on screen yet, it searches first and rings the row it
found — a search without a highlight answers only half the question.

Each tool validates arguments, has a timeout, and returns a typed result:
`{ ok: true, value }` or `{ ok: false, code, message }`. Typing into a form
starts or revises the draft, so any earlier yes is void; `submit` runs only when
the gate holds a confirmation for the current revision, and the type it takes has
no default. A refused save comes back as `validation`; a duplicate prompt comes
back as `duplicate`, and nothing is created until the user agrees and
`confirmDuplicate` clicks Create.

### 8.2 Verified selectors (EspoCRM 10.1.5)

- Login: button `Login` (password pre-filled).
- Contacts: `#Contact`, create button `[data-action="create"]`.
- Record scope: form fields only inside `.record .cell[data-name]`. The same
  `[data-name]` attribute also appears in the navbar search and in list rows.
- Fields: `firstName`/`lastName` are controls carrying their own `data-name`
  inside the `name` cell. `emailAddress` (`input[type=email]`) and
  `phoneNumber` (`input.phone-number`) carry **no** `data-name`; their name
  comes from the cell above them.
- Ignore selectize mirrors: an `input` inside `.selectize-input` or with
  `autocomplete="new-password"` is a widget's copy, and `autocomplete="espo-dummy"`
  marks an input that stands in for a picker. None of them accept a typed value.
- Required: `.required-sign` inside the cell. The `name` cell marks first and
  last name at once.
- Validation errors: `.cell.has-error`; the message itself is shown as a toast,
  not inside the cell.
- Save: `[data-action="save"]` in `.detail-button-container`.
- Do not match on visible labels: the same instance serves German and English.

## 9. Failure handling

| Failure | Behavior |
|---|---|
| STT misheard a name or email | Read back the value; never save on a guess |
| Silence, a click, or noise reaches STT | The page needs 200 ms of voice before it uploads; a transcript that is only the model echoing its own prompt is dropped, and never becomes a turn, so a quiet room costs nothing. |
| A garbled clip, longer than 700 ms of voice | The agent says it did not catch that and asks to repeat, in the chosen language. A shorter clip — a door, a stray syllable — is dropped in silence and leaves no line in the chat. |
| A line that is not words at all | The model does not act on it and does not guess. It calls `inaudible`, which puts "heard nothing intelligible" in the log, and answers with one short request to say it again, without repeating the words. The visitor's own row stays as it was heard: it is their speech, even when the recognizer turned it into noise. A hallucinated transcript must never turn into a click. |
| Field not found / UI changed | Stop, report the step that failed |
| Validation error on save | Read the message, ask for the missing data |
| Demo reset or session lost | Re-login on the next action, then carry on; report that the draft was lost if one was open. A session that expires mid-visit is noticed before the next tool call, not after a 20-second timeout |
| Browser crash | The server relaunches Chromium once and says "restarting the browser" in the header; the next run works. A failed relaunch asks the viewer to reload. No orphan processes. |
| User interrupts during save | Let the save finish, then report the actual state |
| Map is stale | The live page wins; the agent says the section looks different and stops instead of guessing |

## 10. Acceptance criteria

Executable definition of done for the finished prototype. Items 1–9 pass today;
10–11 are the current work.

1. `bun install && bun run dev` serves the page on `127.0.0.1:4173` and drives a
   Chromium (headless by default; `HEADFUL=1` shows the window).
2. Speaking "Create a contact for John Miller, john@example.com" ends with a
   saved contact that the agent re-opens and reads back correctly.
3. "Last name is Müller" before saving changes only the last name; exactly one
   record exists afterwards.
4. "Cancel" before saving leaves no record.
5. No record is saved without an explicit "yes"; a settings page applies the
   change the visitor asked for through its own Save.
6. Killing the browser mid-flow produces a clear error, not a hang.
7. Chat transcript and step rows are visible during the whole run.
8. Without a key the page says so and accepts nothing.
9. `bun run crawl` writes a map with every navigation section and the pages of
   the Administration hub, and fails loudly if one does not open. (103 sections;
   a scope with no list or no readable create form is recorded without that
   view, not treated as a failure.) Every
   section carries a one-sentence description, and re-crawling unchanged
   screens makes no model calls.
10. "What is this page?" on a Contacts list answers with the section name, what
    it is for, and at least one real thing the visitor can do there.
11. Asking that question mid-flow does not lose the draft or the current
    section.

## 11. Demo script (90 seconds)

1. Show the page, press the mic in the composer.
2. "Create a contact for John Miller, john@example.com."
3. Point at the browser filling the form.
4. Interrupt (talk over the agent): "Wait, his last name is Müller."
5. Confirm: "Yes, save it."
6. Show the opened record and the spoken verification.
7. Ask "What is this page?" to show that the agent knows the app.

## 12. Open decisions (defaults chosen)

- Language: English UI and English speech. German demo is avoided.
- Crawl: the UI only, not the app's metadata API — the agent acts through the UI,
  so the map describes what the visitor and the agent can actually reach.
- Voice: pipeline first, for debuggability; Realtime only if latency is poor.
- Record cleanup: none. Unique prefix, no deletes.
- Public link: one throwaway host for review; not part of acceptance.

## 13. Where things live

```
src/
  web/
    server.ts        HTTP, WebSocket, screencast, input, turn wiring
    crm/             EspoCRM adapter: session, snapshot, actions, pointer
    site/            map loader and live page reads            (next)
    public/          our page: the card, the chat, the composer, the mic
  core/              agent loop, gate, tool contracts, prompt, limits
  voice/             stt.ts, tts.ts
scripts/
  crawl.ts           builds site/espocrm.json                  (next)
site/espocrm.json    the map                                   (next)
tests/               synthetic gates, no network, no browser
docs/PRODUCT.md      this file — behavior wins over ARCHITECTURE
docs/ARCHITECTURE.md how it is built
```

## 14. Status

Built: live display and input, CRM adapter and its gates, TTS + STT, the agent
loop with seven tools, the confirmation gate, duplicate consent, limits, one
driver per browser, barge-in, browser crash recovery, the chat shell, the
crawler, `site/espocrm.json`, the cached section descriptions, the speech gates
that keep silence out of the conversation, `navigate` over the map, `readPage` for what the screen holds right now,
`searchList` over the list's own filter, a row handle for opening a record, and
`lookupSection` for a section that is not on screen.

Next, in order:

1. `readPage()` + the current section in the prompt → questions answered (4.2).
2. Mic as one session state; pause and End.
3. Radius and spacing polish.

## 15. How to verify

- `docs/SCENARIOS.md` — the checklist this build must survive, phrase by phrase,
  with the current status of each item.
- `bun run scenarios` — the gate over that checklist: it starts its own server on
  port 4174 with its own browser profile, says the lines to the real page, and
  exits non-zero unless every check passes. Everything cancels except the hero
  scenario, which creates one contact named `Voice Test Gate <stamp>`, corrects
  it, saves it and reopens the record — the job's "complete the task" check is
  therefore automatic. Costs about two cents per run and refuses to start if
  that port is already in use.
- `bun run tour` — the breadth gate: opens every section in `site/espocrm.json`,
  reads it with the same engine the agent uses, searches each list for a token
  that cannot exist and clears the filter, opens each create form, fills what is
  required and typable, cancels without saving, and opens the first row of every
  list to read its record. Required fields it cannot type (lookups, pickers) are
  reported, not failed. Exits non-zero if any section will not open, read, leave
  a form, or open a record.

- `bun run fuzz` — seeded sessions: `--seed`, `--sessions`, `--steps`. Plays
  short conversations on the real app (open sections, ask about a page, search a
  list, create a contact and cancel) and checks after every turn that the turn
  ended, no `error` row appeared, an action that claims a tool step has the tool
  row to prove it, a page answer rests on a read taken after the last
  navigation, and creating never saves. Replays exactly with the printed seed.
  Costs about a cent per run.

- `bun run voice` — the speech gate: synthesizes a line, sends it as audio over
  the same WebSocket the microphone uses, and checks that the transcript appears,
  the agent acts on it, a reply is spoken and no error row appears. It does not
  cover the browser's microphone capture, VAD or barge-in; those stay manual.
  See `docs/TESTING.md` for what each gate covers and what it does not.

- `bun run chaos` — the session gate: starts its own supervisor on a spare port
  with short pool timers (an intro card ages in 3 s) and runs the handovers a
  real visitor can cause — closing a tab mid-turn, inheriting a recycled engine,
  dropping the socket, five parked cards with a sixth visitor, five real demos
  and a sixth that must wait for a freed slot and then start by itself. Every
  scenario presses real buttons; a failure prints the pool's log. Exit code 1 if
  any of them fails. Costs one model turn (the "which page is open" check) and
  needs no manual setup.
- `bun run typecheck` — types.
- `bun run smoke` — the gate for the display/input layer: drives a real click and
  a real wheel gesture, exits non-zero unless every check passes (frames, frame
  gaps, no overscroll, click latency, form fields).
- `bun run dev` — the live app on `127.0.0.1:4173`; the stream is VP9 encoded by
  the browser itself. The viewer needs `WebCodecs`: Chrome, Edge, Safari 16.4+
  or Firefox 130+ on desktop.
- Type a line in the composer and press Enter, or press one of the suggestion
  chips: a chip is a quick action and sends its line as it is. Each agent line is
  spoken (OpenRouter TTS) and appears as a bubble.
- **Mic** in the field switches the input only (grey off, green listening, amber
  hearing); typing keeps working with it off. **Pause** stops everything —
  listening, speech and the composer — and becomes **Resume** (a triangle).
  **End** closes the local demo: chat wiped, session over, the CRM left exactly
  as it is.
- **Mic** in the composer (needs `OPENROUTER_API_KEY` and a secure page): click
  once, speak one sentence, and the words appear as a bubble on the right within
  a few seconds (736–1182 ms of that is transcription; the rest is the VAD tail
  and upload). The agent then acts on them. Audio is sent to OpenRouter for that
  request; without a key the button stays disabled and the header says
  `agent off`.
- `bun run snapshot` — the CRM adapter gate: opens the Contact create form on its
  own browser profile (`FLOW_PROFILE`, default `.browser-profile-flow`) and exits
  non-zero unless every needed field is present and editable, field names are
  unique, and Save/Cancel are there.
- `bun test` — the synthetic gate: revision binding, duplicate consent, the
  yes/no table, the tool loop with a stubbed model, the turn/lease/day budgets.
  No network, no browser.
- Voice limits, all overridable by env: 40 turns per minute per demo, 120 turns
  per visit (`VOICE_TURNS_PER_VISIT`) and 2400 turns per day
  (`VOICE_DAILY_TURNS`). The visit allowance is a constant: it does not shrink
  when the number of simultaneous demos goes up, because tying the two together
  halved every visitor's budget whenever the cap was raised. One turn is the
  only unit — speech in and speech out are free inside an allowed turn, since a
  character wallet and a per-process transcription cap each added a way to break
  the demo. Unused turns go back to the day when a visit ends. A visitor must
  never hit a cap before they are done; the cap is a spam guard, not a pace. When
  the day is spent, Start says so once and returns to the card instead of
  refusing every line. The ledger is the supervisor's (`.data/voice-pool.json`)
  and survives restarts.
- `bun run flow` — the end-to-end drill: create `Voice Test <timestamp>`, correct
  the last name, save behind the confirmation gate, reload the record by id and
  compare every field; then show that a save without a name comes back as a typed
  validation error; then cancel a filled form and prove by search that no record
  appeared. It then creates a Case whose Account is picked inside the picker,
  saves it and checks the record shows both the name and the account; finally it
  removes both records and proves the list no longer holds them. Exits non-zero
  at the first step that fails.
- `bun run crawl` — builds `site/espocrm.json`; exits non-zero if any navigation
  section fails to open. Takes about two minutes on its own profile
  (`.browser-profile-crawl`), so it runs while the demo server is up. It cancels
  every form it opens and creates nothing.
- `bun run measure [url] [--throttle]` — traffic, fps, worst frame gap, frame age
  at paint and one-wheel latency; defaults to the local app, takes the public URL
  as an argument.
