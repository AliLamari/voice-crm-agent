/**
 * The insertion gate: what happens to a line the visitor says while a turn is
 * already running. The line is folded into the running turn at its next step
 * boundary, or becomes the next turn when the turn ends first; this gate proves
 * both lines survive and the last one is acted on.
 *
 * What is measured: how long the visitor waited between saying the second line
 * and seeing it carried out, how many answers were said, and how many steps the
 * turn took.
 * Speech is synthesized first and sent through the socket the microphone uses,
 * so STT is in the loop — the line is heard, not typed.
 *
 * Usage: `bun run queue [--scenario follow-up|correction|two]`.
 */
import { startViewer } from "./harness";
import { config } from "../src/web/config";
import { languageFor } from "../src/web/languages";
import { synthesize } from "../src/voice/tts";

const PORT = 4177;
const PROFILE = ".browser-profile-queue";
const language = languageFor("ru");

type Line = { at: number; text: string };

/** What the visitor says, and when: a typed line starts the turn, then voice. */
const SCENARIOS: Record<string, { typed: string; voice: Line[]; want: RegExp }> = {
  "follow-up": {
    typed: "Открой Accounts и найди AFP Supply",
    voice: [{ at: 400, text: "и открой эту запись" }],
    want: /opened AFP Supply|запись AFP Supply/i,
  },
  correction: {
    typed: "Открой раздел Счета",
    voice: [{ at: 400, text: "нет, лучше контакты" }],
    want: /contacts|контакт/i,
  },
  rapid: {
    // The second clip lands while the first is still being transcribed: this is
    // the case that used to be answered with "still transcribing the previous
    // line", losing the words.
    typed: "Открой Contacts",
    voice: [
      { at: 300, text: "и открой первую запись" },
      { at: 900, text: "и покажи задачи" },
    ],
    want: /opened Tasks|Задачи/i,
  },
  two: {
    typed: "Открой контакты",
    voice: [
      { at: 300, text: "и открой запись AFP Supply" },
      { at: 1500, text: "и покажи список счетов" },
    ],
    want: /afp|счет|invoice/i,
  },
};

const arg = (name: string): string => {
  const at = process.argv.indexOf(name);
  return at > -1 ? (process.argv[at + 1] ?? "") : "";
};
const only = arg("--scenario");

if (!process.env.OPENROUTER_API_KEY) {
  console.error("queue: OPENROUTER_API_KEY is required (speech in calls the provider)");
  process.exit(1);
}

const heard = async (text: string) => {
  const speech = await synthesize(text, {
    apiKey: config.voice.apiKey,
    baseUrl: config.voice.baseUrl,
    model: config.voice.model,
    voice: language.voice,
    language: language.code,
  });
  return { mime: speech.mime, data: Buffer.from(speech.audio).toString("base64") };
};

// The agent's spoken lines are played in real time, and a turn waits for the
// playback to finish: with TTS on, every scenario stalls for the length of the
// line. The gate is about turns and tools, so it runs the demo muted.
process.env.VOICE_TTS = process.env.VOICE_TTS ?? "off";

