import { config } from "./config";
import { fits, recycle, splitBudget, type Health } from "./pool";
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
const FIRST_PORT = 4301;
const LIMITS = {
  idleMs: IDLE_MINUTES * 60_000,
  endedMs: ENDED_MINUTES * 60_000,
  idleActivityMs: IDLE_ACTIVITY_MINUTES * 60_000,
  introMs: INTRO_MINUTES * 60_000,
};

type Child = {
  id: string;
  port: number;
  token: string;
  proc: ReturnType<typeof Bun.spawn>;
  lastSeen: number;
  bornAt: number;
  endedAt: number | null;
};

const children = new Map<string, Child>();
/** Spawned but not ready yet: the pid file and shutdown must see these too. */
const spawned = new Map<string, Child>();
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
const perDemoTurns = splitBudget(config.voice.dailyTurns, MAX_SESSIONS, 80);
const perDemoChars = splitBudget(config.voice.dailyChars, MAX_SESSIONS, 8_000);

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
        VOICE_DAILY_TURNS: String(perDemoTurns),
        VOICE_DAILY_CHARS: String(perDemoChars),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const child: Child = { id, port, token, proc, lastSeen: Date.now(), bornAt: Date.now(), endedAt: null };
    spawned.set(id, child);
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
    try {
      proc.kill();
    } catch {
      // already gone
    }
    await proc.exited.catch(() => {});
    spawned.delete(id);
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
  const job = spawn(id).finally(() => starting.delete(id));
  starting.set(id, job);
  return job;
}

/** Gives the CRM back (the engine deletes what this demo created), then kills it. */
async function stop(child: Child): Promise<void> {
  if (stopping.has(child)) return;
  stopping.add(child);
  children.delete(child.id);
  spawned.delete(child.id);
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
      spawned.delete(child.id);
      usedPorts.delete(child.port);
      void writePids();
      console.log(`demo ${short(child.id)} exited (${child.proc.exitCode})`);
      continue;
    }
    void healthOf(child.port).then((health) => {
      if (!health) return;
      if (health.state === "ended") child.endedAt ??= now;
      else child.endedAt = null;
      if (health.clients > 0) child.lastSeen = now;
      if (health.lastActiveAt) child.lastSeen = Math.max(child.lastSeen, health.lastActiveAt);
      const verdict = recycle(health, child, now, LIMITS);
      if (verdict === "stop") void stop(child);
    });
  }
}, 15_000);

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
      data.child = child;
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
        ws.send(event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : (event.data as string));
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
      if (ws.data.child) ws.data.child.lastSeen = Date.now();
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

console.log(
  `supervisor up on http://127.0.0.1:${PORT}: one demo per visitor, up to ${MAX_SESSIONS}, idle ${IDLE_MINUTES} min`,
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
