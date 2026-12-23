import type { CDPSession, Page } from "playwright";
import { config } from "./config";
import { ensureLoggedIn, ensureSession, openSession, VIEWPORT } from "./crm/browser";
import { installHover } from "./crm/pointer";
import { synthesize } from "../voice/tts";
import { audioFormat, looksLikeSpeech, transcribe } from "../voice/stt";
import { newConversation, runTurn, type Toolbox, type ToolOutcome } from "../core/agent";
import { DraftGate, isNo, isSaveOrder, isYes } from "../core/gate";
import { DriverLease } from "../core/lease";
import { TurnWindow } from "../core/limits";
import { openRouterLlm, type Llm, type LlmMessage } from "../core/llm";
import { systemPromptFor } from "../core/prompt";
import { DailyCounter } from "../core/spend";
import { openSection } from "./crm/navigate";
import { searchList } from "./crm/search";
import {
  clickAction,
  confirmDialog,
  highlightOnScreen,
  removeRecord,
  submitAction,
  typeInto,
  type SaveAnswer,
} from "./act";
import { LANGUAGES, languageFor, type Notice } from "./languages";
import {
  findGroup,
  findSection,
  groupFor,
  loadSiteFile,
  navLabels,
  resolveSection,
  searchSections,
  sectionForRoute,
  sectionsInGroup,
} from "./site/map";
import { readScreen, recordName } from "./screen";
import { suggestChips } from "./suggest";
import { verifySaved } from "./verify";
import { indexHtml } from "./page";
import { VAD_FILES } from "./vad";

/**
 * The app shell: the CRM as a full-bleed interactive background.
 * CDP screencast paints real frames; mouse and keyboard go back through
 * Playwright so the page sees genuine input. Prints fps, input→frame latency
 * and CPU, because those numbers decide whether this shape survives.
 *
 * The HTTP server starts before Chromium does: otherwise the page cannot even
 * load until the demo answers, and ten seconds of that look like a hang.
 */

const { port: PORT, allowedOrigins: ALLOWED_ORIGINS, stream } = config;
const STREAM_WIDTH = stream.width;
// The encoder sizes frames from these; keep the height in the stream's aspect.
const STREAM_HEIGHT = Math.round((STREAM_WIDTH / VIEWPORT.width) * VIEWPORT.height);
const STREAM_QUALITY = stream.quality;
const SMOKE = process.argv.includes("--smoke");
const MAX_SAMPLES = 200;

const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), max - 1);
const p95 = (values: number[]) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
};

let frames = 0;
// Traffic is the number that decides the transport, so it is counted rather than
// estimated: payload bytes of every frame that goes on the wire.
let frameBytes = 0;
let frameCount = 0;
// Frames Bun refused to queue because the socket was already behind; counted so
// the drop is visible in the metrics instead of looking like a slow page.
let droppedFrames = 0;
let fps = 0;
let pendingInputAt = 0;
const latencies: number[] = [];
const frameTimes: number[] = [];
const clients = new Set<Bun.ServerWebSocket<unknown>>();
// A stable id per connection: the driver lease and the rate window are keyed by
// it, so a socket object never becomes a Map key that leaks.
const connectionIds = new WeakMap<object, number>();
let connectionSeq = 0;
let frameWaiters: ((at: number) => void)[] = [];

/** Resolves on the next screencast frame, or null if the page stayed static. */
const nextFrame = (ms = 5000) =>
  new Promise<number | null>((resolve) => {
    // On timeout the waiter must leave the list, or a long run keeps stale
    // resolvers around for frames that nobody waits for.
    const waiter = (at: number) => {
      clearTimeout(timer);
      resolve(at);
    };
    const timer = setTimeout(() => {
      frameWaiters = frameWaiters.filter((entry) => entry !== waiter);
      resolve(null);
    }, ms);
    frameWaiters.push(waiter);
  });


// The one transport: the JPEG frames the screencast produces are handed to a
// helper tab in the same Chromium, which re-encodes them as VP9 and returns
// chunks. The browser does the work; Bun only relays. Measured against the
// alternatives in ARCHITECTURE §2 — a full JPEG stream cost 8x the bytes, and
// ffmpeg bought 4-8 dB of quality for three frames of delay.
const VIDEO_CODEC = stream.codec;
const VIDEO_BITRATE = stream.bitrate;
let encoder: Bun.ServerWebSocket<unknown> | null = null;
// A closed helper tab would mean a silent stream, so it is reopened — but a tab
// that keeps dying must not spawn pages forever.
let reopeningEncoder = false;
let shuttingDown = false;
let recovering = false;
let reopenWindowAt = 0;
let reopenCount = 0;

/** One encoded frame on the wire: [key][send time ms][chunk]. */
function relayUnit(chunk: Uint8Array): void {
  frameBytes += chunk.length;
  frameCount += 1;
  let behind = false;
  for (const client of clients) {
    if (client.send(chunk) === 0) {
      droppedFrames += 1;
      behind = true;
    }
  }
  // A dropped chunk breaks the delta chain for that viewer, so the picture stays
  // broken until a keyframe. One request repairs every client at once, and the
  // debounce keeps a drop burst from asking repeatedly.
  if (behind) requestKeyframeSoon();
}

let keyframeAskedAt = 0;
/** A keyframe costs several normal frames; one request per 500 ms is enough. */
function requestKeyframeSoon(): void {
  const now = Date.now();
  if (now - keyframeAskedAt < 500) return;
  keyframeAskedAt = now;
  requestKeyframe();
}

let lastSeedAt = 0;
/**
 * Answers a viewer that lost its decoder. Flagging the encoder's next frame is
 * not enough: a page that is not changing produces no next frame, and the viewer
 * would sit out the break until someone moved the mouse. A fresh still *is* a
 * frame, and it is encoded as the keyframe, so recovery does not depend on the
 * CRM doing something.
 */
function reseedForViewer(): void {
  const now = Date.now();
  if (now - lastSeedAt < 300) return;
  lastSeedAt = now;
  void seedEncoder();
}

/** The helper tab inside the CRM browser that turns frames into a video stream. */
async function openEncoderTab(): Promise<void> {
  if (!session) return;
  const helper = await session.context.newPage();
  await helper.goto(`http://127.0.0.1:${PORT}/encoder.html`);
  console.log("encoder tab opened");
}

/**
 * A closed helper tab means a silent stream with no error anywhere, so it is
 * reopened. The guard keeps a failing tab from spawning in a tight loop.
 */
async function reopenEncoder(): Promise<void> {
  if (shuttingDown || reopeningEncoder) return;
  const now = Date.now();
  if (now - reopenWindowAt > 60_000) {
    reopenWindowAt = now;
    reopenCount = 0;
  }
  reopenCount += 1;
  if (reopenCount > 5) {
    console.log("encoder keeps closing, giving up; restart the service");
    return;
  }
  reopeningEncoder = true;
  try {
    await openEncoderTab();
  } catch (error) {
    console.log("encoder tab could not be reopened:", (error as Error).message);
  } finally {
    reopeningEncoder = false;
  }
}

/** A new viewer cannot decode a delta frame, so it needs a fresh keyframe. */
const requestKeyframe = () => encoder?.send(JSON.stringify({ type: "keyframe" }));

/** One still image into the encoder, so a viewer sees something without motion. */
async function seedEncoder(): Promise<void> {
  if (!encoder || !appReady) return;
  // Asked first: the still has to be encoded as a key, and the next live frame is
  // then a delta against it. Sending the still first made it a delta that a
  // viewer who just connected had nothing to reference.
  requestKeyframe();
  // Full size; the helper page scales it to the stream's size.
  const shot = await requireCdp()
    .send("Page.captureScreenshot", { format: "jpeg", quality: STREAM_QUALITY })
    .catch(() => null);
  if (shot && encoder) encoder.send(withStamp(Buffer.from(shot.data, "base64")));
}

// Browser state is filled by init(), so the page is served immediately.
let page: Page | null = null;
let cdp: CDPSession | null = null;
let session: Awaited<ReturnType<typeof openSession>> | null = null;
let ready = false;
// The CRM is logged in: the only thing worth putting on screen. Frames of the
// login form are a white flash behind the intro card, not a preview.
let appReady = false;

const broadcast = (data: string) => {
  for (const ws of clients) ws.send(data);
};

// The conversation as the rail shows it. Events are kept so a viewer who
// connects mid-turn sees the lines already spoken, not a silent chat.
type EventKind = "agent" | "user" | "tool" | "error";
type Event = { at: number; kind: EventKind; text: string };
let events: Event[] = [];

// The chat lives on the page. A reload is a new visit, so nothing is replayed;
// the model's own conversation is reset too (see resetForPage), and only the
// chips still read the last lines of this session.
let generation = 0;
let turnGeneration = -1;

// One login at a time. The keep-alive watchdog runs every 20 s and a cold
// profile takes longer than that: two logins would navigate each other away and
// spin forever, which is exactly what a fresh per-visitor browser does.
let loginJob: Promise<void> | null = null;
let loggedIn = false;
/** One login at a time, and callers wait for the one already running. */
function loginOnce(): Promise<void> {
  if (loginJob) return loginJob;
  loginJob = ensureLoggedIn(requirePage())
    .then(() => {
      loggedIn = true;
    })
    .finally(() => {
      loginJob = null;
    });
  return loginJob;
}

// Speech out. Lines are sent to every viewer and the run waits for the first
// `spoken` ack, so narration and actions stay in step instead of drifting.
const speech = { id: 0, warned: false };
// The visitor can turn the agent's voice off; the words still appear in the chat.
let speechMuted = false;
const speechWaiters = new Map<number, () => void>();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Silent falls back to a readable pause: a line nobody hears still needs time.
 * The chat gets the visitor's language; the console keeps the technical reason.
 */
async function silentOnce(detail: string, key: Notice): Promise<void> {
  console.error(detail);
  if (!speech.warned) {
    speech.warned = true;
    await emit("error", notice(key));
  }
  await sleep(900);
}

async function speak(text: string): Promise<void> {
  // Dev: the line is already in the chat and nobody is listening to it here.
  if (!config.voice.tts) return;
  if (speechMuted) return; // the line is already in the chat; nothing to synth
  const { apiKey, baseUrl, model } = config.voice;
  if (!apiKey) return silentOnce("speech is off: OPENROUTER_API_KEY is not set", "speechOff");
  if (!clients.size) return; // nobody to hear it; do not spend on it

  const started = Date.now();
  let result;
  try {
    const language = currentLanguage();
    result = await synthesize(text, { apiKey, baseUrl, model, voice: language.voice, language: language.code });
  } catch (error) {
    console.error(`speech failed after ${Date.now() - started}ms: ${error instanceof Error ? error.message : String(error)}`);
    await emit("error", notice("speechFailed"));
    await sleep(600);
    return;
  }
  // A cache hit costs nothing; the day is charged in turns, not characters.
  const synthMs = Date.now() - started;

  speech.id += 1;
  const id = speech.id;
  const ack = new Promise<void>((resolve) => {
    speechWaiters.set(id, resolve);
    // A viewer that never reports playback must not stall the run.
    setTimeout(() => {
      if (speechWaiters.delete(id)) resolve();
    }, 20_000);
  });
  broadcast(JSON.stringify({ type: "speech", id, mime: result.mime, data: Buffer.from(result.audio).toString("base64") }));
  const playedFrom = Date.now();
  await ack;
  console.log(
    `speech ${result.cached ? "cache" : "api"} ${currentLanguage().code} synth ${synthMs}ms, played ${Date.now() - playedFrom}ms, ${result.audio.byteLength}B "${text.slice(0, 60)}"`,
  );
}

