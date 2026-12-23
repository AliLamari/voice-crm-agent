# voice-crm-agent

A visitor opens the page, allows the microphone once, and talks to an agent that is driving a real
EspoCRM in a real browser on the left: it navigates, explains what is on screen, answers questions
about the application, and does real work in it — out loud, in the order the visitor asked.

Live demo: <https://cedric-demo.lamari.me> · technical notes: [`/notes.pdf`](docs/notes.html)
(EspoCRM 10.1.5 public demo, judged as a take-home prototype — one app, three capabilities, done end
to end).

## What is in here

- `docs/PRODUCT.md` — the behaviour and its invariants. The source of truth; this repo's code is
  judged against it.
- `docs/ARCHITECTURE.md` — how it is built and why: one event log, the model proposes and the
  runtime disposes, the runtime speaks, deterministic fast paths.
- `docs/SCENARIOS.md` — what a visitor must be able to do, as a checklist with status marks.
- `docs/TESTING.md` — the gates and what each one proves.
- `src/core/` — the agent loop: prompt, tools, gate, limits, spend, lease.
- `src/web/` — the server and supervisor: one process and one Chromium per visitor, the CDP
  screencast → WebCodecs pipeline, the page reader (`snapshot.ts`, `screen.ts`) and actions (`act.ts`).
- `src/voice/` — speech in and out; `scripts/` — the gates as runnable checks.

## Run it

Requires [Bun](https://bun.sh). Copy `.env.example` to `.env` and fill in `OPENROUTER_API_KEY`; without
it the demo still starts, says "agent off" and keeps every line in the chat.

```sh
bun install
bun run start        # supervisor + viewer on :4173
bun test             # synthetic gate, no network, no browser
bun run typecheck
```

The remaining gates (engine, agent, voice, dialogue, sessions) are listed with cost and run time in
[`docs/TESTING.md`](docs/TESTING.md).
