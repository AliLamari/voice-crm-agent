/**
 * Measures what the stream costs: traffic, frame rate and viewer-side
 * input→frame latency, per scenario. Usage: `bun run measure [url]`.
 *
 * Bytes are counted where they arrive (the browser's WebSocket frames), not
 * where they are produced, so compression and framing are included — that is
 * the number that decides whether the transport is good enough.
 */
import { chromium, type Page } from "playwright";

const URL_ARG = process.argv[2] ?? "http://127.0.0.1:4173";
// Shapes the page's own network, WebSocket included, without touching the host:
// 10 Mbit/s and 80 ms is a bad-but-real mobile link.
const THROTTLE = process.argv.includes("--throttle");

type Sample = {
  seconds: number;
  frames: number;
  bytes: number;
  maxGap: number;
  ages: number[];
};

/** Counts WebSocket frames as the browser receives them. */
async function watchStream(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  if (THROTTLE) {
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 80,
      downloadThroughput: (10 * 1024 * 1024) / 8,
      uploadThroughput: (2 * 1024 * 1024) / 8,
    });
  }

  const state = { bytes: 0, frames: 0, times: [] as number[], lastAt: 0, pendingWheelAt: 0, latencies: [] as number[] };
  const sockets = new Set<string>();

  cdp.on("Network.webSocketCreated", (event) => {
    if (event.url.endsWith("/ws")) sockets.add(event.requestId);
  });
  cdp.on("Network.webSocketClosed", (event) => sockets.delete(event.requestId));
  cdp.on("Network.webSocketFrameReceived", (event) => {
    if (!sockets.has(event.requestId)) return;
    const at = performance.now();
    // Binary payloads arrive base64-encoded; text frames are counted as utf8.
    const payload = event.response.opcode === 1 ? event.response.payloadData : atob(event.response.payloadData);
    state.bytes += payload.length;
    state.frames += 1;
    state.times.push(at);
    state.lastAt = at;
    if (state.pendingWheelAt) {
      state.latencies.push(at - state.pendingWheelAt);
      state.pendingWheelAt = 0;
    }
  });

  return state;
}

/** Runs one scenario and returns its totals; counters are reset between runs. */
async function scenario(
  page: Page,
  state: Awaited<ReturnType<typeof watchStream>>,
  name: string,
  seconds: number,
  drive: (i: number) => Promise<void>,
  stepMs: number,
): Promise<Sample> {
  state.bytes = 0;
  state.frames = 0;
  state.times = [];
  state.latencies = [];
  // String snippets: the script compiles without the DOM lib, and there is
  // nothing interpolated here.
  await page.evaluate("window.__frameAges = []");
  const started = performance.now();
  const steps = Math.round((seconds * 1000) / stepMs);
  for (let i = 0; i < steps; i += 1) {
    await drive(i);
    await page.waitForTimeout(stepMs);
  }
  const elapsed = (performance.now() - started) / 1000;
  const gaps = state.times.slice(1).map((at, i) => at - state.times[i]!);
  // Ages come from the page: it knows its own clock offset to the server.
  const ages = (await page.evaluate("window.__frameAges.slice()")) as number[];
  return {
    seconds: elapsed,
    frames: state.frames,
    bytes: state.bytes,
    maxGap: Math.max(0, ...gaps),
    ages,
  };
}

const median = (values: number[]) => {
  if (!values.length) return -1;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor(sorted.length / 2)]!);
};

const p95 = (values: number[]) => {
  if (!values.length) return -1;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!);
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
// Network has to be on before the page connects, or the socket is invisible to
// CDP and every frame is missed.
const state = await watchStream(page);
await page.goto(URL_ARG, { waitUntil: "domcontentloaded" });

const canvas = page.locator("canvas");
await canvas.waitFor({ state: "visible", timeout: 15_000 });
// The first frame arrives when the CRM has something to show; warming up avoids
// counting the login repaint as stream traffic.
for (let i = 0; i < 60; i += 1) {
  const box = await canvas.boundingBox();
  if (box && box.width > 200) break;
  await page.waitForTimeout(500);
}
await page.waitForTimeout(3000);

const box = await canvas.boundingBox();
if (!box) throw new Error("no canvas to drive");

// The canvas is scaled, so a CRM coordinate has to be mapped through the element
// box; the viewport size is the one the stream is pinned to.
const VIEWPORT = { width: 1440, height: 900 };
const at = (pageX: number, pageY: number) => ({
  x: box.x + (pageX / VIEWPORT.width) * box.width,
  y: box.y + (pageY / VIEWPORT.height) * box.height,
});