// Speech in. One utterance at a time, and the transcript goes into the same chat
// the typed line writes to. Transcription has no cap of its own: it is part of a
// turn, and turns are the only thing the wallet counts.
const stt = { warned: false };
/** Below this a rejected line is a knock or a stray syllable: dropped in silence. */
const UNHEARD_MS = 700;

async function noteInput(ws: Bun.ServerWebSocket<unknown>, key: Notice, detail: string): Promise<void> {
  // The viewer who just spoke gets an answer every time; the banner in the
  // shared transcript is written once.
  console.error(detail);
  tell(ws, notice(key));
  if (stt.warned) return;
  stt.warned = true;
  await emit("error", notice(key));
}

/**
 * Audio waiting for the recognizer. It used to be refused when the previous clip
 * was still being transcribed ("say it again in a moment"), so a viewer who
 * carried on talking lost the line — and it never reached the turn queue at all.
 * Now the clips wait in order and are transcribed one after another.
 */
const audioQueue: { ws: Bun.ServerWebSocket<unknown>; message: UtteranceMessage }[] = [];
let audioBusy = false;

async function handleUtterance(ws: Bun.ServerWebSocket<unknown>, message: UtteranceMessage): Promise<void> {
  const { apiKey } = config.voice;
  if (!config.voice.stt) return noteInput(ws, "sttOff", "speech recognition is off: VOICE_STT=off");
  if (!apiKey) return noteInput(ws, "agentOff", "agent off: OPENROUTER_API_KEY is not set");
  // The day's wallet covers transcription too: a fresh process used to hand out
  // 300 more requests no matter what the day had already spent.
  if (!daily.allow(dayKey())) return noteInput(ws, "sttBudget", "the day's wallet is spent: no speech input");
  if (typeof message.mime !== "string" || typeof message.data !== "string") return;
  if (message.data.length > 4_000_000) return tell(ws, notice("recordingTooLong"));

  audioQueue.push({ ws, message });
  if (audioBusy) {
    console.log(`stt queue: ${audioQueue.length} clip(s) waiting for the recognizer`);
    return;
  }
  await drainTranscriptions();
}

/**
 * Waits until nothing is being transcribed, so a step boundary never runs past
 * a sentence that is still on its way in. Bounded: a noisy microphone must not
 * stall a turn, and nothing in flight for a few seconds means there is nothing
 * to wait for.
 */
async function settleAudio(): Promise<void> {
  if (!visitorSpeaking && !audioBusy && !audioQueue.length) return;
  const started = Date.now();
  const deadline = started + 20_000;
  while ((visitorSpeaking || audioBusy || audioQueue.length > 0) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const waited = Date.now() - started;
  if (waited > 200) console.log(`step waited ${waited}ms for the visitor to finish`);
}

/** The visitor is mid-sentence right now: the page's own detector says so. */
let visitorSpeaking = false;

/** One clip at a time, in the order they were spoken. */
async function drainTranscriptions(): Promise<void> {
  if (audioBusy) return;
  audioBusy = true;
  try {
    while (audioQueue.length) {
      const next = audioQueue.shift()!;
      await transcribeUtterance(next.ws, next.message);
    }
  } finally {
    audioBusy = false;
  }
}

async function transcribeUtterance(ws: Bun.ServerWebSocket<unknown>, message: UtteranceMessage): Promise<void> {
  const { apiKey, baseUrl, sttModel, sttPrompt } = config.voice;
  if (typeof message.mime !== "string" || typeof message.data !== "string") return;
  const audio = Buffer.from(message.data, "base64");
  if (audio.byteLength < 1_500) return; // a click, not speech

  try {
    const ask = (language?: string) =>
      transcribe(audio, message.mime, { apiKey, baseUrl, model: sttModel, language, prompt: sttPrompt });
    const first = await ask(languageCode);
    let text = first.text;
    let ms = first.ms;
    let rescued = false;
    // An echo is "nothing usable here": the chosen language may be the wrong
    // hint, so one retry without it is allowed.
    const unusable = (value: string) => !looksLikeSpeech(value, sttPrompt);
    if (unusable(text)) {
      // The chosen language may simply be the wrong one for this voice, and a
      // forced hint then yields nothing at all. Without a hint the model
      // guesses well enough to rescue the turn.
      const retry = await ask(undefined);
      if (!unusable(retry.text)) {
        text = retry.text;
        ms += retry.ms;
        rescued = true;
      }
    }
    // The turn that follows is what the day pays for, not the clip.

    // How long the visitor held the floor, measured by the page.
    const saidMs = typeof message.ms === "number" ? message.ms : 0;
    /**
     * Nothing usable was heard. A knock or a stray syllable is dropped in
     * silence — no line, no cost, no chat noise — while a sentence gets an honest
     * question back. Either way the page is waiting on "transcribing…", so it is
     * told the window closed.
     */
    const unheard = async (reason: string): Promise<void> => {
      // A WebM clip must start with the EBML magic; anything else is a blob cut
      // without its header, which no decoder reads.
      const magic = audio.subarray(0, 4).toString("hex");
      console.log(
        `stt ${ms}ms ${languageCode} ignored ${saidMs}ms ${audio.byteLength}B ${first.text.length}c ${reason} magic=${magic}`,
      );
      // A rejected clip that was not obviously silent is the one case ears are
      // needed for: keep it for a listen, only when asked.
      if (process.env.STT_DUMP) {
        const file = `.data/stt-rejected-${Date.now()}.${audioFormat(message.mime) ?? "bin"}`;
        void Bun.write(file, audio).catch(() => {});
        console.log(`stt dump: ${file}`);
      }
      if (saidMs >= UNHEARD_MS) return tell(ws, notice("heardNothing"));
      ws.send(JSON.stringify({ type: "unheard" }));
    };

    if (!looksLikeSpeech(text, sttPrompt)) return await unheard("echo");
    // The words are not logged: the card promises nothing said is stored, and
    // under systemd the console is a file. A length still tells an empty
    // transcript from a wrong one.
    console.log(`stt ${ms}ms ${languageCode}${rescued ? " retry" : ""} ${audio.byteLength}B ${text.length}c`);
    // The visitor's line goes into the chat at the moment it was said, even
    // though the agent may use it a few seconds later: the row is a record of
    // the conversation, not of the turn's internal order.
    await emit("user", text);
    pendingLines.push({ text, ws, via: "speech" });
    console.log(`stt ${ms}ms ${languageCode} queued ${text.length}c${turnBusy ? " behind a turn" : ""}`);
    if (turnBusy) ws.send(JSON.stringify({ type: "queued" }));
    // A turn already running folds the line in at its next step; otherwise this
    // starts one. Transcription never waits for a turn, only for the previous
    // clip.
    void drainQueue(generation);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`stt failed: ${reason}`);
    await emit("error", notice("sttFailed"));
  }
}

async function emit(kind: EventKind, text: string): Promise<void> {
  const event = { at: Date.now(), kind, text };
  events.push(event);
  if (events.length > 200) events.shift();
  broadcast(JSON.stringify({ type: "event", ...event }));
  if (kind === "agent") {
    agentLines += 1;
    // Only an answer to a turn describes a fresh screen; the greeting is spoken
    // while the visitor has said nothing, and the openers must stay.
    if (turnBusy) void publishSuggestions();
    await speak(text);
  }
}

/** Counts the agent's answer lines, so a turn can tell whether one was said. */
let agentLines = 0;

// The conversation. One session, one draft: the gate lives here, next to the
// tools, so a save cannot be authorised by anything the model merely says.
const gate = new DraftGate();
// The visitor picks the language; nothing guesses it from the audio. Until a
// page chooses, the configured default applies.
let languageCode = languageFor(config.voice.sttLanguage).code;
const currentLanguage = () => languageFor(languageCode);
/** The demo's own words in the chat, in the language the visitor chose. */
const notice = (key: Notice) => currentLanguage().notice[key];
/** A conversation whose one fixed line — the language — matches the session. */
const freshConversation = () => newConversation(systemPromptFor(currentLanguage().name));
let conversation: LlmMessage[] = freshConversation();

/** One place changes the session language: the prompt, the voice and every page. */
function applyLanguage(code: unknown): void {
  languageCode = languageFor(code).code;
  if (conversation.length) {
    conversation[0] = { role: "system", content: systemPromptFor(currentLanguage().name) };
  }
  broadcast(JSON.stringify({ type: "language", code: languageCode, openers: currentLanguage().openers }));
}
let turnBusy = false;
/** A turn is being started by `drainQueue` but has not set `turnBusy` yet. */
let turnClaim = false;
/** How the line being answered arrived: a typed line is never "inaudible". */
let currentLineVia: "speech" | "text" = "text";
/** The line being answered carried an explicit save order ("и сохрани"). */
let currentLineOrdersSave = false;
/**
 * Lines the visitor said while a turn was running, in the order they were said.
 * A turn folds them in at its next step boundary; anything it could not reach
 * becomes the next turn, so nothing is dropped and nothing interrupts.
 */
const pendingLines: { text: string; ws: Bun.ServerWebSocket<unknown>; via: "speech" | "text" }[] = [];
const llm: Llm | null = config.voice.apiKey
  ? openRouterLlm({ apiKey: config.voice.apiKey, baseUrl: config.voice.baseUrl, model: config.voice.agentModel })
  : null;

// Wallet guards and one driver per browser. The daily count is written to disk,
// because a restart must not hand the public page a fresh budget.
const budget = new TurnWindow(config.voice.turnsPerMinute);
const lease = new DriverLease(120_000);
const daily = new DailyCounter(config.voice.dailyTurns);
// One file per demo instance when the supervisor runs several: a shared file
// would have five processes overwriting each other's counters.
const USAGE_FILE = process.env.VOICE_USAGE_FILE ?? ".data/usage.json";
// Proves a socket comes from the supervisor, not from a page: the proxy has no
// Origin header, and the instance binds loopback only.
const DEMO_TOKEN = process.env.DEMO_TOKEN ?? "";

const VENDOR_VAD = VAD_FILES;
const dayKey = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

async function loadUsage(): Promise<void> {
  const file = Bun.file(USAGE_FILE);
  if (!(await file.exists())) return;
  const saved = (await file.json().catch(() => null)) as
    | { turns?: { day?: string; used?: number }; day?: string; used?: number }
    | null;
  // The first version wrote a bare {day, used}: those are turns. A file that
  // still carries a character counter is read for its turns and nothing else.
  const turns = saved?.turns ?? saved;
  if (turns?.day && typeof turns.used === "number") daily.restore(turns.day, turns.used, dayKey());
}

const saveUsage = () => {
  const state = { turns: daily.serialize() };
  void Bun.write(USAGE_FILE, JSON.stringify(state)).catch(() => {});
};

/** A refusal goes to the viewer who asked, not into the shared transcript. */
const tell = (ws: Bun.ServerWebSocket<unknown>, text: string): void => {
  ws.send(JSON.stringify({ type: "event", at: Date.now(), kind: "error", text }));
};

const JSON_RESULT = (value: unknown) => JSON.stringify(value);

// The session has a beginning and an end; the greeting is deterministic so the
// first impression costs one TTS call, not a model turn.
type SessionState = "intro" | "live" | "ended";
let sessionState: SessionState = "intro";
/** Last turn or start, so an abandoned open tab still has a hard cap. */
let lastActiveAt = Date.now();

