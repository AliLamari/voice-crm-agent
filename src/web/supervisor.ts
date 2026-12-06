import { config } from "./config";
import { fits, splitBudget } from "./pool";

/**
 * One demo per visitor without sharing a byte of state.
 *
 * Each visitor gets its own server process — its own Chromium, conversation,
 * stream and budgets — and this supervisor only does three things: serve the
 * page, route `/ws` to that visitor's process, and recycle processes nobody is
 * watching. Isolation is the point: a bug or a crash in one demo cannot touch
 * another, and the engine itself is untouched, so what works for one visitor
 * works for each of them.
 *
 * The cost is memory: a Chromium per *active* demo, not per open tab. A visitor
 * who never presses Start costs nothing, and an idle demo is stopped after
 * IDLE_MINUTES and pays for no browser at all.
 */

const MAX_SESSIONS = Math.max(1, Number(process.env.MAX_SESSIONS ?? 5) || 5);
const IDLE_MINUTES = Math.max(1, Number(process.env.IDLE_MINUTES ?? 10) || 10);
/** An ended demo keeps its browser warm for a quick "Start again", then goes. */
const ENDED_MINUTES = 2;
const PORT = config.port;
const ALLOWED_ORIGINS = config.allowedOrigins;
const SERVER = "src/web/server.ts";
const FIRST_PORT = 4301;

type Child = {
  id: string;
  port: number;
  token: string;
  proc: ReturnType<typeof Bun.spawn>;
  lastSeen: number;
  viewers: number;
  endedAt: number | null;
  /** When it was spawned: an intro nobody starts is a browser nobody needs. */
  bornAt: number;
};

const children = new Map<string, Child>();
const starting = new Map<string, Promise<Child | null>>();
const usedPorts = new Set<number>();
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

/** What this supervisor started, so a hard restart does not orphan browsers. */
const PID_FILE = ".data/demo-pids";
const writePids = () =>
  Bun.write(PID_FILE, [...children.values()].map((child) => child.proc.pid).join("\n")).catch(() => {});

const healthOf = async (port: number): Promise<{ ready: boolean; state: string; clients: number } | null> =>
  fetch(`http://127.0.0.1:${port}/__health`)
    .then((response) => (response.ok ? (response.json() as Promise<{ ready: boolean; state: string; clients: number }>) : null))
    .catch(() => null);

/** Spawns one engine and waits until it can stream a page. */
async function spawn(id: string): Promise<Child | null> {
  if (!fits(children.size, MAX_SESSIONS)) return null;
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
  const child: Child = { id, port, token, proc, lastSeen: Date.now(), viewers: 0, endedAt: null, bornAt: Date.now() };
  children.set(id, child);
  pipeLogs(child);
  void writePids();

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) break;
    const health = await healthOf(port);
    if (health?.ready) {
      console.log(`demo ${short(id)} ready on :${port} in ${Date.now() - started}ms`);
      return child;
    }
    await Bun.sleep(300);
  }
  console.log(`demo ${short(id)} did not come up in ${Date.now() - started}ms`);
  await stop(child);
  return null;
}

