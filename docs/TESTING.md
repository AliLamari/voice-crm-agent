# Testing

Five kinds of gate, each with one job. A failure should point at a kind, not at
"the demo". Every gate spawns its own server and browser profile, so none of them
fights the live demo; the ports are fixed on purpose (a leftover server is
detected, not silently reused).

| Gate | Command | What it proves | Cost |
|---|---|---|---|
| Synthetic | `bun test` | gate revisions, yes/no table, limits, prompt-echo filter, tool loop with a stubbed model, chip filtering, the page closure calling only what the browser can see — no network, no browser | free |
| Engine | `bun run flow` | create → correct → save → reopen → compare; a Case with a picked Account; delete both and prove they left the list; validation refusal; cancel leaves no record | ~2 min |
| Engine | `bun run snapshot` | the contact form's fields are present, unique and editable (EspoCRM adapter gate) | free |
| Engine | `bun run tour` | every section in the map opens from a fresh page, reads, searches a token that cannot exist, clears, creates → fills required → cancels, then opens the first row and reads the record. `--only <section>` runs one of them; `FIELD_TRACE=1` prints where each field's handle sits | ~14 min |
| Agent (text) | `bun run scenarios` | guide, read, search, correction, one hero save + verify, session start/end | ~6 min, ~$0.02 |
| Agent (random) | `bun run fuzz --seed N` | seeded sessions of safe steps with per-turn invariants; the seed replays a failure | ~4 min, ~$0.01 |
| Chips (live) | manual | after a turn the strip carries three lines about the current screen; on a create form they never invent names; a failed call clears the strip instead of showing the old screen's chips | ~1 min |
| Voice | `bun run voice` | TTS → STT → agent turn → spoken reply, using real audio over the WebSocket the microphone uses | ~1 min, ~$0.03 |
| Turns | `bun run queue` | a line said or typed during a turn: both reach the chat, the turn stops at its next step for it, and the end state is right. `TEXT=1` drives it through the composer instead of the recognizer — deterministic, free | ~2 min, ~$0.02 |
| Dialogue | `bun run dialogue [--only name]` | fourteen conversations typed through the composer, lines sent while a turn runs: a mid-turn mind change, details added during a form, a cancelled draft, a save with no yes, question → act, search refined, section switched mid-answer, mail folders, two lines in a row, a backchannel, an unknown and a misspelled section, and two "show me" turns that must end on `highlight` and not on a click. Each checks the outcome, the tool it ended on, and that no `error` row appeared | ~3 min, ~$0.05 |
| Coverage | `bun run audit` | opens all 103 sections from the site map with the agent's own browser and reports where it has nothing to act on (blind), where the visitor can press something it has no handle for (unseen), and where the map itself says the screen is empty. Deterministic and free; exits non-zero only for a blind section the map did not predict | ~2 min, $0 |
| Sessions | `bun run chaos` | its own supervisor with short pool timers: a tab closed mid-turn, an inherited engine's defaults, a dropped socket, five parked cards with a sixth visitor, five live demos and a sixth that waits for a freed slot and starts by itself, a tab duplicated with the same storage, two reloads in a row, three Start→End visits in one tab | ~5 min, one model turn, ~$0.01 |

The page closure check is a source read, not a browser: `readScreen`'s closure is
serialized into the page, so a call to a module-level helper compiles and then
throws `ReferenceError` in the browser. That is how `dialogRole` broke every read
of a page with a dialog open — two tour sections failed on it, and nothing that
was not a browser could see it.

## What the invariants are

The agent gates read the chat's own event stream (`agent:`, `tool:`, `user:`,
`error:`) and the page's panels. They never parse the model's prose for truth:

- a turn ends — no stuck "working" state;
- only a broken page produces an `error` row; refusals are quiet `tool` rows;
- an action that claims a step must leave the tool row that proves it
  (`opened`, `searched`, `clicked`, `saved`, `reopened`);
- a page answer must rest on a read taken **after** the last navigation;
- creating in a fuzz step must end in Cancel and never `saved`;
- after End the closing panel appears, and Start again begins with a clean chat.

`flow` and `tour` talk to the engine directly (no model), so their checks are
DOM truth: field values, list rows, record URL.

## What no gate covers

- **The browser microphone, VAD and barge-in.** `voice` sends audio over the
  same socket the page uses, but the capture path needs a fake audio device;
  until then this is a manual check with a real mic: speak, get interrupted,
  speak over the agent, confirm it stops and listens.
- **Accents, noise and far-field speech.** The gate speaks through a synthetic
  voice; STT robustness is a real-audio question.
- **A line that is not words** is checked by hand, with a fake microphone: our
  own TTS reads a Chinese line and the browser plays the wav as its input
  (`--use-file-for-fake-audio-capture`). Expected: the log says "heard nothing
  intelligible", the answer asks to repeat in the session language, and no
  action runs — the CRM is not touched. A Turkish line checks the same rule on Latin
  script, which no alphabet check could catch. A Russian line through the same
  path still makes an ordinary turn.
- **Lookups with nothing to pick.** `tour` fills required enums and lookups
  (first option, first existing record) and saves nothing; when a picker has no
  records at all it reports `skipped Flowchart: no records` instead of failing.
- **The pointer layer.** The arrow, the click wave, the hover frame and the
  `highlight` ring are on only in the demo engine (`CRM_POINTER=1`), so only the
  dialogue gate sees them (it turns them on: `highlight` is part of what it
  tests). The rest is still checked by eye. Checked by eye on a live turn and by frames taken from the
  canvas, plus the timing stated in ARCHITECTURE §9b; a regression shows up as a
  missing arrow in the picture, not as a failed assertion.
- **Bulk actions.** Forbidden by product invariant, so no gate triggers them.
  Deleting is covered: `flow` and `scenarios` remove what they created, under an
  explicit yes given by the gate itself.
- **The rings and their levels.** The page's `AnalyserNode` reads real audio; the
  gate can only assert the level rises while a line plays and returns to zero
  after it, not that the motion looks right.
- **Save on entities other than Contact.** The engine path is generic, but only
  the contact save is in `flow`/`scenarios`; the tour stops at cancel.

## Rules for adding a check

1. Prefer the cheapest layer that can catch the bug: synthetic → engine → agent
   → voice.
2. A gate must fail with the line and the seed/stamp that reproduce it.
3. A gate may write only what it says it writes. Today: `flow` and `scenarios`
   create records with unique names and remove them before finishing (deletion
   needs its own yes, so the test grants it explicitly); `tour`, `fuzz` and
   `voice` write nothing.
4. Never weaken an invariant to make a run green; narrow it to what the product
   actually promises (for example: a page answer may reuse a read of the same
   page, but not one from before a navigation).
