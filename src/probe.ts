import { mkdirSync } from "node:fs";
import { ensureLoggedIn, openSession, VIEWPORT } from "./crm/browser";

/**
 * Step-1 probe: the CRM as a full-bleed interactive background.
 * CDP screencast paints real frames; mouse and keyboard go back through
 * Playwright so the page sees genuine input. Prints fps, input→frame latency
 * and CPU, because those numbers decide whether this shape survives.
 */

const PORT = Number(process.env.PROBE_PORT ?? 4173);
const SMOKE = process.argv.includes("--smoke");
const MAX_SAMPLES = 200;

const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), max - 1);
const p95 = (values: number[]) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
};

let frames = 0;
let fps = 0;
let pendingInputAt = 0;
const latencies: number[] = [];
const clients = new Set<Bun.ServerWebSocket<unknown>>();
let frameWaiters: ((at: number) => void)[] = [];

/** Resolves on the next screencast frame, or null if the page stayed static. */
const nextFrame = (ms = 5000) =>
  new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    frameWaiters.push((at) => {
      clearTimeout(timer);
      resolve(at);
    });
  });

mkdirSync("screenshots", { recursive: true });

const session = await openSession();
const { page } = session;
await ensureLoggedIn(page);
await page.screenshot({ path: "screenshots/01-login.png" });
console.log("logged in:", page.url());

const cdp = await page.context().newCDPSession(page);
await cdp.send("Page.enable");

// One frame in flight at a time: the ack after send is what keeps latency flat
// instead of queueing stale frames behind a slow consumer.
cdp.on("Page.screencastFrame", async (event) => {
  frames += 1;
  const at = Date.now();
  if (pendingInputAt) {
    latencies.push(at - pendingInputAt);
    if (latencies.length > MAX_SAMPLES) latencies.shift();
    pendingInputAt = 0;
  }
  const waiters = frameWaiters;
  frameWaiters = [];
  for (const waiter of waiters) waiter(at);
  const jpeg = Buffer.from(event.data, "base64");
  for (const ws of clients) ws.send(jpeg);
  try {
    await cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId });
  } catch (error) {
    // Without the ack the stream stops for good, so it must never pass silently.
    console.log("screencast ack failed:", (error as Error).message);
  }
});

/**
 * The screencast is change-driven: a static page emits nothing, so a client that
 * connects while nothing moves would stare at a black canvas. Seed it once.
 */
async function seedFrame(ws: Bun.ServerWebSocket<unknown>): Promise<void> {
  const shot = await cdp
    .send("Page.captureScreenshot", { format: "jpeg", quality: 70 })
    .catch(() => null);
  if (shot) ws.send(Buffer.from(shot.data, "base64"));
}

// Metrics downscale before the stream starts: the resize itself repaints, so
// the first frame arrives at the pinned size instead of the window's.
await cdp.send("Emulation.setDeviceMetricsOverride", {
  width: VIEWPORT.width,
  height: VIEWPORT.height,
  deviceScaleFactor: 1,
  mobile: false,
});

await cdp.send("Page.startScreencast", {
  format: "jpeg",
  quality: 70,
  maxWidth: VIEWPORT.width,
  maxHeight: VIEWPORT.height,
  everyNthFrame: 1,
  maxFramesInFlight: 1,
  sendLastFrame: true,
});

type MouseMessage = {
  type: "mouse";
  action: "move" | "down" | "up" | "wheel";
  x: number;
  y: number;
  dy?: number;
};

type KeyMessage = { type: "key"; action: "down" | "up"; key: string };
type HighlightMessage = { type: "highlight"; name: string };

const broadcast = (data: string) => {
  for (const ws of clients) ws.send(data);
};

// Input arrives as a burst (down + up in the same millisecond), and Playwright
// cannot reorder a promise we never awaited: without this chain a click can
// reach the page as up-before-down. Same rule as the future action queue, one
// action at a time.
let inputChain: Promise<void> = Promise.resolve();
const serialize = (task: () => Promise<void>): void => {
  inputChain = inputChain.then(task).catch(() => {});
};

/** Forwards one pointer event; motion precedes a press so the click lands where the user aimed. */
async function applyMouse(message: MouseMessage): Promise<void> {
  const x = clamp(message.x, VIEWPORT.width);
  const y = clamp(message.y, VIEWPORT.height);
  pendingInputAt = Date.now();

  switch (message.action) {
    case "move":
      await page.mouse.move(x, y);
      break;
    case "down":
      await page.mouse.move(x, y);
      await page.mouse.down();
      break;
    case "up":
      await page.mouse.up();
      break;
    case "wheel":
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, message.dy ?? 0);
      break;
  }
}