// End is a local event. The CRM is a shared public demo that resets on its own
// schedule: what a visitor created or removed there is theirs to leave behind,
// and cleaning it up would undo somebody else's demo as well.

/** Start or restart: a fresh conversation, and the agent speaks first. */
async function startSession(): Promise<void> {
  if (sessionState === "live") return;
  // The day is over. Say it once, here, instead of starting a demo that refuses
  // every line as if it were broken.
  if (!daily.allow(dayKey())) {
    // The card goes back to its "start again" face first: the page clears the
    // feed on every boundary, and the line must land after that, not before it.
    sessionState = "ended";
    broadcast(JSON.stringify({ type: "session", state: sessionState }));
    await emit("error", notice("voiceBudget"));
    return;
  }
  // The waits below can outlive this visit: a reload or a recycled engine bumps
  // `generation` meanwhile, and a greeting meant for the old page must neither
  // start the new one nor speak into it.
  const gen = generation;
  // The greeting must not be spoken into a login page: the engine reports ready
  // before the CRM session exists (that is what keeps the card alive while it
  // loads), so Start is where the wait belongs.
  await loginOnce().catch(() => {});
  if (gen !== generation) return;
  // A demo always begins at Home, whatever the previous page left open.
  await goHome();
  if (gen !== generation) return;
  generation += 1;
  lastActiveAt = Date.now();
  // A new demo speaks: a muted voice left over from the last one would look
  // like a broken greeting.
  speechMuted = false;
  suggestSerial += 1;
  broadcast(JSON.stringify({ type: "mute", on: false }));
  gate.close();
  conversation = freshConversation();
  events = [];
  sessionState = "live";
  broadcast(JSON.stringify({ type: "session", state: sessionState }));
  await emit("agent", currentLanguage().greeting);
}

/**
 * End: the demo is over locally, and nothing of it survives into the next
 * start. The CRM is deliberately untouched — no deletes, no navigation — because
 * it is one shared public demo whose records every visitor sees.
 */
function endSession(): void {
  generation += 1;
  sessionState = "ended";
  suggestSerial += 1;
  gate.close();
  conversation = freshConversation();
  events = [];
  broadcast(JSON.stringify({ type: "session", state: sessionState }));
  // Back to the start of the app, not a change to it: the next visitor's page
  // opens where a new demo begins.
  void goHome();
}

/**
 * A page was loaded (not a socket reconnect): the chat, the agent's context and
 * the draft are gone, the session is back at the intro, and the app is Home.
 * Anything still running from the previous page is invalidated by `generation`.
 */
function resetForPage(): void {
  generation += 1;
  sessionState = "intro";
  // The engine's clock belongs to the visit, not to the process: a handed-over
  // engine must not look idle since the previous visitor's last turn.
  lastActiveAt = Date.now();
  suggestSerial += 1;
  gate.close();
  conversation = freshConversation();
  events = [];
  turnBusy = false;
  speechMuted = false;
  broadcast(JSON.stringify({ type: "mute", on: false }));
  broadcast(JSON.stringify({ type: "turn", busy: false }));
  broadcast(JSON.stringify({ type: "suggest", chips: [] }));
  broadcast(JSON.stringify({ type: "session", state: sessionState }));
  void goHome();
}

/** The app's own Home, reached without reloading the whole CRM. */
async function goHome(): Promise<void> {
  if (!ready || !session) return;
  // Already there: a route change would repaint the dashboard for nothing.
  // The hash alone is not proof — leaving a dirty form moves the hash first and
  // keeps the form (with its "leave?" prompt) on screen, which is how a visitor
  // pressed Start after a reload and still saw the previous page.
  const atHome = await session.page
    .evaluate(() => {
      if (location.hash) return false;
      const prompt = [...document.querySelectorAll(".modal.dialog-confirm")].some(
        (node) => (node as HTMLElement).offsetWidth > 0,
      );
      return !prompt && !document.querySelector(".record");
    })
    .catch(() => false);
  if (atHome) return;
  const home = await openSection(session.page, "#").catch(() => null);
  if (home && !home.ok) console.log(`home: ${home.message}`);
}

// The map is read once: it changes only when the crawler runs, and a turn must
// not pay for a file read. Without it the agent simply cannot navigate.
const site = loadSiteFile();
const siteMap = site?.sections ?? null;
// The menu's own headings: not pages, so they answer questions but never open.
const siteGroups = site?.groups ?? {};
if (siteMap) {
  console.log(`site map: ${Object.keys(siteMap).length} sections, ${Object.keys(siteGroups).length} menu headings`);
}
if (!config.voice.tts || !config.voice.stt) {
  console.log(`speech: tts ${config.voice.tts ? "on" : "off"}, stt ${config.voice.stt ? "on" : "off"}`);
}

/** Tools over the live page; every refusal is a result the model can read. */
/**
 * Turns the app's answer to a save into the tool result, in one place: submit
 * and the duplicate confirmation must agree on what saved, duplicated and
 * rejected mean.
 */
