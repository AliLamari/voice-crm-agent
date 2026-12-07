import { config } from "./config";
import {
  fits,
  grant,
  pickEngine,
  recycle,
  refund,
  splitBudget,
  type ChoiceLimits,
  type EngineFacts,
  type Health,
  type Pool,
  type Share,
} from "./pool";
import { indexHtml } from "./page";
import { VAD_FILES } from "./vad";

/**
 * One demo per visitor without sharing a byte of state.
 *
 * Each visitor gets its own server process — its own Chromium, conversation,
 * stream and budgets — and this supervisor only does three things: serve the
 * page, route `/ws` to that visitor's process, and recycle processes nobody is
 * using. Isolation is the point: a bug or a crash in one demo cannot touch
 * another, and the engine itself is untouched, so what works for one visitor
 * works for each of them.
 *
 * The cost is memory: a Chromium per *active* demo. A visitor who never presses
 * Start still gets a warm engine (the page opens the socket on load), and a demo
 * nobody touches is stopped and pays for no browser at all.
 */

const MAX_SESSIONS = Math.max(1, Number(process.env.MAX_SESSIONS ?? 5) || 5);
const IDLE_MINUTES = Math.max(1, Number(process.env.IDLE_MINUTES ?? 10) || 10);
/** A tab left open overnight must not hold a browser: no turn for 30 min. */
const IDLE_ACTIVITY_MINUTES = 30;
/** An ended demo frees its slot quickly, even with the tab still open. */
const ENDED_MINUTES = 2;
/** An engine spawned for an intro nobody started. */
const INTRO_MINUTES = 15;
const PORT = config.port;
const ALLOWED_ORIGINS = config.allowedOrigins;
const SERVER = "src/web/server.ts";
/** Tests run a second supervisor: it must not fight the dev one for ports. */
const FIRST_PORT = Number(process.env.DEMO_FIRST_PORT ?? 4301) || 4301;
const LIMITS = {
  idleMs: IDLE_MINUTES * 60_000,
  endedMs: ENDED_MINUTES * 60_000,
  idleActivityMs: IDLE_ACTIVITY_MINUTES * 60_000,
  introMs: INTRO_MINUTES * 60_000,
};

type Viewer = { close(code?: number, reason?: string): void };
type ChildState = "intro" | "live" | "ended" | "unknown";

type Child = {
  id: string;
  port: number;
  token: string;
  proc: ReturnType<typeof Bun.spawn>;
  lastSeen: number;
  bornAt: number;
  endedAt: number | null;
  /** What the engine last reported; drives eviction and reuse. */
  state: ChildState;
  /** Proxied viewers. One slot = one user: zero here means the slot is free. */
  viewers: number;
  sockets: Set<Viewer>;
  /** Reserved by a visitor while the engine is being reset for them. */
  claiming: boolean;
  /** Consecutive /__health misses: a hung engine must not hold a slot forever. */
  healthFails: number;
  /** What this engine was granted from the day's pool; the unused part comes back. */
  share: Share;
  /** The UTC day that grant belongs to: yesterday's leftovers are not today's. */
  grantDay: string;
  /** The grant is returned once: stop, a crash and a failed spawn all reach it. */
  gaveBack: boolean;
};

/** A closed tab is not reusable the instant its socket drops: a reload has the
 * same shape, and stealing the engine from under it would restart its page. */
const FREE_GRACE_MS = 5_000;
/** An ended demo held open on its "thanks" card can hand its slot over after this. */
const ENDED_REUSE_MS = 30_000;
/** A tab that never pressed Start keeps a browser only for this long. */
const INTRO_REUSE_MS = Math.max(1_000, Number(process.env.INTRO_REUSE_MS ?? 60_000) || 60_000);
/** Two misses in a row (each with its own timeout) is a hung engine, not a blip. */
const HEALTH_MISSES = 2;
const CHOICE_LIMITS: ChoiceLimits = {
  freeGraceMs: FREE_GRACE_MS,
  endedReuseMs: ENDED_REUSE_MS,
  introReuseMs: INTRO_REUSE_MS,
};

const children = new Map<string, Child>();
/**
 * Every live process, by port: the pid file, the reaper and shutdown are all
 * about a process, while the id is only a routing key that a reuse changes.
 */
