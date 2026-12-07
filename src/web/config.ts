/**
 * Every knob in one place.
 *
 * The values below are the ones the measurements in docs/ARCHITECTURE.md led to;
 * env vars exist only to override them for a one-off run (a slower link, a
 * different CRM, a local test). Changing how the stream looks should be an edit
 * here, not in the middle of the server or the adapter.
 */

/** Env var as a string, or the fallback when absent. */
const text = (name: string, fallback: string): string => process.env[name] ?? fallback;

/**
 * Env var as a number inside a sane range; anything else falls back loudly
 * instead of streaming at a size or bitrate nobody meant to ask for.
 */
const count = (
  name: string,
  fallback: number,
  min = 1,
  max = Number.MAX_SAFE_INTEGER,
): number => {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    console.warn(`ignoring ${name}=${raw}, using ${fallback}`);
    return fallback;
  }
  return parsed;
};

// One app, one port by default. The scenario gate needs a second instance that
// does not fight the demo for the browser, so PORT is overridable for tools
// only; the demo itself still runs on 4173.
const PORT = Number(process.env.PORT ?? 4173);

export const config = {
  port: PORT,

  // Pinned so canvas CSS pixels and CRM pixels keep one ratio.
  viewport: { width: 1440, height: 900 },

  crm: {
    url: text("CRM_BASE_URL", "https://demo.us.espocrm.com/"),
    // A persistent profile keeps the demo session across restarts; the login
    // round trip is the only slow part of starting up.
    profile: text("BROWSER_PROFILE", ".browser-profile"),
    // Scripts (`snapshot`, `flow`) drive their own browser so they never fight
    // the running demo for the profile lock.
    flowProfile: text("FLOW_PROFILE", ".browser-profile-flow"),
    /** HEADFUL=1 shows the browser window; debugging only. */
    headful: process.env.HEADFUL === "1",
    /** BROWSER_CDP_URL attaches to an already-running browser instead of launching. */
    cdpUrl: process.env.BROWSER_CDP_URL,
    /** SKIP_LOGIN=1 points the stack at a plain page; test seam, inert otherwise. */
    skipLogin: process.env.SKIP_LOGIN === "1",
    /** OSCROLL=1 enables Chromium's non-root overscroll; kept for experiments. */
    overscrollEffect: process.env.OSCROLL === "1",
    /**
     * Draws the agent's arrow, the click wave and the highlight ring inside the
     * page, so they land in the stream. The demo supervisor turns it on. The
     * dialogue gate turns it on too — `highlight` is what it tests — while the
     * other gates leave it off to keep their timings.
     */
    pointer: process.env.CRM_POINTER === "1",
  },

  stream: {
    // The card is ~1387 CSS px wide, so a narrower stream is upscaled and the
    // text softens no matter the bitrate. 1180 measured visibly worse.
    width: count("STREAM_WIDTH", 1440, 320, 3840),
    // Quality of the JPEG the screencast produces; it is the encoder's input and
    // never reaches a viewer.
    quality: count("STREAM_QUALITY", 90),
    // VP9 target. Lands at 5.7–6.7 Mbit/s on the demo, ~6 on a good link.
    bitrate: count("STREAM_BITRATE", 8_000_000),
    codec: "vp09.00.10.08",
  },

  // The agent's voice. One provider, one key, one budget: cached lines are free,
  // so the character budget below only counts what was actually sent.
  voice: {
    /** OpenRouter key; without it the agent stays silent and says why once. */
    apiKey: process.env.OPENROUTER_API_KEY ?? "",
    /**
     * The two directions are separate on purpose: recognition is cheap and is
     * what makes the demo work, synthesis is the expensive half and is already
     * proven. `VOICE_TTS=off` during development keeps every line in the chat
     * and bills nothing; `VOICE_STT=off` is for a text-only run.
     */
    tts: text("VOICE_TTS", "on").trim().toLowerCase() !== "off",
    stt: text("VOICE_STT", "on").trim().toLowerCase() !== "off",
    baseUrl: text("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1"),
    /** Eleven Flash: the low-latency conversational model, $40 per 1M characters. */
    model: text("VOICE_TTS_MODEL", "elevenlabs/eleven-flash-v2.5"),
    /** STT: same key; a transcribed utterance is one request. */
    sttModel: text("VOICE_STT_MODEL", "openai/gpt-4o-mini-transcribe"),
    sttLanguage: text("VOICE_STT_LANGUAGE", "en"),
    /**
     * A hint for the recognizer. Empty by default: on silence the model answers
     * with the prompt itself, which is how a quiet room became a sentence. The
     * names transcribe correctly without it (measured: "Джон Миллер" survives).
     */
    sttPrompt: text("VOICE_STT_PROMPT", ""),
    /** The model that chooses tools. Haiku was the one that followed the flow at ~1 s per call; gpt-5-nano needed reasoning, and with reasoning off it misread names. */
    agentModel: text("VOICE_AGENT_MODEL", "anthropic/claude-haiku-5.5"),
    /** Writes the three next-line chips after a turn; same model, tiny prompt. */
    suggestModel: text("VOICE_SUGGEST_MODEL", "anthropic/claude-haiku-5.5"),
    /**
     * One unit for the whole budget: a turn. Speech in and speech out are free
     * inside an allowed turn — a separate character wallet and a per-process
     * transcription cap only made three ways to break the demo at once. The day
     * pool still exists as a spam ceiling; the minute window guards a burst.
     */
    turnsPerMinute: count("VOICE_TURNS_PER_MINUTE", 40, 1),
    /**
     * What one visit gets, independent of how many demos fit at once. Tying the
     * allowance to the slot count meant raising the cap halved every visitor's
     * budget, and the day ran out in the middle of a visit.
     */
    turnsPerVisit: count("VOICE_TURNS_PER_VISIT", 120, 1),
    /** The day's spam ceiling: twenty full visits, far above real traffic. Zero
     *  is a real value here: it is what the supervisor grants when the pool is
     *  empty, and silently turning that into a full budget was a hole. */
    dailyTurns: count("VOICE_DAILY_TURNS", 2_400, 0),
  },

  // The socket drives a logged-in CRM, so only these pages may open it. Loopback
  // is always allowed; a tunnel adds its own origin through ALLOWED_ORIGIN.
  allowedOrigins: new Set([
    `http://127.0.0.1:${PORT}`,
    `http://localhost:${PORT}`,
    ...(process.env.ALLOWED_ORIGIN ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  ]),
};