function saveResult(
  answer: SaveAnswer,
  options: { editing: boolean; name?: string; inPlace?: boolean },
): ToolOutcome {
  if (answer.outcome === "unchanged") {
    gate.close();
    return { ok: true, content: JSON_RESULT({ saved: false, unchanged: true }), log: "nothing changed, nothing saved" };
  }
  if (answer.outcome === "validation") {
    const cells = answer.messages.join(", ") || "unknown field";
    return { ok: false, content: `validation: the CRM rejected the draft: ${cells}`, log: `validation: ${cells}` };
  }
  if (answer.outcome === "duplicate") {
    gate.markDuplicate();
    return {
      ok: false,
      content: "duplicate: the CRM reports that a similar record may already exist",
      log: "CRM duplicate prompt",
    };
  }

  const id = /\/view\/([A-Za-z0-9]+)/.exec(answer.url)?.[1];
  if (!id) {
    // A form that is not a record (Preferences, Administration, any settings
    // page) saves in place and opens no record; that is success, not a failure.
    if (!options.inPlace) return { ok: false, content: `no-record: save did not open a record (still at ${answer.url})` };
    gate.applied(answer.url);
    return {
      ok: true,
      content: JSON_RESULT({
        saved: true,
        page: answer.url,
        note: "the change was applied in place; read the page again to confirm the value",
      }),
      log: "applied the change",
    };
  }
  gate.saved(id, answer.url);
  // The chat says what was saved, not its id: "saved Anna Weber", and for a
  // nameless draft "saved a contact".
  const kind = (/\/([A-Za-z]+)\/view\//.exec(answer.url)?.[1] ?? "record").toLowerCase();
  // An edit draft holds one changed field, not a name; the saved record's own
  // fields are the honest source there.
  const name = options.name || recordName(gate.fields);
  const log = name ? `saved ${name}` : `saved a ${kind}`;
  return { ok: true, content: JSON_RESULT({ saved: true, id, url: answer.url }), log };
}

/**
 * Saves the open form. `submit` and a `click` on its Save button both end up
 * here, so the gate, the in-place rule and the report can never disagree.
 */
async function pressSave(actionId: string): Promise<ToolOutcome> {
  if (!page) return { ok: false, content: "the browser is still starting", log: "the browser is still starting", as: "error" };
  // A form that is not a record applies the change its own Save commits;
  // asking "save?" there is asking the visitor to repeat their own instruction.
  // A record — a /create or /view/ route, or anything inside an open dialog —
  // keeps the explicit yes.
  const inPlace =
    (await page.locator(".modal:visible").count()) === 0 && !/\/(?:create|view)(?:\/|$)/.test(page.url());
  if (!gate.canSave() && !inPlace) {
    // "Измени телефон и сохрани" is one instruction: the order is the yes, and
    // typing the new value must not cancel it — a confirmation is tied to a
    // revision, and every field typed starts a new one. Asking again here is
    // exactly the "but I said save" the visitor complained about.
    if (currentLineOrdersSave) gate.confirm();
    if (!gate.canSave()) {
      return {
        ok: false,
        content: "refused: the user has not confirmed this exact draft. Ask for an explicit yes.",
        log: "save refused: no confirmation for this revision",
      };
    }
  }
  // An edit form keeps the record's `/view/` route; a create form sits on
  // `/create`. That is enough to tell a saved edit from a new record.
  const editing = /\/view\/[A-Za-z0-9]+/.test(page.url());
  const result = await submitAction(page, actionId, { confirmed: true });
  const saved = result.ok ? await readScreen(page).catch(() => null) : null;
  const savedName = saved ? recordName(Object.fromEntries(saved.fields.map((field) => [field.name, field.value]))) : "";
  if (!result.ok) {
    const broken = result.code === "page-error";
    return {
      ok: false,
      content: `${result.code}: ${result.message}`,
      log: result.message,
      ...(broken ? { as: "error" as const } : {}),
    };
  }
  return saveResult(result.value, { editing, name: savedName, inPlace });
}

async function runTool(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    // A page reload supersedes the turn that was running: its tools must not
    // touch the fresh page.
    if (turnGeneration !== generation) {
      return { ok: false, content: "this turn was replaced by a page reload; nothing was done", log: "stale turn refused" };
    }
    if (!ready || !session) {
      return { ok: false, content: "the browser is still starting", log: "the browser is still starting", as: "error" };
    }
    const page = session.page;

    switch (name) {
      case "inaudible": {
        if (currentLineVia === "text") {
          // The visitor typed this line: it is exactly what they wrote, so it
          // cannot be a misheard sentence. Answer it.
          return {
            ok: false,
            content: "this line was typed, not heard — it is exactly what the visitor wrote; answer it",
            log: "",
          };
        }
        // The transcript stays exactly as it was heard — the visitor's row is
        // their own speech, even when it came back as noise. What goes in the log
        // is the judgment: nothing intelligible. The answer asks for the line
        // again without repeating it.
        console.log("inaudible: the line made no sense to the model");
        return {
          ok: true,
          content:
            "the line was not intelligible; say in one short sentence that you did not catch it and ask them to repeat, without repeating any of its words",
          log: "heard nothing intelligible",
        };
      }
      case "navigate": {
        if (!siteMap) {
          return { ok: false, content: "no site map: run `bun run crawl` first", log: "no site map", as: "error" };
        }
        const asked = typeof args.section === "string" ? args.section.trim() : "";
        // "the contacts page" is how a person says it; the words are matched
        // when no label fits, and an ambiguous phrase is refused, not guessed.
        const found = asked ? resolveSection(siteMap, asked) : null;
        if (!found) {
          return {
            ok: false,
            content: asked
              ? `unknown section "${asked}". Known sections and menu headings: ${navLabels(siteMap, siteGroups).join(", ")}`
              : "navigate needs a section name",
            // An empty call is a model slip, not something the visitor did:
            // "unknown section """ in the chat reads like a broken demo.
            log: asked ? `unknown section "${asked}"` : "",
          };
        }
        const opened = await openSection(page, found.section.route);
        if (!opened.ok) {
          return { ok: false, content: `${opened.code}: ${opened.message}`, log: opened.message, as: "error" };
        }
        // Moving away leaves whatever draft was on screen behind; say so instead
        // of pretending it is still there. The app asks first when the form has
        // unsaved edits — `openSection` answered that question, and its own word
        // is stronger evidence than the gate's guess.
        const dropped = gate.snapshot().open;
        if (dropped) gate.close();
        const leftForm = opened.value.droppedDraft;
        return {
          ok: true,
          content: JSON_RESULT({
            section: found.section.label,
            about: found.section.what ?? null,
            draftDropped: dropped || leftForm,
          }),
          log: `opened ${found.section.label}${leftForm ? " (left the unsaved form)" : dropped ? " (draft dropped)" : ""}`,
        };
      }
      case "readPage": {
        const read = await readScreen(page);
        // The map names the section and says what it is for; the DOM says what
        // is on it. Both go to the model, and neither is guessed.
        const section = (siteMap && sectionForRoute(siteMap, read.route))?.section ?? null;
        return {
          ok: true,
          content: JSON_RESULT({
            section: section?.label ?? null,
            about: section?.what ?? null,
            ...read,
            canSave: gate.canSave(),
          }),
          log: `read ${section?.label ?? read.route}`,
        };
      }
      case "type": {
        const fieldId = typeof args.fieldId === "string" ? args.fieldId : "";
        const value = typeof args.value === "string" ? args.value : "";
        const result = await typeInto(page, fieldId, value);
        if (!result.ok) {
          const broken = result.code === "page-error";
          return {
            ok: false,
            content: `${result.code}: ${result.message}`,
            log: result.message,
            ...(broken ? { as: "error" as const } : {}),
          };
        }
        // Typing into a form starts (or revises) the draft, so any earlier "yes"
        // is void. Typing into a search box is not a draft and must not touch it.
        if (result.value.onForm) {
          if (!gate.open) gate.startDraft();
          gate.set(result.value.field, result.value.value);
        }
        return {
          ok: true,
          content: JSON_RESULT({ field: result.value.field, value: result.value.value }),
          log: `${result.value.field} = ${result.value.value}`,
        };
      }
      case "click": {
        const actionId = typeof args.actionId === "string" ? args.actionId : "";
        if (gate.duplicateOpen) {
          const open = await readScreen(page);
          const action = open.actions.find((candidate) => candidate.id === actionId);
          if (action?.where === "dialog" && action.role !== "cancel") {
            return {
              ok: false,
              content: "refused: creating a duplicate needs an explicit yes; ask the user, then call confirmDuplicate.",
              log: "duplicate click refused",
            };
          }
        }
        // Pressing Save is saving: sending the model back for a second tool call
        // only cost a step and made the demo look hesitant. The gate below is
        // the same one `submit` uses, so nothing is bypassed.
        const look = await readScreen(page).catch(() => null);
        if (look?.actions.find((action) => action.id === actionId)?.role === "submit") return pressSave(actionId);
        const result = await clickAction(page, actionId);
        if (!result.ok) {
          const broken = result.code === "page-error";
          return {
            ok: false,
            content: `${result.code}: ${result.message}`,
            log: result.message,
            ...(broken ? { as: "error" as const } : {}),
          };
        }
        const { label, role, where } = result.value;
        if (where === "row") {
          // Another record is a different question; an earlier delete yes is void.
          gate.clearDelete();
          return {
            ok: true,
            content: JSON_RESULT({ opened: label, url: page.url() }),
            log: `opened ${label}`,
          };
        }
        if (gate.duplicateOpen) {
          if (where === "dialog" && role === "cancel") gate.dismissDuplicate();
          else if (where === "dialog" && role !== "cancel") {
            return {
              ok: false,
              content: "refused: creating a duplicate needs an explicit yes; ask the user, then call confirmDuplicate.",
              log: "duplicate click refused",
            };
          }
        } else if (role === "cancel" && where === "record") {
          // Leaving the form by its own Cancel ends the draft.
          gate.close();
        }
        return { ok: true, content: JSON_RESULT({ clicked: label }), log: `clicked ${label}` };
      }
      case "submit":
        return pressSave(typeof args.actionId === "string" ? args.actionId : "");
      case "highlight": {
        if (!config.crm.pointer) {
          return { ok: false, content: "highlighting is not available in this build", log: "highlight is off" };
        }
        const result = await highlightOnScreen(page, typeof args.target === "string" ? args.target : "");
        if (!result.ok) {
          return {
            ok: false,
            content: `${result.code}: ${result.message}`,
            log: result.message,
            ...(result.code === "page-error" ? { as: "error" as const } : {}),
          };
        }
        return {
          ok: true,
          content: JSON_RESULT({ highlighted: result.value.label }),
          log: `highlighted ${result.value.label}`,
        };
      }
      case "lookupSection": {
        if (!siteMap) {
          return { ok: false, content: "no site map: run `bun run crawl` first", log: "no site map", as: "error" };
        }
        const asked = typeof args.name === "string" ? args.name : "";
        const exact = findSection(siteMap, asked);
        // A page wins over a heading; then a heading, which has no page and is
        // answered by naming the sections under it.
        const group = exact ? null : findGroup(siteGroups, asked);
        if (group) {
          const sections = sectionsInGroup(siteGroups, siteMap, group.label);
          return {
            ok: true,
            content: JSON_RESULT({
              found: true,
              group: group.label,
              parent: group.parent ?? null,
              sections: sections.map((section) => ({ name: section.label, about: section.what ?? null })),
            }),
            log: `looked up the ${group.label} group: ${sections.length} sections`,
          };
        }
        const matches = exact ? [exact] : searchSections(siteMap, asked);
        if (!matches.length) {
          return {
            ok: true,
            content: JSON_RESULT({
              found: false,
              sections: navLabels(siteMap, siteGroups),
              groups: Object.keys(siteGroups),
            }),
            log: `no section matches "${asked}"`,
          };
        }
        return {
          ok: true,
          content: JSON_RESULT({
            found: true,
            sections: matches.map(({ key, section }) => ({
              name: section.label,
              about: section.what ?? null,
              ...(groupFor(siteGroups, key) ? { group: groupFor(siteGroups, key) } : {}),
            })),
          }),
          log: `looked up ${matches.map(({ section }) => section.label).join(", ")}`,
        };
      }
      case "searchList": {
        const query = typeof args.query === "string" ? args.query : "";
        const found = await searchList(page, query);
        if (!found.ok) {
          const broken = found.code === "page-error";
          return { ok: false, content: `${found.code}: ${found.message}`, log: found.message, ...(broken ? { as: "error" as const } : {}) };
        }
        const section = (siteMap && sectionForRoute(siteMap, found.value.route))?.section ?? null;
        return {
          ok: true,
          content: JSON_RESULT({ query, section: section?.label ?? null, ...found.value }),
          log: `searched ${section?.label ?? found.value.route} for "${query}"`,
        };
      }
      case "confirmDuplicate": {
        if (!gate.canConfirmDuplicate()) {
          return {
            ok: false,
            content: "refused: the user has not agreed to create a duplicate.",
            log: "duplicate refused: no consent",
          };
        }
        const editing = /\/view\/[A-Za-z0-9]+/.test(page.url());
        const result = await confirmDialog(page);
        const saved = result.ok ? await readScreen(page).catch(() => null) : null;
        const savedName = saved ? recordName(Object.fromEntries(saved.fields.map((field) => [field.name, field.value]))) : "";
        if (!result.ok) {
          const broken = result.code === "page-error";
          return {
            ok: false,
            content: `${result.code}: ${result.message}`,
            log: result.message,
            ...(broken ? { as: "error" as const } : {}),
          };
        }
        return saveResult(result.value, { editing, name: savedName });
      }
      case "remove": {
        const url = page.url();
        const id = /\/view\/([A-Za-z0-9]+)/.exec(url)?.[1];
        if (!id) return { ok: false, content: "nothing is open to remove; open the record first" };
        if (!gate.canDelete(id)) {
          return {
            ok: false,
            content: "refused: the user has not confirmed deleting this record. Ask, and call remove only after a yes.",
            log: "remove refused: no confirmation",
          };
        }

        const result = await removeRecord(page, id, url);
        gate.clearDelete();
        if (!result.ok) {
          const broken = result.code === "page-error";
          return {
            ok: false,
            content: `${result.code}: ${result.message}`,
            log: result.message,
            ...(broken ? { as: "error" as const } : {}),
          };
        }
        return {
          ok: true,
          content: JSON_RESULT({ removed: true, id }),
          log: `removed ${result.value.label || "the record"}; it is gone from the list`,
        };
      }
      case "verify": {
        const id = gate.savedId;
        const url = gate.savedUrl;
        if (!url) return { ok: false, content: "nothing has been saved in this conversation" };
        if (!id) {
          // A form that saves in place has no record to reopen: the honest check
          // is the page it applied to, read as it is now.
          const read = await readScreen(page);
          const shown = read.fields.flatMap((field) => [field.name, field.value]).map((cell) => cell.toLowerCase());
          const checks = Object.entries(gate.fields)
            .filter(([, value]) => value.trim())
            .map(([field, value]) => ({
              field,
              expected: value,
              shown: shown.some((cell) => cell.includes(value.trim().toLowerCase())),
            }));
          const missing = checks.filter((check) => !check.shown).map((check) => check.expected);
          return {
            ok: true,
            content: JSON_RESULT({
              applied: true,
              page: read.route,
              checks,
              missing,
              ok: missing.length === 0,
              // A settings page keeps its values on tabs; a missing value is
              // often one tab away, not a failed save.
              ...(missing.length ? { note: "if a value is not on this tab, open its tab and read again" } : {}),
            }),
            log: missing.length
              ? `read ${read.route} after the change, not shown: ${missing.join(", ")}`
              : `read ${read.route} after the change, ${checks.length} value(s) shown`,
          };
        }

        const report = await verifySaved(page, url, id, gate.fields);
        const missing = report.checks.filter((check) => !check.shown).map((check) => check.expected);
        const name = recordName(gate.fields) || "the record";
        return {
          ok: true,
          content: JSON_RESULT({ ...report, missing }),
          log: report.ok
            ? `reopened ${name}, all ${report.checks.length} values shown`
            : `reopened ${name}, not shown: ${missing.join(", ")}`,
        };
      }
      default:
        return { ok: false, content: `unknown tool "${name}"` };
  }
}

/**
 * Every call is logged with its arguments, outcome and duration: the chat shows
 * what happened, but only the console says why a turn spent eight seconds on
 * one screen.
 */
const toolbox: Toolbox = {
  async run(name, args) {
    // A page-level tool cannot work on a signed-out app, and an expired session
    // would otherwise cost a 20-second timeout on every navigation. `inaudible`
    // and the section lookup never touch the page.
    if (name !== "inaudible" && name !== "lookupSection" && session) {
      const alive = await ensureSession(session.page).catch(() => false);
      if (!alive) {
        return {
          ok: false,
          content: "the CRM signed out and could not sign in again; ask the visitor to try again in a moment",
          log: "CRM is signed out",
          as: "error",
        };
      }
    }
    const started = Date.now();
    const outcome = await runTool(name, args);
    const brief = Object.entries(args)
      .map(([key, value]) => `${key}=${typeof value === "string" ? value.slice(0, 40) : JSON.stringify(value)}`)
      .join(" ");
    const took = Date.now() - started;
    console.log(
      `tool ${name}${brief ? ` ${brief}` : ""} ${outcome.ok ? "ok" : "fail"} ${took}ms${outcome.log ? ` "${outcome.log.slice(0, 90)}"` : ""}`,
    );
    return outcome;
  },
};

// Suggestions describe the screen after a turn; a newer turn or End makes an
// older request stale, so each one carries a serial.
let suggestSerial = 0;

/** Asks the small model for three next lines and sends them to every viewer. */
async function publishSuggestions(): Promise<void> {
  const { apiKey, baseUrl, suggestModel } = config.voice;
  if (!apiKey || !ready || !session || sessionState !== "live") return;
  const serial = ++suggestSerial;
  const started = Date.now();
  try {
    const screen = await readScreen(session.page);
    const lastLine = (kind: EventKind) => [...events].reverse().find((event) => event.kind === kind)?.text ?? "";
    const known = siteMap ? sectionForRoute(siteMap, screen.route) : null;
    const chips = await suggestChips(
      {
        screen,
        section: known?.section.label ?? "",
        exchange: { user: lastLine("user"), agent: lastLine("agent") },
        language: currentLanguage().name,
      },
      { apiKey, baseUrl, model: suggestModel },
    );
    if (serial !== suggestSerial || sessionState !== "live") return;
    // An empty list clears the strip: chips from the previous screen would
    // describe a page the visitor is no longer on.
    broadcast(JSON.stringify({ type: "suggest", chips }));
    console.log(
      chips.length
        ? `suggest ${Date.now() - started}ms ${chips.length} chips "${chips[0]}"`
        : `suggest ${Date.now() - started}ms: nothing usable for ${screen.kind} ${screen.route}`,
    );
  } catch (error) {
    // Stale chips are worse than none: they would describe the screen the
    // visitor just left. Clearing is the honest answer to a failed call.
    console.log(`suggest failed: ${error instanceof Error ? error.message : String(error)}`);
    if (serial === suggestSerial && sessionState === "live") broadcast(JSON.stringify({ type: "suggest", chips: [] }));
  }
}

/** One spoken or typed user line: transcript, gate, then the model loop. */
async function handleUserTurn(
  ws: Bun.ServerWebSocket<unknown>,
  text: string,
  shown = false,
  midTurn = false,
  via: "speech" | "text" = "text",
): Promise<void> {
  currentLineVia = via;
  currentLineOrdersSave = isSaveOrder(text.trim());
  const clean = text.trim().slice(0, 500);
  if (!clean) return;
  if (sessionState !== "live") return tell(ws, notice("notRunning"));

  const id = connectionIds.get(ws);
  if (id === undefined) return;
  const now = Date.now();
  const holder = lease.holder(now);
  if (holder !== null && holder !== id) return tell(ws, notice("anotherVisitor"));

  // A line typed or said while a turn is running is not refused: it joins the
  // same queue as speech and stops the turn at its next step. Typing and
  // speaking behave the same, which is also how the queue is tested.
  if (turnBusy) {
    if (!shown) await emit("user", clean);
    pendingLines.push({ text: clean, ws, via: "text" });
    console.log(`turn queued ${clean.length}c behind a running turn`);
    ws.send(JSON.stringify({ type: "queued" }));
    return;
  }

  // The line is shown even when the turn is refused: a chat that silently
  // swallows what was said reads as broken. A line that arrived during a turn
  // was already shown when it was heard.
  if (!shown) await emit("user", clean);

  if (!llm) return tell(ws, notice("agentOff"));
  if (!daily.allow(dayKey(now))) return tell(ws, notice("voiceBudget"));
  if (!budget.allow(now)) return tell(ws, notice("tooManyTurns"));

  lease.claim(id, now);

  turnBusy = true;
  const gen = generation;
  turnGeneration = gen;
  lastActiveAt = Date.now();
  const started = Date.now();
  const agentLinesBefore = agentLines;
  broadcast(JSON.stringify({ type: "turn", busy: true }));
  try {
    // The gate decides whether a yes counts; the model only decides what to do.
    if (isYes(clean) || (gate.open && isSaveOrder(clean))) {
      // One yes answers one question. If a draft is open, this yes is about
      // saving it — arming deletion from it would let a single "yes" also
      // authorise removing the record underneath.
      const aboutDraft = gate.open;
      gate.confirm();
      // A yes with no draft open, while a record is on screen, is the only thing
      // that authorises deleting that record; another record or a navigation
      // voids it.
      const recordId = session ? /\/view\/([A-Za-z0-9]+)/.exec(session.page.url())?.[1] : undefined;
      if (!aboutDraft && recordId) gate.armDelete(recordId);
    } else if (isNo(clean)) gate.withdraw();
    // The model mirrors the language of the line it is answering, so the
    // chosen language is repeated on every turn, next to the line itself. The
    // visitor still sees their own words: this is the prompt, not the chat.
    const summary = await runTurn({
      llm,
      toolbox,
      messages: conversation,
      text: `${clean}\n\n(Answer in ${currentLanguage().name} only, even if this line is in another language.${
        midTurn
          ? " This line was said while you were working: the steps you already ran are in the conversation, so build on them and do not repeat finished work. If the earlier request is unfinished, finish it or ask the visitor whether to continue — never leave it half done in silence."
          : ""
      })`,
      // Lines from a turn whose page is gone are dropped instead of landing in
      // the new visit's chat.
      say: (kind, text) => (gen === generation ? emit(kind, text) : Promise.resolve()),
      // A line said during the turn stops it at the next step boundary; it then
      // runs as the next turn, with the work already done in front of the model.
      // A turn does not step past a sentence that is being recognised: the
      // words probably change what the next step should be, and doing it anyway
      // means doing it twice.
      pending: async () => {
        await settleAudio();
        return pendingLines.length > 0;
      },
    });
    daily.take(dayKey());
    saveUsage();
    console.log(
      `turn ${Date.now() - started}ms llm $${summary.cost.toFixed(5)} left today ${daily.left}`,
    );
  } catch (error) {
    await emit("error", notice("turnFailed"));
    console.error(`turn failed ${Date.now() - started}ms: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (gen === generation) {
      turnBusy = false;
      broadcast(JSON.stringify({ type: "turn", busy: false }));
      // A turn that ended without an answer line (a failure) still refreshed
      // the screen; one that spoke already asked while speaking.
      if (agentLines === agentLinesBefore) void publishSuggestions();
      // Whatever the mode did not fold into the turn still runs: a line is never
      // left in the queue because the turn answered before reaching a boundary.
      void drainQueue(gen);
    }
  }
}

/**
 * The next line said while the previous turn ran. One at a time, in the order
 * they were said; a socket that has gone is skipped rather than swallowed.
 */
async function drainQueue(gen: number): Promise<void> {
  // `turnClaim` closes the window between this function starting a turn and
  // `turnBusy` being set inside it: two transcriptions landing together must not
  // start two turns. A turn that stops at a step boundary puts its line back on
  // the queue, and the loop below picks it up — the turn's own call to this
  // function is blocked by the claim it is running under.
  if (turnBusy || turnClaim || gen !== generation) return;
  turnClaim = true;
  try {
    for (;;) {
      if (turnBusy || gen !== generation) break;
      const next = pendingLines.shift();
      if (!next) break;
      // The line runs on the socket that owns the browser, which is the one that
      // can take a turn: a line heard on a replaced socket still belongs to the
      // visitor who is driving.
      const holder = lease.holder(Date.now());
      const owner = holder === null ? undefined : [...clients].find((socket) => connectionIds.get(socket) === holder);
      const ws = owner ?? next.ws;
      if (ws.readyState !== 1) continue;
      await handleUserTurn(ws, next.text, true, true, next.via);
    }
  } finally {
    turnClaim = false;
    // A line that arrived while the claim was held must not wait for the next
    // event to be picked up.
    if (!turnBusy && pendingLines.length && gen === generation) void drainQueue(gen);
  }
}

let server: { stop: () => void };
try {
  server = Bun.serve<{ path: string; fresh?: boolean }>({
    port: PORT,
    // Loopback only: the stream shows a logged-in CRM, and a LAN socket would
    // let any other machine drive it. A tunnel (ssh -L or cloudflared) is the
    // supported way in.
    hostname: "127.0.0.1",
    async fetch(request, upgrade) {
      const { pathname } = new URL(request.url);

      // The supervisor needs to know whether the browser is up and what the
      // session is doing; both are loopback-only facts.
      if (pathname === "/__health") {
        return Response.json({
          ok: true,
          pid: process.pid,
          ready,
          loggedIn,
          state: sessionState,
          clients: clients.size,
          busy: turnBusy,
          lastActiveAt,
        });
      }

      // Hand this engine to the next visitor: the same browser, a new local
      // session. The supervisor rebinds the id and proxies the new page here.
      if (pathname === "/__reset" && request.method === "POST") {
        if (!DEMO_TOKEN || request.headers.get("x-demo-token") !== DEMO_TOKEN) {
          return new Response("forbidden", { status: 403 });
        }
        resetForPage();
        return Response.json({ ok: true, state: sessionState });
      }

      // Close the local demo before the supervisor kills this process: no CRM
      // request is made, the browser is simply about to go away.
      if (pathname === "/__end" && request.method === "POST") {
        // Always token-guarded: without a token this route is not offered at
        // all, so a stray page cannot POST a demo's records away in dev.
        if (!DEMO_TOKEN || request.headers.get("x-demo-token") !== DEMO_TOKEN) {
          return new Response("forbidden", { status: 403 });
        }
        endSession();
        return Response.json({ ok: true, state: sessionState });
      }

      if (pathname === "/ws" || pathname === "/encode") {
        // Any open page could otherwise connect to this socket and act as the
        // user. The supervisor's proxy has no Origin; it carries the token.
        const origin = request.headers.get("origin") ?? "";
        const host = request.headers.get("host") ?? "";
        const token = new URL(request.url).searchParams.get("token");
        const sameSite = origin === `http://${host}` || origin === `https://${host}`;
        const proxied = Boolean(DEMO_TOKEN) && token === DEMO_TOKEN;
        if (!sameSite && !proxied && !ALLOWED_ORIGINS.has(origin)) {
          return new Response("forbidden", { status: 403 });
        }
        if (
          upgrade.upgrade(request, {
            data: { path: pathname, fresh: new URL(request.url).searchParams.get("fresh") === "1" },
          })
        ) {
          return;
        }
        return new Response("websocket upgrade failed", { status: 400 });
      }

      if (pathname === "/encoder.html") {
        const helper = Bun.file(`${import.meta.dir}/public/encoder.html`);
        return new Response(helper, { headers: { "content-type": "text/html; charset=utf-8" } });
      }

      // The technical notes a reviewer is asked for. Never cached: a stale copy
      // is a document that contradicts the build it describes.
      if (pathname === "/notes.pdf") {
        const notes = Bun.file(`${import.meta.dir}/public/notes.pdf`);
        if (!(await notes.exists())) return new Response("not found", { status: 404 });
        return new Response(notes, {
          headers: { "content-type": "application/pdf", "cache-control": "no-store" },
        });
      }

      if (pathname.startsWith("/vendor/vad/")) {
        const entry = VENDOR_VAD[pathname.slice("/vendor/vad/".length)];
        if (!entry) return new Response("not found", { status: 404 });
        const vendored = Bun.file(`${import.meta.dir}/../../node_modules/${entry.file}`);
        if (!(await vendored.exists())) return new Response("not found", { status: 404 });
        return new Response(vendored, {
          headers: { "content-type": entry.type, "cache-control": "public, max-age=86400" },
        });
      }

      if (pathname.startsWith("/assets/")) {
        // Fonts, served from this repo: a review must not depend on a font
        // service answering. Flat names with one known extension, so a crafted
        // path cannot climb out of public/.
        const name = pathname.slice("/assets/".length);
        if (!/^[a-z0-9][a-z0-9-]*\.woff2$/.test(name)) return new Response("not found", { status: 404 });
        const font = Bun.file(`${import.meta.dir}/public/assets/${name}`);
        if (!(await font.exists())) return new Response("not found", { status: 404 });
        return new Response(font, {
          headers: { "content-type": "font/woff2", "cache-control": "public, max-age=86400" },
        });
      }
      // Never cached: a stale page is a demo that behaves like last week's
      // build, which reads as a broken demo rather than a cached one.
      const page = await indexHtml();
      return new Response(page, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    },
    websocket: {
      // Dropping bounds the queue, it does not repair anything: chunks are
      // deltas, so a dropped one corrupts that viewer until a keyframe, which
      // relayUnit requests. Bun's default limit is 16 MB — about 2 s of stale
      // picture queued ahead of the newest frame.
      backpressureLimit: 512 * 1024,
      open(ws) {
        if (ws.data?.path === "/encode") {
          encoder = ws;
          console.log("encoder page connected");
          ws.send(
            JSON.stringify({
              type: "config",
              codec: VIDEO_CODEC,
              bitrate: VIDEO_BITRATE,
              width: STREAM_WIDTH,
              height: STREAM_HEIGHT,
            }),
          );
          broadcast(JSON.stringify({ type: "video", codec: VIDEO_CODEC }));
          // A viewer that connected while the helper was still starting is
          // waiting for a keyframe; the encoder being up is not enough.
          void seedEncoder();
          return;
        }
        clients.add(ws);
        connectionSeq += 1;
        connectionIds.set(ws, connectionSeq);
        // A fresh page load starts a new visit; a reconnect keeps the session
        // and the chat already on screen.
        if (ws.data?.fresh) resetForPage();
        ws.send(
          JSON.stringify({
            type: "hello",
            viewport: VIEWPORT,
            ready,
            // The page enables the mic from this: no key or no recognition means
            // no microphone, rather than a button that answers with refusals.
            voice: Boolean(config.voice.apiKey) && config.voice.stt,
            busy: turnBusy,
            session: sessionState,
            muted: speechMuted,
            language: languageCode,
            languages: LANGUAGES.map(({ code, label, ui }) => ({ code, label, ui })),
            openers: currentLanguage().openers,
          }),
        );
        // Told before any chunk arrives: the decoder has to exist first.
        ws.send(JSON.stringify({ type: "video", codec: VIDEO_CODEC }));
        // The helper tab may still be starting. A technical line about it is
        // ours to read, not the visitor's: the pill already says "waiting for
        // browser" in their language until the first frame.
        if (!encoder) {
          setTimeout(() => {
            if (encoder) return;
            console.log("encoder tab still missing 15s after a viewer connected");
          }, 15_000);
        }
        // A static page emits no screencast frames, so a new viewer would wait
        // for movement; seed one still image and let the encoder key on it.
        if (ready) void seedEncoder();
      },
      message(ws, raw) {
        if (ws === encoder) {
          // Binary = [1 byte flags][8-byte send time][chunk]; text = control.
          if (typeof raw === "string") {
            let control: { type?: string };
            try {
              control = JSON.parse(raw);
            } catch {
              return;
            }
            if (ready && control.type === "ready") requestKeyframe();
            return;
          }
          const chunk = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer);
          relayUnit(chunk);
          return;
        }
        let message:
          | MouseMessage
          | KeyMessage
          | HighlightMessage
          | PingMessage
          | KeyframeMessage
          | SpokenMessage
          | UtteranceMessage
          | TextMessage
          | StartMessage
          | EndMessage
          | MuteMessage
          | LanguageMessage
          | SpeakingMessage;
        try {
          message = JSON.parse(String(raw));
        } catch {
          return;
        }

        // The session boundary comes before anything else: Start opens a fresh
        // demo, End closes it, and neither depends on the browser being ready.
        if (message.type === "start") {
          void startSession();
          return;
        }

        if (message.type === "end") {
          endSession();
          return;
        }

        if (message.type === "mute") {
          speechMuted = Boolean(message.on);
          broadcast(JSON.stringify({ type: "mute", on: speechMuted }));
          return;
        }

        // A language change applies to the session, including the instruction
        // the model already carries: the next reply is written in the new one.
        if (message.type === "language") {
          applyLanguage(message.code);
          return;
        }

        if (message.type === "speaking") {
          // The dots the visitor sees mean "we are listening": the turn must not
          // take another step until the words arrive.
          visitorSpeaking = message.on === true;
          return;
        }

        if (message.type === "utterance") {
          void handleUtterance(ws, message);
          return;
        }

        if (message.type === "text") {
          const text = typeof message.text === "string" ? message.text.trim().slice(0, 500) : "";
          if (text) void handleUserTurn(ws, text);
          return;
        }

        if (!ready) return;

        if (message.type === "keyframe") {
          // The viewer lost its decoder and needs a fresh starting point.
          ws.send(JSON.stringify({ type: "video", codec: VIDEO_CODEC }));
          reseedForViewer();
          return;
        }

        if (message.type === "spoken") {
          // The viewer finished a line; the run may continue.
          const resolve = speechWaiters.get(message.id);
          if (resolve) {
            speechWaiters.delete(message.id);
            resolve();
          }
          return;
        }

        if (message.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", t: message.t, now: Date.now() }));
          return;
        }

        if (message.type === "mouse") {
          // Leaving the picture is not a point on it: handled before the
          // coordinate check, which used to drop it and keep the frame stuck.
          if (message.action === "leave") {
            enqueue({ coalesce: false, run: () => clearHover() });
            return;
          }
          // Everything here comes from a browser socket: coerce before use.
          const finite = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
          const rawX = finite(message.x);
          const rawY = finite(message.y);
          if (rawX === null || rawY === null) return;
          message.x = rawX;
          message.y = rawY;
          message.dx = finite(message.dx) ?? 0;
          message.dy = finite(message.dy) ?? 0;

          if (message.action === "wheel") {
            // A trackpad reports pixels and passes through untouched; a line-based
            // wheel is converted with the scroller's own line height, not a guess.
            // 0 = pixels (pass through), 1 = lines, 2 = pages. Anything else is
            // treated as pixels rather than guessed at.
            const mode = message.mode ?? 0;
            const scale = scaleForMode(mode);
            if (mode === 1 || mode === 2) void refreshLineHeight(message.x, message.y);
            queueWheel(message.x, message.y, (message.dy ?? 0) * scale, (message.dx ?? 0) * scale);
          } else {
            enqueue({ coalesce: message.action === "move", run: () => applyMouse(message) });
          }
        } else if (message.type === "key") {
          enqueue({ coalesce: false, run: () => applyKey(message) });
        } else if (message.type === "highlight") {
          enqueue({ coalesce: false, run: () => highlight(message.name) });
        }
      },
      close(ws) {
        if (ws === encoder) {
          encoder = null;
          if (recovering) console.log("encoder tab went down with the browser");
          else {
            console.log("encoder page closed, reopening");
            void reopenEncoder();
          }
        }
        clients.delete(ws);
        const id = connectionIds.get(ws);
        if (id !== undefined) lease.release(id);
        // Nobody is left to report playback: let the run continue instead of
        // waiting out the ack timeout.
        if (!clients.size) {
          for (const resolve of speechWaiters.values()) resolve();
          speechWaiters.clear();
        }
      },
    },
  });
} catch (error) {
  // Two dev servers on two ports is how a dozen stale instances piled up.
  console.error(`port ${PORT} is busy — another instance is already running. Stop it first.`);
  process.exit(1);
}