const spawned = new Map<number, Child>();
const starting = new Map<string, Promise<Child | null>>();
const usedPorts = new Set<number>();
const stopping = new Set<Child>();
let shuttingDown = false;

const short = (id: string) => id.replace(/-/g, "").slice(0, 6);

function nextPort(): number {
  for (let port = FIRST_PORT; port < FIRST_PORT + 200; port += 1) {
    if (!usedPorts.has(port)) {
      usedPorts.add(port);
      return port;
    }
  }
  throw new Error("no free port for a demo");
}

/** The shared wallet, split fairly: no single visitor can spend the whole day. */
const perDemoTurns = splitBudget(config.voice.dailyTurns, MAX_SESSIONS);
const perDemoChars = splitBudget(config.voice.dailyChars, MAX_SESSIONS);

/**
 * The day's wallet itself: the ceiling is per demo, but the ledger is the
 * supervisor's. A port keeps its engine across recycles, so a per-port ledger
 * meant one busy slot was dead for the rest of the day while four others sat
 * idle — the visitor read "the demo's voice budget for today is used up".
 */
const POOL_FILE = ".data/voice-pool.json";
const todayKey = (now = Date.now()): string => new Date(now).toISOString().slice(0, 10);
const pool: Pool = { turns: config.voice.dailyTurns, chars: config.voice.dailyChars };
let poolDay = todayKey();

function savePool(): void {
  void Bun.write(POOL_FILE, JSON.stringify({ day: poolDay, ...pool })).catch(() => {});
}

/** Loads today's remaining budget; a stored day that is over starts a new one. */
async function loadPool(): Promise<void> {
  const saved = (await Bun.file(POOL_FILE)
    .json()
    .catch(() => null)) as { day?: string; turns?: number; chars?: number } | null;
  if (saved?.day === poolDay && Number.isFinite(saved.turns) && Number.isFinite(saved.chars)) {
    pool.turns = Math.max(0, Math.floor(saved.turns!));
    pool.chars = Math.max(0, Math.floor(saved.chars!));
  }
}

/** A new UTC day resets the wallet; an engine born before midnight keeps its grant. */
function rollPool(): void {
  const day = todayKey();
  if (day === poolDay) return;
  poolDay = day;
  pool.turns = config.voice.dailyTurns;
  pool.chars = config.voice.dailyChars;
}

/** One engine's spend, as the engine itself recorded it. */
async function usedOf(port: number, day: string): Promise<Share> {
  const saved = (await Bun.file(`.data/usage-${port}.json`)
    .json()
    .catch(() => null)) as
    | { turns?: { day?: string; used?: number }; chars?: { day?: string; used?: number } }
    | null;
  const used = (part: { day?: string; used?: number } | undefined): number =>
    part?.day === day && Number.isFinite(part.used) ? Math.max(0, Math.floor(part.used!)) : 0;
  return { turns: used(saved?.turns), chars: used(saved?.chars) };
}

/** Hands the unused part of a grant back to the day, once per engine. */
async function giveBack(child: Child): Promise<void> {
  if (child.gaveBack) return;
  child.gaveBack = true;
  // A demo that outlived its day returns nothing: its grant came from a wallet
  // that no longer exists.
  if (child.grantDay !== poolDay) return;
  const returned = refund(pool, child.share, await usedOf(child.port, child.grantDay));
  savePool();
  console.log(
    `demo ${short(child.id)} returned ${returned.turns} turns, ${returned.chars} chars; day has ${pool.turns} turns left`,
  );
}

/** What this supervisor started, so a hard restart does not orphan browsers. */
const PID_FILE = ".data/demo-pids";
const writePids = () =>
  Bun.write(PID_FILE, [...spawned.values()].map((child) => `${child.proc.pid}:${child.port}`).join("\n")).catch(() => {});

function pipeLogs(child: Child): void {
  const prefix = `[demo ${short(child.id)}]`;
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += decoder.decode(value, { stream: true });
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) console.log(`${prefix} ${line}`);
    }
    if (rest.trim()) console.log(`${prefix} ${rest}`);
  };
  void pump(child.proc.stdout as ReadableStream<Uint8Array>).catch(() => {});
  void pump(child.proc.stderr as ReadableStream<Uint8Array>).catch(() => {});
}