/** Clicks a CRM coordinate through the same input path a hand uses. */
async function clickCrm(pageX: number, pageY: number): Promise<void> {
  const point = at(pageX, pageY);
  await page.mouse.move(point.x, point.y);
  await page.waitForTimeout(120);
  await page.mouse.down();
  await page.waitForTimeout(60);
  await page.mouse.up();
  await page.waitForTimeout(2500);
}

// A long list is where a stream actually costs something; the dashboard fits the
// viewport and barely repaints, which would flatter every number below.
await clickCrm(77, 224);
const scrollAt = at(600, 520);
await page.mouse.move(scrollAt.x, scrollAt.y);

// A previous run may have left the list at its end, where a wheel paints nothing.
// Reset to the top through the same input path before counting anything.
for (let i = 0; i < 8; i += 1) {
  await page.mouse.wheel(0, -2000);
  await page.waitForTimeout(120);
}
await page.waitForTimeout(1500);

const runs: [string, Sample][] = [];
runs.push(["idle", await scenario(page, state, "idle", 10, async () => {}, 1000)]);

// Slow: one notch every 200 ms, as a hand does while reading.
runs.push([
  "slow scroll",
  await scenario(page, state, "slow", 6, async () => void (await page.mouse.wheel(0, 40)), 200),
]);

// Fast: 16 ms cadence, alternating direction so the panel never sits at its end
// (a stopped scroller paints nothing and would flatter the numbers).
runs.push([
  "fast scroll",
  await scenario(
    page,
    state,
    "fast",
    8,
    async (i) => {
      state.pendingWheelAt = performance.now();
      // Not awaited: the protocol round trip is slower than the cadence we want
      // to imitate, and a real trackpad does not wait for an ack either.
      void page.mouse.wheel(0, i % 2 === 0 ? 240 : -240).catch(() => {});
    },
    16,
  ),
]);

// A scroll flood keeps frames in flight for a while; an "isolated" wheel is only
// isolated once nothing has arrived for a while.
async function untilQuiet(ms: number): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    if (performance.now() - state.lastAt > ms) return;
    await page.waitForTimeout(50);
  }
}

// Time from one isolated wheel to the first frame. Measuring this during a
// continuous scroll is meaningless: a frame is always already in flight.
async function coldWheelLatency(): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    await untilQuiet(800);
    state.latencies = [];
    state.pendingWheelAt = performance.now();
    await page.mouse.wheel(0, 80);
    const deadline = performance.now() + 2000;
    while (state.latencies.length === 0 && performance.now() < deadline) await page.waitForTimeout(5);
    if (state.latencies.length) out.push(state.latencies[0]!);
    state.pendingWheelAt = 0;
  }
  return out;
}

// Zero frames while scrolling means the wheel never hit a scroller: the numbers
// below would be silently meaningless, so this is a failure, not a report.
const fast = runs.find(([name]) => name === "fast scroll")![1];
if (fast.frames === 0) {
  console.error("FAIL: no frames during the fast scroll — nothing scrolled");
  await browser.close();
  process.exit(1);
}

const cold = median(await coldWheelLatency());

console.log(`target: ${URL_ARG}`);
console.log(`throttle: ${THROTTLE ? "10 Mbit/s, 80 ms" : "off"}`);
console.log("scenario      sec   frames   fps   Mb/s  bytes/frame  maxgap  age med/p95");
for (const [name, sample] of runs) {
  const fps = sample.frames / sample.seconds;
  const mbit = (sample.bytes * 8) / 1e6 / sample.seconds;
  const perFrame = sample.frames ? Math.round(sample.bytes / sample.frames) : 0;
  console.log(
    `${name.padEnd(12)} ${sample.seconds.toFixed(1).padStart(4)} ${String(sample.frames).padStart(8)} ` +
      `${fps.toFixed(0).padStart(5)} ${mbit.toFixed(2).padStart(6)} ${String(perFrame).padStart(12)} ` +
      `${String(Math.round(sample.maxGap)).padStart(7)} ` +
      `${String(median(sample.ages)).padStart(9)}/${String(p95(sample.ages)).padEnd(5)}`,
  );
}
console.log(`single wheel → first frame: ${cold} ms (median of 5)`);

await browser.close();