type MouseMessage = {
  type: "mouse";
  action: "move" | "down" | "up" | "wheel" | "leave";
  /** Absent on `leave`: the pointer is not anywhere on the page any more. */
  x?: number;
  y?: number;
  dy?: number;
  dx?: number;
  /** WheelEvent.deltaMode: 0 pixels, 1 lines, 2 pages. Lines need a real height. */
  mode?: number;
};

type KeyMessage = { type: "key"; action: "down" | "up"; key: string };
type HighlightMessage = { type: "highlight"; name: string };
// The client times each frame against the server clock, so the offset between
// the two machines has to be measurable: echo the client's stamp back together
// with the server's own clock.
type PingMessage = { type: "ping"; t: number };
type KeyframeMessage = { type: "keyframe" };
type SpokenMessage = { type: "spoken"; id: number };
type UtteranceMessage = { type: "utterance"; mime: string; data: string; ms?: number };
type SpeakingMessage = { type: "speaking"; on: boolean };
type TextMessage = { type: "text"; text: string };
type StartMessage = { type: "start" };
type EndMessage = { type: "end" };
type MuteMessage = { type: "mute"; on: boolean };
type LanguageMessage = { type: "language"; code: string };

// Input arrives as a burst (down + up in the same millisecond), and Playwright
// cannot reorder a promise we never awaited: without a queue a click can reach
// the page as up-before-down. One action at a time — with one exception: a
// queued pointermove is replaced by a newer one, because replaying every
// intermediate position costs ~17 ms each and the cursor then trails the hand.
type InputTask = { coalesce: boolean; run: () => Promise<void> };

