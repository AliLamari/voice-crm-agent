import { chromium, type Browser, type Page } from "playwright";

/**
 * A viewer for the gates: its own server, its own browser profile, and a
 * synthetic silent microphone, so a run never fights the live demo or the
 * speakers. It exposes only what a visitor can do — start, end, type a line —
 * plus the events the page received, which is where the checks read from.
 */

export type Viewer = {
  page: Page;
  /** Types a line and waits for the turn to end, or for a refusal. */
  say: (line: string) => Promise<string[]>;
  /** Start, End or Start again, then waits for the panel to settle. */
  session: (action: "start" | "end" | "again") => Promise<void>;
  /** Events since a marker, as "kind: text". */
  eventsSince: (from: number) => Promise<string[]>;
  eventCount: () => Promise<number>;
  turnCount: () => Promise<number>;
  errorCount: () => Promise<number>;
  close: () => Promise<void>;
};

export async function startViewer(options: { port: number; profile: string }): Promise<Viewer> {
  const base = `http://127.0.0.1:${options.port}`;

  // A leftover server from a crashed run would answer with its own state and
  // make every result a lie.
  const busy = await fetch(base).then(() => true).catch(() => false);
  if (busy) throw new Error(`port ${options.port} is already in use — stop that server first`);

  // `bun src/web/server.ts`, not `bun run`: one process, so SIGKILL frees the port.
  const server = Bun.spawn([process.execPath, "src/web/server.ts"], {
    env: { ...process.env, PORT: String(options.port), BROWSER_PROFILE: options.profile },
    // `HARNESS_LOGS=1` shows the server's own lines, which is the only way to
    // tell a refusal from a turn that ran and said nothing.
    stdout: process.env.HARNESS_LOGS ? "inherit" : "ignore",
    stderr: process.env.HARNESS_LOGS ? "inherit" : "ignore",
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await fetch(base).then((response) => response.ok).catch(() => false)) break;
    await Bun.sleep(300);
  }

  const browser: Browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.addInitScript(() => {
    const w = window as any;
    w.__events = [];
    w.__turns = 0;
    w.__errors = 0;
    w.__speech = 0;

    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      const destination = ctx.createMediaStreamDestination();
      const gain = ctx.createGain();
      gain.gain.value = 0;
      const oscillator = ctx.createOscillator();
      oscillator.connect(gain).connect(destination);
      oscillator.start();
      return destination.stream;
    };

    const proto = WebSocket.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "onmessage")!;
    Object.defineProperty(proto, "onmessage", {
      configurable: true,
      get() {
        return descriptor.get!.call(this);
      },
      set(fn: any) {
        descriptor.set!.call(this, (event: MessageEvent) => {
          if (typeof event.data === "string") {
            try {
              const message = JSON.parse(event.data);
              if (message.type === "event") {
                w.__events.push(`${message.kind}: ${message.text}`);
                if (message.kind === "error") w.__errors += 1;
              }
              if (message.type === "turn" && !message.busy) w.__turns += 1;
              if (message.type === "session") w.__events.push(`session: ${message.state}`);
              if (message.type === "speech") w.__speech += 1;
            } catch {}
          }
          return fn.call(this, event);
        });
      },
    });
  });

  await page.goto(base, { waitUntil: "domcontentloaded" });
  // "live" means the streamed browser is up and logged in, which can take half
  // a minute on a cold profile.
  await page.waitForFunction(() => document.getElementById("state")?.textContent === "live", null, {
    timeout: 180_000,
  });

  const eventCount = () => page.evaluate(() => (window as any).__events.length as number);
  const eventsSince = (from: number) =>
    page.evaluate((at) => (window as any).__events.slice(at) as string[], from);

  return {
    page,
    eventCount,
    eventsSince,
    turnCount: () => page.evaluate(() => (window as any).__turns as number),
    errorCount: () => page.evaluate(() => (window as any).__errors as number),

    // A turn ends with `turn busy:false`, or earlier with a refusal (soft error).
    async say(line: string) {
      const from = await eventCount();
      const before = await page.evaluate(() => [(window as any).__turns as number, (window as any).__errors as number]);
      await page.locator("#say").fill(line);
      await page.locator("#say").press("Enter");
      await page.waitForFunction(
        (start) => {
          const w = window as any;
          return w.__turns > start[0]! || w.__errors > start[1]!;
        },
        before,
        { timeout: 120_000 },
      );
      return eventsSince(from);
    },

    async session(action) {
      if (action === "start") await page.locator("#start").click();
      if (action === "end") await page.locator("#end").click();
      if (action === "again") await page.locator("#again").click();
      await page.waitForTimeout(1200);
    },

    async close() {
      await browser.close();
      server.kill("SIGKILL");
      await server.exited;
    },
  };
}

/** Seeded RNG so a failing run replays exactly. */
export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
