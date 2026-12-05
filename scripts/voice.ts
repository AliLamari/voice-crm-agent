/**
 * The voice gate: one real utterance in, one real turn, one real reply spoken
 * back. Speech is synthesized first, then sent through the same WebSocket path
 * the microphone uses, so STT, the agent and TTS are all exercised with audio —
 * no text is typed into the conversation.
 *
 * What it does not cover: the browser's own microphone capture, the voice
 * activity detector and barge-in. Those need a fake capture device and stay a
 * manual check; see docs/TESTING.md.
 *
 * Usage: `bun run voice`; exits non-zero if the transcript, the action or the
 * spoken reply is missing.
 */
import { startViewer } from "./harness";
import { config } from "../src/web/config";
import { languageFor } from "../src/web/languages";
import { synthesize } from "../src/voice/tts";

const PORT = 4176;
const PROFILE = ".browser-profile-voice";
const PHRASE = "Open the cases section";

if (!process.env.OPENROUTER_API_KEY) {
  console.error("voice: OPENROUTER_API_KEY is required (speech in and out both call the provider)");
  process.exit(1);
}

const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: string) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} — ${detail}`);
};

const viewer = await startViewer({ port: PORT, profile: PROFILE });

try {
  // 1. Text → speech. The audio is the input of the rest of the run.
  const english = languageFor("en");
  const spoken = await synthesize(PHRASE, {
    apiKey: config.voice.apiKey,
    baseUrl: config.voice.baseUrl,
    model: config.voice.model,
    voice: english.voice,
    language: english.code,
  });
  check(
    "TTS returns audio",
    spoken.audio.byteLength > 2_000 && spoken.mime.startsWith("audio/"),
    `${spoken.audio.byteLength}B ${spoken.mime}${spoken.cached ? " (cache)" : ""}`,
  );

  // 2. A control socket with the page's origin: the camera stream is irrelevant
  //    here, the audio path is the same one the microphone uses.
  await viewer.page.evaluate(async () => {
    const w = window as any;
    w.__ctl = new WebSocket(`ws://${location.host}/ws`);
    await new Promise((resolve) => (w.__ctl.onopen = resolve));
  });

  const eventsBefore = await viewer.eventCount();
  await viewer.page.evaluate(() => (window as any).__ctl.send(JSON.stringify({ type: "start" })));

  // The greeting is spoken by the server before any turn; wait for its words.
  await viewer.page
    .waitForFunction(() => ((window as any).__events as string[]).some((event) => event.startsWith("agent:")), null, {
      timeout: 60_000,
    })
    .catch(() => {});

  // The greeting is spoken before this point; the reply to the utterance must
  // add another line after it.
  const speechBefore = await viewer.page.evaluate(() => (window as any).__speech as number);

  // 3. Speech → text → turn → speech. The transcript must reach the chat, the
  //    agent must act on it, and a reply must be spoken.
  const started = Date.now();
  await viewer.page.evaluate(
    ({ mime, data }) => (window as any).__ctl.send(JSON.stringify({ type: "utterance", mime, data })),
    { mime: spoken.mime, data: Buffer.from(spoken.audio).toString("base64") },
  );

  await viewer.page
    .waitForFunction(
      (from) => {
        const w = window as any;
        return (w.__events as string[]).slice(from).some((event) => event.startsWith("user: "));
      },
      eventsBefore,
      { timeout: 60_000 },
    )
    .catch(() => {});
  const heardAt = Date.now();
  const fresh = await viewer.eventsSince(eventsBefore);
  const heard = fresh.find((event) => event.startsWith("user: ")) ?? "";
  check("STT returns the spoken words", /cases/i.test(heard), `${heard || "nothing heard"} · ${heardAt - started}ms`);

  // The agent's turn runs from the transcript; wait for it to finish.
  await viewer.page
    .waitForFunction(
      () => {
        const events = (window as any).__events as string[];
        let userAt = -1;
        for (let at = events.length - 1; at >= 0; at -= 1) {
          if (events[at]!.startsWith("user: ")) {
            userAt = at;
            break;
          }
        }
        return userAt >= 0 && events.slice(userAt).some((event) => event.startsWith("tool: "));
      },
      null,
      { timeout: 90_000 },
    )
    .catch(() => {});

  const afterTurn = await viewer.eventsSince(eventsBefore);
  const tool = afterTurn.find((event) => /tool: opened /i.test(event)) ?? "";
  check("the turn acts on the transcript", /opened cases/i.test(tool), tool || "no navigation step");

  const speechAfter = await viewer.page.evaluate(() => (window as any).__speech as number);
  check("the reply is spoken", speechAfter > speechBefore, `${speechAfter - speechBefore} speech message(s)`);

  check("no error rows", !afterTurn.some((event) => event.startsWith("error:")), "none");
} finally {
  await viewer.page.evaluate(() => (window as any).__ctl?.send(JSON.stringify({ type: "end" }))).catch(() => {});
  await viewer.close();
}

const failed = results.filter((result) => !result.ok);
console.log(`\nvoice: ${failed.length ? `FAIL (${failed.length} of ${results.length})` : `PASS (${results.length} checks)`}`);
if (failed.length) process.exit(1);