async function ensure(id: string): Promise<Child | null> {
  const existing = children.get(id);
  if (existing && existing.proc.exitCode === null) return existing;
  // A dead engine must not be handed back: its socket would never answer and
  // the visitor would sit on "preparing your demo" until a manual reload.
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

/** Gives the CRM back (the instance deletes what this demo created), then kills it. */
const stopping = new Set<string>();
async function stop(child: Child): Promise<void> {
  if (stopping.has(child.id)) return;
  stopping.add(child.id);
  children.delete(child.id);
  starting.delete(child.id);
  usedPorts.delete(child.port);
  try {
    await fetch(`http://127.0.0.1:${child.port}/__end`, {
      method: "POST",
      headers: { "x-demo-token": child.token },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    // A dead or hung instance is still killed below; its records are the price.
  }
  try {
    child.proc.kill();
  } catch {
    // already gone
  }
  stopping.delete(child.id);
  void writePids();
  console.log(`demo ${short(child.id)} stopped (:${child.port})`);
}

/** Recycles demos nobody is watching; a browser per idle tab is not free. */
setInterval(() => {
  const now = Date.now();
  for (const child of [...children.values()]) {
    if (child.proc.exitCode !== null) {
      children.delete(child.id);
      usedPorts.delete(child.port);
      console.log(`demo ${short(child.id)} exited (${child.proc.exitCode})`);
      continue;
    }
    void healthOf(child.port).then((health) => {
      if (!health) return;
      if (health.clients > 0) {
        child.lastSeen = now;
        child.endedAt = null;
        return;
      }
      if (health.state === "ended") {
        child.endedAt ??= now;
        // Ended demos go after a couple of minutes even with the tab still
        // open: a finished demo must not hold one of the five slots. The page
        // reconnects and gets a fresh intro.
        if (now - child.endedAt > ENDED_MINUTES * 60_000) void stop(child);
        return;
      }
      child.endedAt = null;
      if (now - child.lastSeen > IDLE_MINUTES * 60_000) void stop(child);
      // Never started: a browser spawned for an intro that nobody began.
      else if (health.state === "intro" && now - child.bornAt > 15 * 60_000) void stop(child);
    });
  }
}, 15_000);

type SocketData = { id: string | null; busy: boolean; upstream: WebSocket | null; queue: (string | ArrayBuffer | Uint8Array)[] };

const VAD_FILES: Record<string, { file: string; type: string }> = {
  "ort.wasm.min.js": { file: "onnxruntime-web/dist/ort.wasm.min.js", type: "text/javascript" },
  "ort-wasm-simd-threaded.wasm": { file: "onnxruntime-web/dist/ort-wasm-simd-threaded.wasm", type: "application/wasm" },
  "ort-wasm-simd-threaded.mjs": { file: "onnxruntime-web/dist/ort-wasm-simd-threaded.mjs", type: "text/javascript" },
  "bundle.min.js": { file: "@ricky0123/vad-web/dist/bundle.min.js", type: "text/javascript" },
  "vad.worklet.bundle.min.js": { file: "@ricky0123/vad-web/dist/vad.worklet.bundle.min.js", type: "text/javascript" },
  "silero_vad_v6.onnx": { file: "@ricky0123/vad-web/dist/silero_vad_v6.onnx", type: "application/octet-stream" },
};

const server = Bun.serve<SocketData>({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(request, upgrade) {
    const { pathname, searchParams } = new URL(request.url);

    if (pathname === "/ws") {
      // A browser always sends Origin; a local client (tests, the encoder) may
      // not, and this socket is loopback-only anyway.
      const origin = request.headers.get("origin") ?? "";
      if (origin && !ALLOWED_ORIGINS.has(origin)) return new Response("forbidden", { status: 403 });
      const id = searchParams.get("s") ?? "";
      if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return new Response("session id required", { status: 400 });
      if (upgrade.upgrade(request, { data: { id, busy: false, upstream: null, queue: [] } })) return;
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

    const page = Bun.file(`${import.meta.dir}/public/index.html`);
    return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  },
  websocket: {
    // Video chunks are deltas; a long queue would show a stale picture. The
    // proxy is one hop on loopback and copies bytes, nothing more.
    backpressureLimit: 1024 * 1024,
    async open(ws) {
      const data = ws.data;
      if (!data.id) {
        data.busy = true;
        ws.send(JSON.stringify({ type: "busy", retryAfter: 60 }));
        setTimeout(() => ws.close(), 2000);
        return;
      }
      ws.send(JSON.stringify({ type: "status", message: "preparing your demo…" }));
      const child = await ensure(data.id);
      if (!child || ws.readyState !== 1) {
        ws.send(JSON.stringify({ type: "busy", retryAfter: 60 }));
        setTimeout(() => ws.close(), 2000);
        return;
      }
      child.viewers += 1;
      child.lastSeen = Date.now();
      child.endedAt = null;
      const upstream = new WebSocket(`ws://127.0.0.1:${child.port}/ws?token=${child.token}`);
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
      upstream.addEventListener("close", () => {
        try {
          ws.close();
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
      const child = ws.data.id ? children.get(ws.data.id) : undefined;
      if (child) {
        child.viewers = Math.max(0, child.viewers - 1);
        if (child.viewers === 0) child.lastSeen = Date.now();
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
// hold ports and browsers, and no one would ever reuse them.
const stale = await Bun.file(PID_FILE).text().catch(() => "");
for (const line of stale.split("\n")) {
  const pid = Number(line.trim());
  if (!Number.isFinite(pid) || pid <= 0) continue;
  const command = Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="]).stdout.toString();
  if (command.includes("src/web/server.ts")) {
    try {
      process.kill(pid, "SIGTERM");
      console.log(`stopped a leftover demo engine (pid ${pid})`);
    } catch {
      // already gone
    }
  }
}
await writePids();

console.log(
  `supervisor up on http://127.0.0.1:${PORT}: one demo per visitor, up to ${MAX_SESSIONS}, idle ${IDLE_MINUTES} min`,
);

const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children.values()) {
    try {
      child.proc.kill();
    } catch {
      // already gone
    }
  }
  server.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
