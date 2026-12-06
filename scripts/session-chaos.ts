/**
 * Session chaos gate: the ways a visitor's demo can be handed over, interrupted
 * or duplicated.
 *
 * It starts its own supervisor on a spare port with short pool timers (an intro
 * card ages after 3 s instead of a minute, engines bind from 4401), so it never
 * touches the dev instance and does not wait minutes for anything. Every
 * scenario presses real buttons in real tabs; nothing is asserted from logs
 * alone except "how many browsers were started".
 *
 * Usage: `bun run chaos [--only 1,3]`. Exit code 1 if any scenario fails.
 */
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

const ROOT = `${import.meta.dir}/..`;
const PORT = 4181;
const FIRST_ENGINE_PORT = 4401;
const SITE = `http://127.0.0.1:${PORT}`;
const SHOTS = `${ROOT}/.data/chaos`;
const INTRO_REUSE_MS = 3_000;
const only = (() => {
  const at = process.argv.indexOf("--only");
  if (at < 0) return null;
  return new Set(process.argv[at + 1]?.split(",") ?? []);
})();
const wanted = (name: string) => !only || only.has(name);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(
  check: () => Promise<T | null | undefined | false>,
  ms: number,
  label: string,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms}ms: ${label}`);
    await sleep(150);
  }
}

/* ---------- supervisor under test ---------- */

const log: string[] = [];
/** A holder, not a `let`: the process is started inside a function and stopped outside it. */
const child: { proc: ReturnType<typeof Bun.spawn> | null } = { proc: null };

async function startSupervisor(env: Record<string, string> = {}): Promise<void> {
  child.proc = Bun.spawn(["bun", "run", "src/web/supervisor.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DEMO_FIRST_PORT: String(FIRST_ENGINE_PORT),
      MAX_SESSIONS: "5",
      INTRO_REUSE_MS: String(INTRO_REUSE_MS),
      VOICE_TTS: "off",
      // The pointer layer adds ~300 ms per action; this gate measures handovers
      // and a busy card, not the show.
      CRM_POINTER: "0",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  for (const stream of [child.proc.stdout, child.proc.stderr]) {
    void (async () => {
      const reader = (stream as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let rest = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        rest += decoder.decode(value, { stream: true });
        const lines = rest.split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) log.push(line);
      }
    })().catch(() => {});
  }
  await until(async () => (await fetch(SITE).then((r) => r.ok).catch(() => false)), 20_000, "supervisor up");
}

async function stopSupervisor(): Promise<void> {
  if (!child.proc) return;
  child.proc.kill();
  await child.proc.exited.catch(() => {});
  child.proc = null;
  // Its engines are stopped by its own shutdown; the port must be free again
  // before the next scenario binds it.
  await until(async () => !(await fetch(SITE).then(() => true).catch(() => false)), 15_000, "supervisor gone");
}

/** Each scenario gets a clean pool: its own supervisor, its own log, its own ports. */
async function withSupervisor<T>(env: Record<string, string>, run: () => Promise<T>): Promise<T> {
  log.length = 0;
  await startSupervisor(env);
  try {
    return await run();
  } finally {
    await stopSupervisor();
  }
}

const enginesStarted = (): number => log.filter((line) => line.includes("ready on")).length;
const reuses = (): number => log.filter((line) => line.includes("reuses")).length;

/* ---------- pages ---------- */

type Tab = { ctx: BrowserContext; page: Page };

/**
 * Instruments the page before its own script runs: the socket is kept reachable
 * so a scenario can drop it, and the agent's "turn started" line is a flag, so a
 * scenario can close a tab in the middle of a turn instead of guessing a delay.
 */
const instrument = () => {
  const w = window as unknown as {
    __busy: boolean;
    __reassign: number;
    __msgs: string[];
    __sockets: WebSocket[];
  };
  w.__busy = false;
  w.__reassign = 0;
  w.__msgs = [];
  w.__sockets = [];
  const Native = w as unknown as { WebSocket: typeof WebSocket };
  const Original = Native.WebSocket;
  const Wrapped = function (url: string, protocols?: string | string[]) {
    const socket = protocols ? new Original(url, protocols) : new Original(url);
    w.__sockets.push(socket);
    socket.addEventListener("message", (event: MessageEvent) => {
      if (typeof event.data !== "string") return;
      try {
        const message = JSON.parse(event.data) as { type?: string; busy?: boolean };
        if (message.type === "turn" && message.busy) w.__busy = true;
        if (message.type === "reassign") w.__reassign += 1;
        const seen = message as { type?: string; code?: string; language?: string; session?: string };
        if (["hello", "language", "session"].includes(seen.type ?? "") && w.__msgs.length < 20) {
          w.__msgs.push(`${seen.type}:${seen.language ?? seen.session ?? seen.code ?? ""}`);
        }
      } catch {
        // not ours
      }
    });
    return socket;
  } as unknown as typeof WebSocket;
  Wrapped.prototype = Original.prototype;
  Object.assign(Wrapped, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  Native.WebSocket = Wrapped;
};

async function openPage(browser: Browser, label: string, copiedId?: string): Promise<Tab> {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, locale: "en-US" });
  await ctx.addInitScript(instrument);
  // A duplicated tab copies storage, so its id is the first tab's id.
  if (copiedId) {
    await ctx.addInitScript((id: string) => {
      try {
        sessionStorage.setItem("cedric-demo-session", id);
      } catch {
        // storage blocked: the page will make its own id
      }
    }, copiedId);
  }
  const page = await ctx.newPage();
  await page.goto(SITE, { waitUntil: "domcontentloaded" });
  await until(() => page.evaluate(() => document.body.classList.contains("ready")), 20_000, `${label}: hello`);
  return { ctx, page };
}

const view = (page: Page) =>
  page.evaluate(() => {
    const text = (id: string) => document.getElementById(id)?.textContent?.trim() ?? "";
    const agents = [...document.querySelectorAll("#log .msg.agent")].map((node) => (node.textContent ?? "").trim());
    return {
      title: text("intro-title"),
      button: text("start"),
      card: !(document.getElementById("intro") as HTMLElement).hidden,
      lines: document.querySelectorAll("#log .msg").length,
      agent: agents.at(-1) ?? "",
      state: text("state"),
      lang: (document.getElementById("language") as HTMLSelectElement | null)?.value ?? "",
      langIntro: (document.getElementById("language-intro") as HTMLSelectElement | null)?.value ?? "",
      muted: document.getElementById("voice")?.getAttribute("aria-pressed") === "true",
      id: (sessionStorage.getItem("cedric-demo-session") ?? "").slice(0, 8),
      painted: document.getElementById("screen")?.classList.contains("painted") === true,
    };
  });

const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/${name}.png` }).catch(() => {});