const inputQueue: InputTask[] = [];
let pumping = false;
let idleWaiters: (() => void)[] = [];

function enqueue(task: InputTask): void {
  if (task.coalesce) {
    const last = inputQueue.at(-1);
    if (last?.coalesce) {
      inputQueue[inputQueue.length - 1] = task;
      return;
    }
  }
  inputQueue.push(task);
  void pumpInput();
}

async function pumpInput(): Promise<void> {
  if (pumping) return;
  pumping = true;
  while (inputQueue.length) {
    const task = inputQueue.shift()!;
    await task.run().catch(() => {});
  }
  pumping = false;
  const waiters = idleWaiters;
  idleWaiters = [];
  for (const waiter of waiters) waiter();
}

/** Resolves when every queued input has reached the page — used by measurements. */
const drainInput = (): Promise<void> =>
  inputQueue.length === 0 && !pumping
    ? Promise.resolve()
    : new Promise((resolve) => idleWaiters.push(resolve));

// Wheel deltas are summed instead of queued: a trackpad emits dozens of small
// deltas per gesture, and dispatching them one by one both builds a backlog and
// keeps cancelling the scroll animation — which reads as jitter.
let wheelQueued = false;
let wheelDelta = 0;
let wheelDeltaX = 0;
let wheelAt = { x: 0, y: 0 };
// Playwright's move and wheel are two CDP round trips (~17 ms each). Repeating
// the move for an unchanged point doubles the cost per frame and lets a 125 Hz
// gesture outrun the queue — which then delivers scroll in lurching batches.
let pointerAt = { x: -1, y: -1 };
// Line height of the scroller under the pointer, for deltaMode 1 wheels.
let lineHeight = 16;
let pageHeight = 800;

/** WheelEvent.deltaMode → multiplier: pixels pass through, lines and pages do not. */
const scaleForMode = (mode: number): number => (mode === 1 ? lineHeight : mode === 2 ? pageHeight : 1);
let lineHeightAt = 0;