/** Keeps `child.state` honest between health polls: only session lines matter. */
function noteState(child: Child, raw: string): void {
  if (!raw.includes('"session"')) return;
  try {
    const message = JSON.parse(raw) as { type?: string; state?: string; session?: string };
    const state = message.type === "session" ? message.state : message.type === "hello" ? message.session : undefined;
    if (state !== "intro" && state !== "live" && state !== "ended") return;
    child.state = state;
    if (state === "ended") child.endedAt ??= Date.now();
    else child.endedAt = null;
  } catch {
    // Not a message of ours: the page still gets the bytes untouched.
  }
}

const healthOf = async (port: number): Promise<Health | null> =>
  fetch(`http://127.0.0.1:${port}/__health`, { signal: AbortSignal.timeout(5_000) })
    .then((response) => (response.ok ? (response.json() as Promise<Health>) : null))
    .catch(() => null);

/** Spawns one engine and waits until it can stream a page. */
async function spawn(id: string): Promise<Child | null> {
  // In-flight spawns count too: three sockets arriving together would all see
  // an empty map, all pass the check and all get a browser.
  if (!fits(children.size + starting.size, MAX_SESSIONS)) return null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const port = nextPort();
    const token = crypto.randomUUID();
    const started = Date.now();
    rollPool();
    const share = grant(pool, { turns: perDemoTurns, chars: perDemoChars });
    savePool();
    // The engine keeps its own spend in this file and reads it at boot. A port
    // carries its profile across recycles, so the ledger is reset here: the
    // grant above is what this demo may spend, not what the port spent an hour
    // ago. Without this a recycled slot started already out of budget.
    void Bun.write(
      `.data/usage-${port}.json`,
      JSON.stringify({ turns: { day: poolDay, used: 0 }, chars: { day: poolDay, used: 0 } }),
    );
    const proc = Bun.spawn(["bun", "run", SERVER], {
      cwd: `${import.meta.dir}/../..`,
      env: {
        ...process.env,
        PORT: String(port),
        DEMO_TOKEN: token,
        // A profile per port keeps the login warm across recycles; the wallet is
        // per instance, so the file must be too or five processes fight over it.
        BROWSER_PROFILE: `.browser-profile-demo-${port}`,
        VOICE_USAGE_FILE: `.data/usage-${port}.json`,
        // Visitors see the agent's arrow and click wave. A gate that measures
        // timings sets CRM_POINTER=0 before starting this supervisor.
        CRM_POINTER: process.env.CRM_POINTER ?? "1",
        VOICE_DAILY_TURNS: String(share.turns),
        VOICE_DAILY_CHARS: String(share.chars),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const child: Child = {
      id,
      port,
      token,
      proc,
      lastSeen: Date.now(),
      bornAt: Date.now(),
      endedAt: null,
      state: "intro",
      viewers: 0,
      sockets: new Set(),
      claiming: false,
      healthFails: 0,
      share,
      grantDay: poolDay,
      gaveBack: false,
    };
    spawned.set(port, child);
    void writePids();
    pipeLogs(child);

    const deadline = Date.now() + 45_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) break;
      const health = await healthOf(port);
      if (health?.ready) {
        ready = true;
        break;
      }
      await Bun.sleep(300);
    }
    if (ready) {
      // Registered as ready only now: a second tab that arrives during startup
      // waits for the same promise instead of talking to a dead page.
      children.set(id, child);
      console.log(`demo ${short(id)} ready on :${port} in ${Date.now() - started}ms`);
      return child;
    }
    console.log(`demo ${short(id)} did not come up on :${port} in ${Date.now() - started}ms`);
    await giveBack(child);
    try {
      proc.kill();
    } catch {
      // already gone
    }
    await proc.exited.catch(() => {});
    spawned.delete(port);
    usedPorts.delete(port);
    void writePids();
  }
  return null;
}

async function ensure(id: string): Promise<Child | null> {
  const existing = children.get(id);
  if (existing && existing.proc.exitCode === null) return existing;
  if (existing) {
    children.delete(id);
    usedPorts.delete(existing.port);
  }
  const pending = starting.get(id);
  if (pending) return pending;
  const job = allocate(id).finally(() => starting.delete(id));
  starting.set(id, job);
  return job;
}