async function start(page: Page, label = "tab"): Promise<void> {
  await page.locator("#start").click();
  await until(
    async () => {
      const current = await view(page);
      return current.painted && !current.card;
    },
    30_000,
    `${label}: first frame`,
  );
  // The greeting is the demo's first line; every scenario counts lines after it.
  await until(async () => (await view(page)).agent.length > 0, 20_000, "greeting");
}

async function ask(page: Page, line: string): Promise<string> {
  const before = (await view(page)).agent;
  await page.fill("#say", line);
  await page.press("#say", "Enter");
  return until(
    async () => {
      const agent = (await view(page)).agent;
      return agent && agent !== before ? agent : null;
    },
    90_000,
    "agent answer",
  );
}

/* ---------- scenarios ---------- */

type Result = { name: string; ok: boolean; detail: string };

/** A turn is running when the tab closes: the next visitor must still get Home. */
async function turnInFlight(browser: Browser): Promise<Result> {
  if (!process.env.OPENROUTER_API_KEY) return { name: "1 turn in flight", ok: true, detail: "skipped: no OPENROUTER_API_KEY" };
  const a = await openPage(browser, "A");
  await start(a.page, "A");
  await a.page.fill("#say", "Open Contacts");
  await a.page.press("#say", "Enter");
  await until(() => a.page.evaluate(() => (window as unknown as { __busy: boolean }).__busy), 30_000, "turn started");
  await a.ctx.close(); // mid-turn: the engine is still working for a page that is gone
  await sleep(6_500);

  const b = await openPage(browser, "B");
  const before = await view(b.page);
  await shot(b.page, "1-preview");
  await start(b.page, "B");
  const answer = await ask(b.page, "Which page is open right now? Answer with the page name only.");
  await shot(b.page, "1-started");

  const ok = before.card && before.lines === 0 && /home/i.test(answer) && !/contact/i.test(answer);
  return {
    name: "1 turn in flight",
    ok,
    detail: `before Start: card=${before.card} lines=${before.lines}; answer "${answer.slice(0, 60)}"`,
  };
}