function queueWheel(x: number, y: number, dy: number, dx: number): void {
  wheelDelta += dy;
  wheelDeltaX += dx;
  wheelAt = { x, y };
  if (wheelQueued) return;

  wheelQueued = true;
  enqueue({
    coalesce: false,
    run: async () => {
      const total = wheelDelta;
      const totalX = wheelDeltaX;
      wheelDelta = 0;
      wheelDeltaX = 0;
      wheelQueued = false;
      // A horizontal-only gesture has dy === 0; checking dy alone dropped it, and
      // the accumulated dx was already cleared.
      if (total !== 0 || totalX !== 0) {
        await applyMouse({ type: "mouse", action: "wheel", x: wheelAt.x, y: wheelAt.y, dy: total, dx: totalX });
      }
    },
  });
}

/**
 * Reads the scroller's line height so a line-based wheel moves the right
 * distance. The coordinates arrive over the WebSocket, so they are validated and
 * rounded to integers before they reach a snippet — never pasted as text.
 */
async function refreshLineHeight(x: number, y: number): Promise<void> {
  if (Date.now() - lineHeightAt < 1000) return;
  const px = Math.round(x);
  const py = Math.round(y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) return;
  lineHeightAt = Date.now();
  const value = (await requirePage()
    .evaluate(`(() => {
      let el = document.elementFromPoint(${px}, ${py});
      while (el && el !== document.body && el.scrollHeight - el.clientHeight < 60) el = el.parentElement;
      if (!el) return 0;
      const style = getComputedStyle(el);
      const size = parseFloat(style.fontSize) || 16;
      const ratio = parseFloat(style.lineHeight);
      return Number.isFinite(ratio) ? ratio : size * 1.2;
    })()`)
    .catch(() => null)) as { lineHeight: number; pageHeight: number } | null;
  if (value && value.lineHeight > 4) lineHeight = value.lineHeight;
  if (value && value.pageHeight > 100) pageHeight = value.pageHeight;
}

const requirePage = (): Page => {
  if (!page) throw new Error("browser not ready");
  return page;
};

const requireCdp = (): CDPSession => {
  if (!cdp) throw new Error("cdp not ready");
  return cdp;
};

/** Forwards one pointer event; motion precedes a press so the click lands where the user aimed. */
/** The visitor's hand left the picture: the CRM's hover frame goes with it. */
async function clearHover(): Promise<void> {
  await requirePage()
    .evaluate(() => (window as unknown as { __agentHoverClear?: () => void }).__agentHoverClear?.())
    .catch(() => {});
}

async function applyMouse(message: MouseMessage): Promise<void> {
  const target = requirePage();
  pendingInputAt = Date.now();
  // The socket layer refuses a motion without coordinates, so they are here.
  const x = clamp(message.x as number, VIEWPORT.width);
  const y = clamp(message.y as number, VIEWPORT.height);

  switch (message.action) {
    case "move":
      await target.mouse.move(x, y);
      pointerAt = { x, y };
      break;
    case "down":
      await target.mouse.move(x, y);
      pointerAt = { x, y };
      await target.mouse.down();
      break;
    case "up":
      await target.mouse.up();
      break;
    case "wheel":
      // A plain wheel event per animation frame, with the gesture's deltas
      // already summed. This is the path a real trackpad takes: exact distance,
      // Chromium's own smooth scroll, and no gesture overshoot — the synthesized
      // gesture bounced at the end of every list, which read as "pulls away and
      // crawls back".
      if (pointerAt.x !== x || pointerAt.y !== y) {
        await target.mouse.move(x, y);
        pointerAt = { x, y };
      }
      await target.mouse.wheel(message.dx ?? 0, message.dy ?? 0);
      break;
  }
}

async function applyKey(message: KeyMessage): Promise<void> {
  const target = requirePage();
  const key = message.key === " " ? "Space" : message.key;
  if (!key || key === "Dead" || key === "Unidentified") return;
  pendingInputAt = Date.now();
  try {
    if (message.action === "down") await target.keyboard.down(key);
    else await target.keyboard.up(key);
  } catch {
    // Layout-dependent key names never reach the page; nothing to report.
  }
}

/** Draws the agent cursor target without touching the CRM's own DOM. */
async function highlight(name: string): Promise<void> {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name)) return;
  const box = await requirePage()
    .locator(`[data-name="${name}"]`)
    .first()
    .boundingBox()
    .catch(() => null);
  broadcast(JSON.stringify({ type: "box", name, box }));
}

const startScreencast = () =>
  requireCdp().send("Page.startScreencast", {
    format: "jpeg",
    quality: STREAM_QUALITY,
    maxWidth: STREAM_WIDTH,
    maxHeight: STREAM_HEIGHT,
    everyNthFrame: 1,
    maxFramesInFlight: 1,
    sendLastFrame: true,
  });

/**
 * One frame on the wire: 8-byte big-endian send time, then the JPEG. The client
 * needs it to say how old the picture on screen is — the only honest delay
 * number, since a queue can hold frames without changing their contents.
 */
function withStamp(jpeg: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeDoubleBE(Date.now());
  return Buffer.concat([header, jpeg]);
}

/**
 * Brings the browser up: launch, login, screencast. Runs after the server is
 * listening, so the page shows "starting browser" instead of nothing.
 */
async function init(): Promise<void> {
  const started = Date.now();
  await loadUsage();
  session = await openSession();
  page = session.page;
  if (config.crm.pointer) {
    // The page reports a flip — "the hand is on something pressable" — and the
    // panel turns its canvas cursor into a hand. One message per flip, none per
    // movement: the frame itself is drawn inside the page.
    await session.context
      .exposeBinding("__agentHover", (_source, on: boolean) => {
        broadcast(JSON.stringify({ type: "cursor", shape: on ? "pointer" : "default" }));
      })
      .catch(() => {});
    await installHover(page);
  }
  console.log(`launched in ${Date.now() - started}ms`);

  // Chromium is a separate process and it dies on its own terms. Watching it
  // here is the only way the card can say something instead of freezing.
  session.context.on("close", () => {
    if (shuttingDown || recovering) return;
    void recoverBrowser("the browser closed");
  });
  page.on("crash", () => {
    if (shuttingDown || recovering) return;
    void recoverBrowser("the page crashed");
  });

  // The card must show what the page shows, and the page must not invent an
  // elastic edge the visitor did not ask for: headless Chromium's own pull is a
  // 2-8 px twitch that reads as a glitch. `overscroll-behavior` is the browser's
  // own switch for it, so no pixels are faked anywhere.
  // Turn off the elastic edge per axis, and only on elements that really scroll
  // along that axis. A blanket `* { overscroll-behavior: none }` also kills
  // scroll chaining, so a wheel landing on a non-scrolling overlay never reaches
  // the panel behind it. `-x` and `-y` are independent, so a vertical-only
  // scroller keeps passing horizontal wheels to its parent.
  const disableElasticEdge = `(() => {
    const STYLE_ID = 'no-elastic-edge';
    // Reads the element once and keeps both tags honest: a panel that stops
    // scrolling must lose its tag, or its children can no longer chain through it.
    const tagAxes = (el) => {
      if (!el || el.nodeType !== 1) return { x: false, y: false };
      // The root is tagged once at install and never untagged: the wheel walk
      // reaches body on every gesture and would otherwise strip it.
      if (el === document.documentElement || el === document.body) return { x: true, y: true };
      const style = getComputedStyle(el);
      const x = (style.overflowX === 'auto' || style.overflowX === 'scroll')
        && el.scrollWidth > el.clientWidth + 1;
      const y = (style.overflowY === 'auto' || style.overflowY === 'scroll')
        && el.scrollHeight > el.clientHeight + 1;
      if (x) el.setAttribute('data-no-elastic-x', ''); else el.removeAttribute('data-no-elastic-x');
      if (y) el.setAttribute('data-no-elastic-y', ''); else el.removeAttribute('data-no-elastic-y');
      return { x, y };
    };
    const install = () => {
      if (!document.getElementById(STYLE_ID)) {
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent =
          '[data-no-elastic-x] { overscroll-behavior-x: none !important; }' +
          '[data-no-elastic-y] { overscroll-behavior-y: none !important; }';
        (document.head || document.documentElement).appendChild(style);
      }
      // The root always gets both: a dashboard has no range, but list views do,
      // and a horizontal swipe there would navigate away.
      document.documentElement.setAttribute('data-no-elastic-x', '');
      document.documentElement.setAttribute('data-no-elastic-y', '');
      if (document.body) {
        document.body.setAttribute('data-no-elastic-x', '');
        document.body.setAttribute('data-no-elastic-y', '');
      }
    };
    // Each axis chains independently: walk up until a scroller is found for
    // both, tagging whatever actually scrolls on the way.
    addEventListener('wheel', (event) => {
      let needX = event.deltaX !== 0;
      let needY = event.deltaY !== 0;
      let node = event.target;
      for (let depth = 0; node && node !== document.documentElement && depth < 15; depth += 1) {
        const axes = tagAxes(node);
        needX = needX && !axes.x;
        needY = needY && !axes.y;
        if (!needX && !needY) return;
        node = node.parentElement;
      }
    }, { capture: true, passive: true });
    // Reading sizes forces layout, so a scroll handler that does it on every
    // event competes with the scroll it measures. Twice a second per element is
    // enough to notice a panel that stopped scrolling.
    const lastChecked = new WeakMap();
    addEventListener('scroll', (event) => {
      const el = event.target;
      if (!el || el.nodeType !== 1) return;
      const now = performance.now();
      if (now - (lastChecked.get(el) || 0) < 500) return;
      lastChecked.set(el, now);
      tagAxes(el);
    }, { capture: true, passive: true });
    if (document.head) install();
    else document.addEventListener('DOMContentLoaded', install, { once: true });
  })()`;
  await page.context().addInitScript(disableElasticEdge).catch(() => {});
  await page.evaluate(disableElasticEdge).catch(() => {});

  cdp = await page.context().newCDPSession(page);
  await cdp.send("Page.enable");

  cdp.on("Page.screencastFrame", async (event) => {
    frames += 1;
    const at = Date.now();
    frameTimes.push(at);
    if (frameTimes.length > 300) frameTimes.shift();
    if (pendingInputAt) {
      latencies.push(at - pendingInputAt);
      if (latencies.length > MAX_SAMPLES) latencies.shift();
      pendingInputAt = 0;
    }
    const waiters = frameWaiters;
    frameWaiters = [];
    for (const waiter of waiters) waiter(at);
    const jpeg = Buffer.from(event.data, "base64");
    // Only the encoder gets raw frames; viewers get the encoded stream. If the
    // helper is behind its frame is dropped — the next one is a complete image.
    if (encoder) {
      if (encoder.send(withStamp(jpeg)) === 0) droppedFrames += 1;
    }
    try {
      await cdp!.send("Page.screencastFrameAck", { sessionId: event.sessionId });
    } catch (error) {
      // Without the ack the stream stops for good, so it must never pass silently.
      console.log("screencast ack failed:", (error as Error).message);
    }
  });

  // Metrics downscale before the stream starts: the resize itself repaints, so
  // the first frame arrives at the pinned size instead of the window's.
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    deviceScaleFactor: 1,
    mobile: false,
  });

  // Ready to answer a socket before the CRM is logged in: the page and the
  // engine's own state do not need it, and waiting would leave the visitor's
  // Start queued behind a login it does not depend on.
  ready = true;
  console.log(`browser ready in ${Date.now() - started}ms`);

  // The helper tab is a page of our own, so it does not need the CRM session.
  await openEncoderTab();

  const loginAt = Date.now();
  await loginOnce();
  console.log(`logged in in ${Date.now() - loginAt}ms: ${page.url()}`);

  // The first frame is the CRM, never the login form: the intro's blurred
  // background then changes once, from empty to the app, instead of flashing
  // white and back.
  appReady = true;
  await startScreencast();
  console.log(`streaming in ${Date.now() - started}ms`);
  void seedEncoder();
}