async function applyKey(message: KeyMessage): Promise<void> {
  const key = message.key === " " ? "Space" : message.key;
  if (!key || key === "Dead" || key === "Unidentified") return;
  pendingInputAt = Date.now();
  try {
    if (message.action === "down") await page.keyboard.down(key);
    else await page.keyboard.up(key);
  } catch {
    // Layout-dependent key names never reach the page; nothing to report.
  }
}

/** Draws the agent cursor target without touching the CRM's own DOM. */
async function highlight(name: string): Promise<void> {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name)) return;
  const box = await page
    .locator(`[data-name="${name}"]`)
    .first()
    .boundingBox()
    .catch(() => null);
  broadcast(JSON.stringify({ type: "box", name, box }));
}

const server = Bun.serve({
  port: PORT,
  async fetch(request, server) {
    const { pathname } = new URL(request.url);

    if (pathname === "/ws") {
      if (server.upgrade(request)) return;
      return new Response("websocket upgrade failed", { status: 400 });
    }

    const file = Bun.file(`${import.meta.dir}/web/probe.html`);
    return new Response(file, { headers: { "content-type": "text/html; charset=utf-8" } });
  },
  websocket: {
    open(ws) {
      clients.add(ws);
      ws.send(JSON.stringify({ type: "hello", viewport: VIEWPORT }));
      void seedFrame(ws);
    },
    message(_ws, raw) {
      let message: MouseMessage | KeyMessage | HighlightMessage;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (message.type === "mouse") serialize(() => applyMouse(message));
      else if (message.type === "key") serialize(() => applyKey(message));
      else if (message.type === "highlight") serialize(() => highlight(message.name));
    },
    close(ws) {
      clients.delete(ws);
    },
  },
});

/**
 * Rolling stats. FPS is counted per second, input→frame keeps the last 200
 * samples, CPU is this process only (Chromium is a separate one) and is
 * reported so the probe does not flatter itself.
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
  console.log(
    `fps=${fps} p95=${p95(latencies)}ms samples=${latencies.length} clients=${clients.size} cpu=${percent}%`,
  );
}, 1000);

const shutdown = async () => {
  server.stop();
  await session.close();
};

process.on("SIGINT", () => {
  void shutdown().then(() => process.exit(0));
});

if (SMOKE) {
  await Bun.sleep(3000);

  // Scroll first: it always changes pixels, so it measures the round trip
  // instead of how long an idle page waits before repainting.
  const scrollAt = Date.now();
  await applyMouse({ type: "mouse", action: "wheel", x: 700, y: 400, dy: 600 });
  const scrollFrame = await nextFrame(5000);

  const menu = await page.locator("#nav-menu-dropdown").first().boundingBox();
  let clickFrame: number | null = null;
  let clickAt = 0;
  if (menu) {
    clickAt = Date.now();
    await applyMouse({ type: "mouse", action: "down", x: menu.x + 8, y: menu.y + 8 });
    await applyMouse({ type: "mouse", action: "up", x: menu.x + 8, y: menu.y + 8 });
    clickFrame = await nextFrame(5000);
  }

  // Throughput while the page is actually moving.
  const streamAt = Date.now();
  const before = frames;
  for (let i = 0; i < 6; i += 1) {
    await applyMouse({ type: "mouse", action: "wheel", x: 700, y: 400, dy: 200 });
    await Bun.sleep(120);
  }
  const streamFps = Math.round((frames - before) / ((Date.now() - streamAt) / 1000));

  // The point of the whole probe: coordinates typed by a client must drive the
  // real UI. Click the Contacts nav link purely by numbers.
  const link = await page.locator('a[href="#Contact"]').first().boundingBox();
  if (link) {
    const x = Math.round(link.x + link.width / 2);
    const y = Math.round(link.y + link.height / 2);
    await applyMouse({ type: "mouse", action: "move", x, y });
    await applyMouse({ type: "mouse", action: "down", x, y });
    await applyMouse({ type: "mouse", action: "up", x, y });
    await page.waitForTimeout(1500);
  }

  const present: string[] = [];
  for (const name of ["name", "firstName", "lastName", "emailAddress", "phoneNumber"]) {
    if (await page.locator(`[data-name="${name}"]`).count()) present.push(name);
  }

  await page.screenshot({ path: "screenshots/02-probe.png" });
  console.log(
    `smoke: scroll→frame=${scrollFrame ? scrollFrame - scrollAt : "none"}ms ` +
      `click→frame=${clickFrame ? clickFrame - clickAt : "none"}ms ` +
      `fps-while-scrolling=${streamFps} p95=${p95(latencies)}ms ` +
      `samples=${latencies.length} url=${page.url()} ` +
      `fields=${present.join(",") || "none"}`,
  );

  await shutdown();
  process.exit(0);
}

console.log(`probe ready: http://localhost:${PORT}`);