/** A new visit starts from defaults: language, voice, chat and Home. */
async function inheritance(browser: Browser): Promise<Result> {
  const a = await openPage(browser, "A");
  await a.page.selectOption("#language-intro", "de");
  await start(a.page, "A");
  // The voice control only exists in the running panel; muting it is the state
  // that used to survive into the next visitor's demo.
  await a.page.locator("#voice").click();
  const aViews = await view(a.page);
  await sleep(800);
  await a.ctx.close();
  await sleep(6_500);

  const b = await openPage(browser, "B");
  const before = await view(b.page);
  await start(b.page, "B");
  await sleep(800);
  const after = await view(b.page);
  await shot(b.page, "2-started");

  const msgs = await b.page.evaluate(() => (window as unknown as { __msgs: string[] }).__msgs);
  const ok =
    aViews.muted &&
    before.card &&
    before.lines === 0 &&
    before.lang === "en" &&
    before.title === "Talk to the EspoCRM agent" &&
    before.button === "Start" &&
    !before.muted &&
    /^hi\b/i.test(after.agent);
  return {
    name: "2 inheritance",
    ok,
    detail: `A: de+muted; B: lang=${before.lang} title="${before.title}" muted=${before.muted} lines=${before.lines} greeting "${after.agent.slice(0, 30)}" msgs ${JSON.stringify(msgs.slice(0, 6))}`,
  };
}

/** The socket drops but the page does not: same visit, same engine, same chat. */
async function socketDrop(browser: Browser): Promise<Result> {
  const a = await openPage(browser, "A");
  await start(a.page, "A");
  await sleep(600);
  const before = await view(a.page);
  const engines = enginesStarted();
  await a.page.evaluate(() => (window as unknown as { __sockets: WebSocket[] }).__sockets.at(-1)?.close());
  await until(async () => (await view(a.page)).state === "live", 20_000, "reconnected");
  await sleep(1_200);
  const after = await view(a.page);
  await shot(a.page, "3-reconnected");

  const ok =
    after.id === before.id &&
    after.lines === before.lines &&
    !after.card &&
    enginesStarted() === engines;
  return {
    name: "3 socket drop",
    ok,
    detail: `id ${before.id}→${after.id}; lines ${before.lines}→${after.lines}; card=${after.card}; engines ${engines}→${enginesStarted()}`,
  };
}

/** Five cards nobody started must not lock the sixth visitor out. */
async function parkedTabs(browser: Browser): Promise<Result> {
  const tabs: Tab[] = [];
  for (let i = 0; i < 5; i += 1) tabs.push(await openPage(browser, `P${i}`));
  await sleep(INTRO_REUSE_MS + 1_500);
  const sixth = await openPage(browser, "P5");
  await sleep(1_500);
  const evicted = (await Promise.all(tabs.map(async (tab) => (await view(tab.page)).state))).filter((state) =>
    /ready when you are/i.test(state),
  ).length;
  const six = await view(sixth.page);
  await shot(sixth.page, "4a-sixth");
  for (const tab of [...tabs, sixth]) await tab.ctx.close();

  const ok = !/busy/i.test(six.title) && six.card && evicted >= 1 && enginesStarted() <= 5;
  return {
    name: "4a parked tabs",
    ok,
    detail: `sixth: title="${six.title}" card=${six.card}; cards evicted=${evicted}; engines started=${enginesStarted()}`,
  };
}

/** Five real demos hold every slot: the sixth waits and then takes a freed one. */
async function busyThenSlot(browser: Browser): Promise<Result> {
  const live: Tab[] = [];
  for (let i = 0; i < 5; i += 1) {
    const tab = await openPage(browser, `L${i}`);
    await start(tab.page, `L${i}`);
    live.push(tab);
  }
  const sixth = await openPage(browser, "L5");
  const busyAt = Date.now();
  const busy = await until(
    async () => {
      const current = await view(sixth.page);
      return /busy/i.test(current.title) ? current : null;
    },
    30_000,
    "busy card",
  );
  await shot(sixth.page, "4b-busy");
  // Pressing Start while busy is a promise to start once a slot is free.
  await sixth.page.locator("#start").click();
  const first = live[0];
  if (!first) throw new Error("no live tab to end");
  await first.page.locator("#end").click();
  const started = await until(
    async () => {
      const current = await view(sixth.page);
      return !current.card && current.lines > 0 ? current : null;
    },
    60_000,
    "sixth gets the freed slot",
  );
  await shot(sixth.page, "4b-granted");
  const ok = busy.card && started.lines > 0;
  for (const tab of [...live, sixth]) await tab.ctx.close();
  return {
    name: "4b busy then slot",
    ok,
    detail: `sixth waited ${Date.now() - busyAt}ms for a slot, then live: lines=${started.lines} state=${started.state}`,
  };
}