/**
 * Relaunches Chromium once after a crash and tells the viewers what happened.
 * Nothing else in the server knows how to bring the browser back; without this
 * every action would sit in a Playwright timeout on a dead page.
 */
async function recoverBrowser(reason: string): Promise<void> {
  if (recovering || shuttingDown) return;
  recovering = true;
  ready = false;
  console.log(`browser lost: ${reason}; restarting`);
  broadcast(JSON.stringify({ type: "status", code: "restarting", message: `${reason} — restarting the browser` }));
  await session?.close().catch(() => {});
  session = null;
  page = null;
  cdp = null;
  encoder = null;
  appReady = false;
  turnBusy = false;
  gate.close();
  conversation = freshConversation();
  events = [];
  // The browser came back; the page on screen keeps its chat, and the next
  // Start resets it anyway.
  // The profile lock is released asynchronously; launching too early fails.
  await Bun.sleep(1500);
  try {
    await init();
  } catch (error) {
    ready = false;
    const message = error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error);
    console.error(`browser restart failed: ${message}`);
    broadcast(
      JSON.stringify({
        type: "status",
        code: "restartFailed",
        message: "the browser could not be restarted; reload the page",
      }),
    );
  } finally {
    recovering = false;
  }
}

/**
 * Rolling stats. FPS is counted per second, input→frame keeps the last 200
 * samples, CPU is this process only (Chromium is a separate one) and is
 * reported so the server does not flatter itself.
 */
let cpuBase = process.cpuUsage();
setInterval(() => {
  fps = frames;
  frames = 0;
}, 1000);

let ticks = 0;
setInterval(() => {
  ticks += 1;
  if (ticks % 5 !== 0) return;
  const cpu = process.cpuUsage(cpuBase);
  cpuBase = process.cpuUsage();
  const percent = Math.round(((cpu.user + cpu.system) / 1000 / 5000) * 100);
  // Over the same 5 s window: what the stream costs on the wire, and one frame.
  const kbit = Math.round((frameBytes * 8) / 5000);
  const perFrame = frameCount ? Math.round(frameBytes / frameCount) : 0;
  console.log(
    `fps=${fps} p95=${p95(latencies)}ms samples=${latencies.length} clients=${clients.size} ` +
      `cpu=${percent}% kbit=${kbit} bytes/frame=${perFrame} dropped=${droppedFrames}`,
  );
  frameBytes = 0;
  frameCount = 0;
  droppedFrames = 0;
}, 1000);

/**
 * The public demo drops its session every few minutes and falls back to the
 * login form. Nothing repaints there, so the stream just goes quiet; a viewer
 * cannot tell that from an idle page. This puts the session back.
 */
async function keepSession(): Promise<void> {
  if (!page || !ready) return;
  if (page.isClosed()) {
    void recoverBrowser("the page is closed");
    return;
  }
  const login = page.getByRole("button", { name: /^login$/i });
  const dropped = (await login.count().catch(() => 0)) > 0;
  if (!dropped) return;
  console.log("session dropped by the demo, logging in again");
  await loginOnce().catch((error: Error) => console.log("re-login failed:", error.message));
}

setInterval(() => void keepSession(), 20_000);

const shutdown = async (): Promise<void> => {
  // Set before the sockets close, so their close handlers do not try to open a
  // new tab in a context that is being torn down.
  shuttingDown = true;
  server.stop();
  await session?.close().catch(() => {});
  session = null;
};

process.on("SIGINT", () => {
  void shutdown().then(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void shutdown().then(() => process.exit(0));
});

if (SMOKE) {
  let exitCode = 0;
  try {
    await init();
    const target = requirePage();
    const checks: { name: string; ok: boolean; detail: string }[] = [];
    const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

    // The dashlets need 30-40 s on this demo; the menu appears with the shell.
    const link = target.locator('a[href="#Contact"]').first();
    const appeared = await link
      .waitFor({ state: "visible", timeout: 45_000 })
      .then(() => true)
      .catch(() => false);
    check("login", appeared, appeared ? "menu visible" : "menu never appeared");

    // The scroller under the wheel point, read and reset through the same node:
    // measuring "the largest scroller" let the check pass while another panel was
    // being scrolled.
    const pointScroller = `(() => {
      let node = document.elementFromPoint(538, 290);
      while (node && node !== document.documentElement) {
        if (node.scrollHeight - node.clientHeight > 20) return node;
        node = node.parentElement;
      }
      return null;
    })()`;
    const scrollTop = () =>
      target.evaluate(`(() => { const el = ${pointScroller}; return el ? el.scrollTop : -1; })()`) as Promise<number>;
    const resetTop = () =>
      target.evaluate(`(() => { const el = ${pointScroller}; if (el) el.scrollTop = 0; })()`) as Promise<void>;
    const elasticTagged = () =>
      target.evaluate(`(() => { const el = ${pointScroller}; return Boolean(el && el.hasAttribute('data-no-elastic-y')); })()`) as Promise<boolean>;

    let panelReady = false;
    for (let i = 0; i < 45 && !panelReady; i += 1) {
      if ((await scrollTop()) >= 0) panelReady = true;
      else await Bun.sleep(1000);
    }
    check("panel ready", panelReady, panelReady ? "scroller under the wheel point" : "never appeared");

    await resetTop();
    await Bun.sleep(400);
    const beforeScroll = await scrollTop();

    // 30 events of 20 px over ~480 ms: the panel has 594 px of travel, so the
    // gesture keeps moving for its whole length instead of hitting the end early.
    frameTimes.length = 0;
    const scrollStart = Date.now();
    for (let i = 0; i < 30; i += 1) {
      queueWheel(538, 290, 20, 0);
      await Bun.sleep(16);
    }
    await drainInput();
    const scrollEnd = Date.now();
    await Bun.sleep(500);

    const scrolled = frameTimes.filter((at) => at >= scrollStart && at <= scrollEnd);
    const gaps = scrolled.slice(1).map((at, i) => at - scrolled[i]!);
    const sortedGaps = [...gaps].sort((a, b) => a - b);
    const median = sortedGaps[Math.floor(sortedGaps.length / 2)] ?? 0;
    const maxGap = Math.max(0, ...gaps);
    const moved = (await scrollTop()) - beforeScroll;

    check("scroll moves", moved > 0, `${beforeScroll} -> ${beforeScroll + moved} px`);
    check("scroll frames", scrolled.length >= 15, `${scrolled.length} frames (need 15)`);
    check("scroll gap", maxGap < 120, `max gap ${maxGap} ms (need < 120)`);

    // Input→frame latency for a single wheel. Measured against a build that sent
    // every socket message straight through: both 22 ms, so the server-side
    // accumulator costs nothing measurable and stays for burst protection.
    // nextFrame has a timeout, so the probe cannot hang a run.
    // The panel sits at its end after the gesture above; a wheel there paints
    // nothing and every sample would time out.
    await resetTop();
    await Bun.sleep(400);
    const frameLatency: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      const sentAt = Date.now();
      queueWheel(538, 290, 30, 0);
      const frame = await nextFrame(500);
      if (frame !== null) frameLatency.push(frame - sentAt);
      await Bun.sleep(60);
    }
    frameLatency.sort((a, b) => a - b);
    const latencyMedian = frameLatency[Math.floor(frameLatency.length / 2)] ?? -1;

    // Still on the same panel: sampled before the navigation below, or it would
    // measure a different page.
    const tail: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      tail.push(await scrollTop());
      await Bun.sleep(50);
    }
    const backward = tail.slice(1).reduce((worst, value, i) => Math.min(worst, value - tail[i]!), 0);
    check("no overscroll", Math.round(backward) === 0, `backward ${Math.round(backward)} px`);
    check("edge disabled", await elasticTagged(), "scroller tagged data-no-elastic-y");

    // The click must go through the real input path, and must actually navigate:
    // the profile keeps the last URL, so "contains #Contact" passes without a click.
    const urlBefore = target.url();
    let clickFrame: number | null = null;
    let clickAt = 0;
    const box = appeared ? await link.boundingBox() : null;
    if (box) {
      const x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + box.height / 2);
      clickAt = Date.now();
      await applyMouse({ type: "mouse", action: "move", x, y });
      await applyMouse({ type: "mouse", action: "down", x, y });
      await applyMouse({ type: "mouse", action: "up", x, y });
      clickFrame = await nextFrame(5000);
      await Bun.sleep(1500);
    }
    const clickMs = clickFrame ? clickFrame - clickAt : null;
    check(
      "click",
      target.url().includes("#Contact") && target.url() !== urlBefore,
      `url ${target.url()} after ${clickMs ?? "no"} ms`,
    );
    check("click latency", clickMs !== null && clickMs < 300, `${clickMs ?? "none"} ms (need < 300)`);

    // Open the create form explicitly: the demo sometimes restores a record view
    // and the fields would be missing for a reason that is not a regression.
    await target.locator('[data-action="create"]').first().click({ timeout: 5000 }).catch(() => {});
    await Bun.sleep(1000);
    const required = ["name", "emailAddress", "phoneNumber"];
    const present: string[] = [];
    for (const name of required) {
      if (await target.locator(`[data-name="${name}"]`).count()) present.push(name);
    }
    check("form fields", present.length === required.length, `found ${present.join(",") || "none"}`);

    console.log(
      `scroll: start=${beforeScroll} end=${beforeScroll + moved} frames=${scrolled.length} ` +
        `maxGap=${maxGap}ms median=${median}ms backward=${Math.round(backward)}px`,
    );
    console.log(`wheel→frame: median ${latencyMedian}ms over ${frameLatency.length} samples`);
    check("wheel latency", latencyMedian >= 0 && latencyMedian < 150, `${latencyMedian} ms (need < 150)`);

    // Pages and lines must not be mistaken for pixels: the mapping is the only
    // place that decides, so it is asserted rather than trusted.
    const mappings = [scaleForMode(0), scaleForMode(1), scaleForMode(2)];
    check(
      "deltaMode scale",
      mappings[0] === 1 && mappings[1] === lineHeight && mappings[2] === pageHeight && pageHeight > 100,
      `px=1 lines=${mappings[1]} pages=${mappings[2]}`,
    );
    for (const entry of checks) {
      console.log(`${entry.ok ? "ok  " : "FAIL"} ${entry.name}: ${entry.detail}`);
    }
    const failed = checks.filter((entry) => !entry.ok);
    console.log(`smoke: ${failed.length ? `FAIL (${failed.length} of ${checks.length})` : `PASS (${checks.length} checks)`}`);
    exitCode = failed.length ? 1 : 0;
  } catch (error) {
    // A crash is a failed gate, and must still close the browser.
    console.error(`smoke: FAIL — ${(error as Error).message.split("\n")[0]}`);
    exitCode = 1;
  } finally {
    await shutdown().catch(() => {});
    process.exit(exitCode);
  }
}

console.log(`server up in ${Math.round(performance.now())}ms: http://localhost:${PORT}`);
console.log(
  "open that URL — the Chromium tab is the browser being streamed, not the UI. " +
    "HEADFUL=1 keeps it on screen, otherwise only the page matters.",
);

init().catch((error) => {
  console.error("browser failed to start:", error);
  broadcast(JSON.stringify({ type: "error", message: (error as Error).message }));
});
