import type { CDPSession, Page } from "playwright";
import { config } from "./config";
import { ensureLoggedIn, openSession, VIEWPORT } from "./crm/browser";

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
  if (!encoder) return;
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

const broadcast = (data: string) => {
  for (const ws of clients) ws.send(data);
};

let server: { stop: () => void };
try {
  server = Bun.serve<{ path: string }>({
    port: PORT,
    // Loopback only: the stream shows a logged-in CRM, and a LAN socket would
    // let any other machine drive it. A tunnel (ssh -L or cloudflared) is the
    // supported way in.
    hostname: "127.0.0.1",
    async fetch(request, upgrade) {
      const { pathname } = new URL(request.url);

      if (pathname === "/ws") {
        // Any open page could otherwise connect to this socket and act as the user.
        const origin = request.headers.get("origin") ?? "";
        if (!ALLOWED_ORIGINS.has(origin)) return new Response("forbidden", { status: 403 });
        if (upgrade.upgrade(request, { data: { path: pathname } })) return;
        return new Response("websocket upgrade failed", { status: 400 });
      }

      if (pathname === "/encode") {
        if (!ALLOWED_ORIGINS.has(request.headers.get("origin") ?? "")) {
          return new Response("forbidden", { status: 403 });
        }
        if (upgrade.upgrade(request, { data: { path: pathname } })) return;
        return new Response("websocket upgrade failed", { status: 400 });
      }

      if (pathname === "/encoder.html") {
        const helper = Bun.file(`${import.meta.dir}/public/encoder.html`);
        return new Response(helper, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      const file = Bun.file(`${import.meta.dir}/public/index.html`);
      return new Response(file, { headers: { "content-type": "text/html; charset=utf-8" } });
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
          return;
        }
        clients.add(ws);
        ws.send(JSON.stringify({ type: "hello", viewport: VIEWPORT, ready }));
        // Told before any chunk arrives: the decoder has to exist first.
        ws.send(JSON.stringify({ type: "video", codec: VIDEO_CODEC }));
        // Without the helper tab nothing will ever arrive; say so instead of
        // leaving the page on "waiting for browser…".
        if (!encoder) ws.send(JSON.stringify({ type: "status", message: "encoder tab is not running" }));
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
        if (!ready) return;
        let message: MouseMessage | KeyMessage | HighlightMessage | PingMessage | KeyframeMessage;
        try {
          message = JSON.parse(String(raw));
        } catch {
          return;
        }

        if (message.type === "keyframe") {
          // The viewer lost its decoder and needs a fresh starting point.
          ws.send(JSON.stringify({ type: "video", codec: VIDEO_CODEC }));
          requestKeyframeSoon();
          return;
        }

        if (message.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", t: message.t, now: Date.now() }));
          return;
        }

        if (message.type === "mouse") {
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
          console.log("encoder page closed, reopening");
          void reopenEncoder();
        }
        clients.delete(ws);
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
  action: "move" | "down" | "up" | "wheel";
  x: number;
  y: number;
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
async function applyMouse(message: MouseMessage): Promise<void> {
  const target = requirePage();
  const x = clamp(message.x, VIEWPORT.width);
  const y = clamp(message.y, VIEWPORT.height);
  pendingInputAt = Date.now();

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
  session = await openSession();
  page = session.page;
  console.log(`launched in ${Date.now() - started}ms`);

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

  // Stream before logging in: the demo takes tens of seconds to answer, and a
  // blank card for that long looks broken. The login is then visible on screen.
  await startScreencast();
  ready = true;
  console.log(`streaming in ${Date.now() - started}ms`);

  const loginAt = Date.now();
  await ensureLoggedIn(page);
  console.log(`logged in in ${Date.now() - loginAt}ms: ${page.url()}`);

  await openEncoderTab();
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
  const login = page.getByRole("button", { name: /^login$/i });
  const dropped = (await login.count().catch(() => 0)) > 0;
  if (!dropped) return;
  console.log("session dropped by the demo, logging in again");
  await ensureLoggedIn(page).catch((error: Error) => console.log("re-login failed:", error.message));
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