const viewer = await startViewer({ port: PORT, profile: PROFILE });
const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: string) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} — ${detail}`);
};

try {
  await viewer.page.evaluate(() => {
    const w = window as any;
    w.__ctl = new WebSocket(`ws://${location.host}/ws`);
    return new Promise((resolve) => (w.__ctl.onopen = resolve));
  });
  const send = (message: unknown) =>
    viewer.page.evaluate((payload) => (window as any).__ctl.send(JSON.stringify(payload)), message);

  await send({ type: "language", code: language.code });
  // Start from the page, the way a visitor does: its socket is the one that
  // drives the browser, and a session started on another socket leaves the page
  // in its intro state.
  await viewer.session("start");
  await viewer.page.waitForFunction(
    () => ((window as any).__events as string[]).some((event) => event.startsWith("agent:")),
    null,
    { timeout: 120_000 },
  );

  const audio = new Map<string, { mime: string; data: string }>();
  if (!process.env.TEXT) {
    for (const name of Object.keys(SCENARIOS)) {
      for (const line of SCENARIOS[name]!.voice) audio.set(line.text, await heard(line.text));
    }
  }

  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    if (only && only !== name) continue;
    const from = await viewer.eventCount();
    const turnsBefore = await viewer.turnCount();
    const started = Date.now();

    // Typed on the page, not on the control socket: the page's socket is the one
    // that drives the browser, and a line heard elsewhere must still run there.
    await viewer.page.locator("#say").fill(scenario.typed);
    await viewer.page.locator("#say").press("Enter");
    for (const line of scenario.voice) {
      const wait = line.at - (Date.now() - started);
      if (wait > 0) await viewer.page.waitForTimeout(wait);
      // `TEXT=1` sends the line as if it were typed: the queue is the same and
      // the run is deterministic, which is what a regression check needs.
      if (process.env.TEXT) {
        // Typed into the page's own composer, which is open during a turn: the
        // page's socket owns the browser, so this is the visitor's own path.
        await viewer.page.locator("#say").fill(line.text);
        await viewer.page.locator("#say").press("Enter");
      } else {
        const clip = audio.get(line.text)!;
        await send({ type: "utterance", mime: clip.mime, data: clip.data });
      }
    }

    // Everything has to settle: the turn, the injected line, and the answer.
    // Every event is stamped as it arrives, because order alone cannot tell
    // "inserted into the turn" from "a turn that happened to come after".
    const stamped: { at: number; event: string }[] = [];
    let seen = 0;
    let quiet = 0;
    for (let tick = 0; tick < 900; tick += 1) {
      const fresh = await viewer.eventsSince(from);
      if (fresh.length > seen) {
        for (const event of fresh.slice(seen)) stamped.push({ at: Date.now() - started, event });
        seen = fresh.length;
        quiet = 0;
      } else {
        quiet += 1;
      }
      // Eight quiet seconds after the last line, or a hard minute and a half:
      // the turn, the drained line and its answer are done.
      if (seen > 0 && quiet > 150) break;
      await viewer.page.waitForTimeout(100);
    }
    const events = stamped.map((entry) => entry.event);
    const shape = events.map((event) => event.split(":")[0]!);
    const users = events.filter((event) => event.startsWith("user: "));
    const tools = events.filter((event) => event.startsWith("tool: "));

    const turns = (await viewer.turnCount()) - turnsBefore;
    // How long the visitor waited to see their last words carried out: from the
    // row that says it, to the step that does it — the only number a visitor
    // can feel.
    const saidAt = events.lastIndexOf(users.at(-1) ?? "");
    const doneAt = events.findIndex(
      (event, index) => index > saidAt && !event.startsWith("user: ") && scenario.want.test(event),
    );
    const reaction = doneAt > -1 && saidAt > -1 ? stamped[doneAt]!.at - stamped[saidAt]!.at : -1;
    const answers = events.filter((event) => event.startsWith("agent: ")).length;

    console.log(`\n--- ${name}`);
    console.log(stamped.map((entry) => `${String(entry.at).padStart(6)}ms ${entry.event.slice(0, 90)}`).join("\n"));
    console.log(`reaction ${reaction}ms · ${answers} answer line(s) · ${turns} turn(s)`);

    check(`${name}: every line is in the chat`, users.length >= 1 + scenario.voice.length, `${users.length} user rows`);

    // The visitor's own words must not count as the agent doing something.
    check(
      `${name}: the request is carried out`,
      scenario.want.test(events.filter((event) => !event.startsWith("user: ")).join(" ")),
      `${tools.length} steps`,
    );
    check(`${name}: no error rows`, !shape.includes("error"), "none");
  }
} finally {
  await viewer.page.evaluate(() => (window as any).__ctl?.send(JSON.stringify({ type: "end" }))).catch(() => {});
  await viewer.close();
}

const failed = results.filter((result) => !result.ok);
console.log(`\nqueue: ${failed.length ? `FAIL (${failed.length} of ${results.length})` : `PASS (${results.length} checks)`}`);
process.exit(failed.length ? 1 : 0);