/** A duplicated tab carries the first tab's id: it must get a demo of its own. */
async function duplicateTab(browser: Browser): Promise<Result> {
  const a = await openPage(browser, "D-A");
  await start(a.page, "D-A");
  const before = await view(a.page);
  const fullId = await a.page.evaluate(() => sessionStorage.getItem("cedric-demo-session") ?? "");
  const b = await openPage(browser, "D-B", fullId);
  await sleep(1_500);
  const bView = await view(b.page);
  const sent = await b.page.evaluate(() => (window as unknown as { __reassign: number }).__reassign);
  const aAfter = await view(a.page);
  await shot(b.page, "5-duplicate");
  await a.ctx.close();
  await b.ctx.close();

  const ok =
    sent >= 1 &&
    bView.card &&
    bView.id !== before.id &&
    aAfter.id === before.id &&
    aAfter.lines === before.lines &&
    !aAfter.card;
  return {
    name: "5 duplicate tab",
    ok,
    detail: `B sent away ${sent}x, id ${before.id}→${bView.id}; A kept id=${aAfter.id} lines=${aAfter.lines} card=${aAfter.card}`,
  };
}

/** Two reloads in a row: a new visit each time, the same warm engine, no handover. */
async function doubleReload(browser: Browser): Promise<Result> {
  const a = await openPage(browser, "R");
  await start(a.page, "R");
  const before = await view(a.page);
  const engines = enginesStarted();
  for (let i = 0; i < 2; i += 1) {
    await a.page.reload({ waitUntil: "domcontentloaded" });
    await until(() => a.page.evaluate(() => document.body.classList.contains("ready")), 20_000, "reload hello");
    await sleep(600);
  }
  const reassigned = await a.page.evaluate(() => (window as unknown as { __reassign: number }).__reassign);
  const after = await view(a.page);
  await shot(a.page, "6-after-reloads");
  await a.ctx.close();

  const ok = reassigned === 0 && after.id === before.id && after.card && after.lines === 0 && enginesStarted() === engines;
  return {
    name: "6 double reload",
    ok,
    detail: `reassigned=${reassigned}; id ${before.id}→${after.id}; card=${after.card} lines=${after.lines}; engines ${engines}→${enginesStarted()}`,
  };
}

/** Start → End three times in one tab: one greeting per visit, no new browser. */
async function startEndLoop(browser: Browser): Promise<Result> {
  const a = await openPage(browser, "S");
  const lines: number[] = [];
  let engines = 0;
  for (let i = 0; i < 3; i += 1) {
    await start(a.page, `S${i}`);
    // The first engine exists by now; every later visit must reuse it.
    if (i === 0) {
      await sleep(300);
      engines = enginesStarted();
    }
    lines.push((await view(a.page)).lines);
    await a.page.locator("#end").click();
    await until(async () => (await view(a.page)).card, 10_000, "thanks card");
    await sleep(400);
  }
  await start(a.page, "S3");
  await sleep(300);
  const final = await view(a.page);
  await shot(a.page, "7-restarted");
  await a.ctx.close();

  const ok = lines.every((count) => count === 1) && final.lines === 1 && enginesStarted() === engines;
  return {
    name: "7 start/end x3",
    ok,
    detail: `lines per visit ${JSON.stringify(lines)}; engines ${engines}→${enginesStarted()}`,
  };
}

/* ---------- run ---------- */

await Bun.$`mkdir -p ${SHOTS}`.quiet();
const browser = await chromium.launch();
const results: Result[] = [];
const scenarios: Array<[string, Record<string, string>, (b: Browser) => Promise<Result>]> = [
  ["1", {}, turnInFlight],
  ["2", {}, inheritance],
  ["3", {}, socketDrop],
  // The parked-card rule needs cards that are old enough to be taken; the busy
  // path needs cards that are *not*, so the two run with their own window.
  ["4a", { INTRO_REUSE_MS: "3000" }, parkedTabs],
  ["4b", { INTRO_REUSE_MS: "60000" }, busyThenSlot],
  ["5", {}, duplicateTab],
  ["6", {}, doubleReload],
  ["7", {}, startEndLoop],
];

try {
  for (const [name, env, scenario] of scenarios) {
    if (!wanted(name)) continue;
    process.stdout.write(`… ${name}\n`);
    try {
      results.push(await withSupervisor(env, () => scenario(browser)));
    } catch (error) {
      // The pool's own log is the only witness of what the browser could not show.
      console.log(log.slice(-25).map((line) => `    ${line}`).join("\n"));
      results.push({ name, ok: false, detail: `threw: ${(error as Error).message.slice(0, 160)}` });
    }
  }
} finally {
  await browser.close();
}

let failed = 0;
for (const result of results) {
  if (!result.ok) failed += 1;
  console.log(`${result.ok ? "PASS" : "FAIL"}  ${result.name.padEnd(20)} ${result.detail}`);
}
console.log(`\n${results.length - failed}/${results.length} scenarios passed; screenshots in .data/chaos`);
process.exit(failed ? 1 : 0);
