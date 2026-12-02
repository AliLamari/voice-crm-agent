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

const PORT = 4173;

export const config = {
  // One app, one port. Not configurable on purpose: a second instance on another
  // port is how a dozen stale servers piled up during the scroll work.
  port: PORT,

  // Pinned so canvas CSS pixels and CRM pixels keep one ratio.
  viewport: { width: 1440, height: 900 },

  crm: {
    url: text("CRM_BASE_URL", "https://demo.us.espocrm.com/"),
    // A persistent profile keeps the demo session across restarts; the login
    // round trip is the only slow part of starting up.
    profile: text("BROWSER_PROFILE", ".browser-profile"),
    /** HEADFUL=1 shows the browser window; debugging only. */
    headful: process.env.HEADFUL === "1",
    /** BROWSER_CDP_URL attaches to an already-running browser instead of launching. */
    cdpUrl: process.env.BROWSER_CDP_URL,
    /** SKIP_LOGIN=1 points the stack at a plain page; test seam, inert otherwise. */
    skipLogin: process.env.SKIP_LOGIN === "1",
    /** OSCROLL=1 enables Chromium's non-root overscroll; kept for experiments. */
    overscrollEffect: process.env.OSCROLL === "1",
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