/**
 * One slot, one user. A warm engine with no viewer is handed to the next
 * visitor (reset to Home, new local session) before a new browser is started;
 * an ended demo still on its thanks card can do the same after a grace period.
 * A new process is the last resort, and "busy" the last.
 */
async function allocate(id: string): Promise<Child | null> {
  const engines: EngineFacts[] = [...children.values()].map((child) => ({
    port: child.port,
    state: child.state,
    viewers: child.viewers,
    claiming: child.claiming,
    stopping: stopping.has(child),
    alive: child.proc.exitCode === null,
    bornAt: child.bornAt,
    lastSeen: child.lastSeen,
    endedAt: child.endedAt,
  }));
  const choice = pickEngine(engines, children.size + starting.size, MAX_SESSIONS, Date.now(), CHOICE_LIMITS);
  if (choice.kind === "spawn") return spawn(id);
  if (choice.kind === "busy") return null;

  for (const port of choice.ports) {
    const child = [...children.values()].find((candidate) => candidate.port === port);
    if (child && (await rebind(child, id))) return child;
  }
  // Every candidate refused the reset: a new engine still beats the busy card,
  // and spawn() re-checks the cap itself.
  return spawn(id);
}

/** Gives an existing engine to a new visitor: drop its local session, go Home. */
async function rebind(child: Child, id: string): Promise<boolean> {
  child.claiming = true;
  const previous = child.id;
  try {
    for (const socket of child.sockets) {
      try {
        socket.close(4001, "demo reused");
      } catch {
        // already closed
      }
    }
    child.sockets.clear();
    child.viewers = 0;
    const response = await fetch(`http://127.0.0.1:${child.port}/__reset`, {
      method: "POST",
      headers: { "x-demo-token": child.token },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (!response?.ok) return false;
    children.delete(previous);
    child.id = id;
    child.state = "intro";
    child.endedAt = null;
    child.lastSeen = Date.now();
    // Born again for this visitor: an engine that spent an hour in the pool is
    // not an "intro nobody started" the moment it is handed over.
    child.bornAt = Date.now();
    children.set(id, child);
    console.log(`demo ${short(id)} reuses :${child.port} (was ${short(previous)})`);
    return true;
  } finally {
    child.claiming = false;
  }
}

/** Gives the CRM back (the engine deletes what this demo created), then kills it. */
async function stop(child: Child): Promise<void> {
  if (stopping.has(child)) return;
  stopping.add(child);
  for (const socket of child.sockets) {
    try {
      socket.close(4001, "demo stopped");
    } catch {
      // already closed
    }
  }
  child.sockets.clear();
  child.viewers = 0;
  children.delete(child.id);
  spawned.delete(child.port);
  try {
    await fetch(`http://127.0.0.1:${child.port}/__end`, {
      method: "POST",
      headers: { "x-demo-token": child.token },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    // A hung engine is still killed below; its records are the price.
  }
  try {
    child.proc.kill();
  } catch {
    // already gone
  }
  // The port is free only when the process is: handing it to a new engine
  // earlier made the new one fail to bind and the visitor saw "busy".
  const gone = await Promise.race([child.proc.exited.then(() => true), Bun.sleep(5_000).then(() => false)]).catch(() => false);
  if (!gone) {
    // A hung engine still holds its port; killing it hard is the only way to
    // hand that port to the next visitor.
    try {
      child.proc.kill("SIGKILL");
    } catch {
      // already gone
    }
    await child.proc.exited.catch(() => {});
  }
  await giveBack(child);
  usedPorts.delete(child.port);
  stopping.delete(child);
  void writePids();
  console.log(`demo ${short(child.id)} stopped (:${child.port})`);
}

/** Recycles demos nobody is using; a browser per idle tab is not free. */
setInterval(() => {
  const now = Date.now();
  for (const child of [...children.values()]) {
    if (child.proc.exitCode !== null) {
      children.delete(child.id);
      spawned.delete(child.port);
      usedPorts.delete(child.port);
      void giveBack(child);
      void writePids();
      console.log(`demo ${short(child.id)} exited (${child.proc.exitCode})`);
      continue;
    }
    void healthOf(child.port).then((health) => {
      if (!health) {
        child.healthFails += 1;
        // Nothing answers: no endpoint, no viewers, no way back. `stop` frees
        // the slot at once and kills a process that ignores both signals.
        if (child.healthFails >= HEALTH_MISSES) {
          console.log(`demo ${short(child.id)} hangs on :${child.port} (${child.healthFails} missed health checks), recycling`);
          void stop(child);
        }
        return;
      }
      child.healthFails = 0;
      child.state = health.state;
      if (health.state === "ended") child.endedAt ??= now;
      else child.endedAt = null;
      if (health.clients > 0) child.lastSeen = now;
      if (health.lastActiveAt) child.lastSeen = Math.max(child.lastSeen, health.lastActiveAt);
      const verdict = recycle(health, child, now, LIMITS);
      if (verdict === "stop") void stop(child);
    });
  }
}, 15_000);

/** A reload drops its socket before the new one arrives; a duplicate tab does not. */
const RELOAD_GRACE_MS = 300;

type SocketData = {
  id: string;
  /** A page load, not a reconnect: the engine starts a new visit. */
  fresh: boolean;
  child: Child | null;
  upstream: WebSocket | null;
  queue: (string | ArrayBuffer | Uint8Array)[];
};

const server = Bun.serve<SocketData>({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(request, upgrade) {
    const { pathname, searchParams } = new URL(request.url);

    if (pathname === "/ws") {
      // A browser always sends Origin; a local client (tests) may not, and this
      // socket is loopback-only anyway.
      const origin = request.headers.get("origin") ?? "";
      if (origin && !ALLOWED_ORIGINS.has(origin)) return new Response("forbidden", { status: 403 });
      const id = searchParams.get("s") ?? "";
      if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return new Response("session id required", { status: 400 });
      const fresh = searchParams.get("fresh") === "1";
      if (upgrade.upgrade(request, { data: { id, fresh, child: null, upstream: null, queue: [] } })) return;
      return new Response("websocket upgrade failed", { status: 400 });
    }

    if (pathname.startsWith("/vendor/vad/")) {
      const entry = VAD_FILES[pathname.slice("/vendor/vad/".length)];
      if (!entry) return new Response("not found", { status: 404 });
      const vendored = Bun.file(`${import.meta.dir}/../../node_modules/${entry.file}`);
      if (!(await vendored.exists())) return new Response("not found", { status: 404 });
      return new Response(vendored, { headers: { "content-type": entry.type, "cache-control": "public, max-age=86400" } });
    }

    if (pathname.startsWith("/assets/")) {
      const name = pathname.slice("/assets/".length);
      if (!/^[a-z0-9][a-z0-9-]*\.woff2$/.test(name)) return new Response("not found", { status: 404 });
      const font = Bun.file(`${import.meta.dir}/public/assets/${name}`);
      if (!(await font.exists())) return new Response("not found", { status: 404 });
      return new Response(font, { headers: { "content-type": "font/woff2", "cache-control": "public, max-age=86400" } });
    }

    const page = await indexHtml();
    return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  },
  websocket: {
    // Video chunks are deltas; a long queue would show a stale picture. The
    // proxy is one hop on loopback and copies bytes, nothing more.
    backpressureLimit: 1024 * 1024,
    async open(ws) {
      const data = ws.data;
      // No status line here: the page already says "connecting" in the visitor's
      // language, and a raw English one would flash during the spawn.
      // A throw here (no port, spawn failed) must still answer the page; a
      // socket that never says anything is a demo that looks frozen.
      const child = await ensure(data.id).catch(() => null);
      if (!child || ws.readyState !== 1) {
        try {
          ws.send(JSON.stringify({ type: "busy", retryAfter: 60 }));
        } catch {
          // already closed
        }
        setTimeout(() => ws.close(), 2_000);
        return;
      }
      // One engine, one viewer. A second tab with the copied session id would
      // share this browser: doubled voice, two chats in one, one lease. A
      // reload is the same shape on the wire, so give its old socket a moment
      // to close before deciding the id is taken.
      if (child.viewers > 0) {
        const deadline = Date.now() + RELOAD_GRACE_MS;
        while (child.viewers > 0 && Date.now() < deadline) await Bun.sleep(25);
      }
      if (child.viewers > 0) {
        // This tab is a new visit, not a reload: send it off with an id of its
        // own instead of evicting the visitor who is already here.
        try {
          ws.send(JSON.stringify({ type: "reassign", id: crypto.randomUUID() }));
        } catch {
          // already closed; the close code below says the same
        }
        setTimeout(() => ws.close(4002, "session id in use"), 50);
        return;
      }
      data.child = child;
      child.sockets.add(ws);
      child.viewers = child.sockets.size;
      child.lastSeen = Date.now();
      // The engine must hear "this is a new page" itself; without it a reload
      // resumes the session and a running turn lands in the new chat.
      const upstream = new WebSocket(
        `ws://127.0.0.1:${child.port}/ws?token=${child.token}${data.fresh ? "&fresh=1" : ""}`,
      );
      upstream.binaryType = "arraybuffer";
      data.upstream = upstream;
      upstream.addEventListener("open", () => {
        for (const message of data.queue) {
          try {
            upstream.send(message);
          } catch {
            break;
          }
        }
        data.queue = [];
      });
      upstream.addEventListener("message", (event) => {
        if (ws.readyState !== 1) return;
        const data = event.data;
        // A polling lag here would let the pool offer a *live* demo as an empty
        // card, so the session line is read on its way through.
        if (typeof data === "string") noteState(child, data);
        ws.send(data instanceof ArrayBuffer ? new Uint8Array(data) : (data as string));
      });
      upstream.addEventListener("error", () => {
        try {
          ws.close(4001, "demo recycled");
        } catch {
          // already closed
        }
      });
      upstream.addEventListener("close", () => {
        try {
          // A deliberate recycle says so: the page must not reconnect by itself
          // or the freed slot is taken again a second later.
          ws.close(4001, "demo recycled");
        } catch {
          // already closed
        }
      });
    },
    message(ws, raw) {
      const upstream = ws.data.upstream;
      if (!upstream) {
        // The engine may still be starting; a language line sent early must not
        // be lost, and a burst of input is bounded by the queue cap.
        if (ws.data.queue.length < 200) ws.data.queue.push(raw as string | ArrayBuffer | Uint8Array);
        return;
      }
      if (upstream.readyState === WebSocket.OPEN) upstream.send(raw as string | ArrayBuffer | Uint8Array);
      else if (ws.data.queue.length < 200) ws.data.queue.push(raw as string | ArrayBuffer | Uint8Array);
    },
    close(ws) {
      if (ws.data.child) {
        ws.data.child.sockets.delete(ws);
        ws.data.child.viewers = ws.data.child.sockets.size;
        ws.data.child.lastSeen = Date.now();
      }
      try {
        ws.data.upstream?.close();
      } catch {
        // already closed
      }
    },
  },
});

// A previous supervisor killed with SIGKILL leaves its engines behind: they
// hold ports and browsers, and no one would ever reuse them. The pid alone can
// be reused, so the port must answer as a demo too.
const stale = await Bun.file(PID_FILE).text().catch(() => "");
for (const line of stale.split("\n")) {
  const [pidText, portText] = line.trim().split(":");
  const pid = Number(pidText);
  const port = Number(portText);
  if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(port) || port <= 0) continue;
  const health = await healthOf(port);
  if (!health || health.pid !== pid) continue;
  const command = Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="]).stdout.toString();
  if (command.includes("src/web/server.ts")) {
    try {
      process.kill(pid, "SIGTERM");
      console.log(`stopped a leftover demo engine (pid ${pid}, :${port})`);
    } catch {
      // already gone
    }
  }
}
void writePids();
await loadPool();
// The engine that was alive when the day turned over keeps its own clock; the
// ledger here is what the next grant comes from.
rollPool();
savePool();

console.log(
  `supervisor up on http://127.0.0.1:${PORT}: one demo per visitor, up to ${MAX_SESSIONS}, idle ${IDLE_MINUTES} min`,
);
console.log(
  `wallet: ${config.voice.dailyTurns} turns → ${perDemoTurns} per demo, ` +
    `${config.voice.dailyChars} chars → ${perDemoChars} per demo; ` +
    `today left ${pool.turns} turns, ${pool.chars} chars`,
);

const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  server.stop();
  await Promise.all([...spawned.values()].map((child) => stop(child)));
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
