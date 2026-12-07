/**
 * Decisions the supervisor makes that are worth testing without spawning a
 * browser: whether another demo fits, how the shared daily wallet is split, and
 * when a demo should be recycled. The lifecycle rules live here so they can be
 * table-driven instead of hiding inside a timer.
 */

/** Another demo fits only under the cap. */
export const fits = (live: number, max: number): boolean => live < max;

/**
 * A per-demo ceiling that never adds up to more than the day's wallet. A demo
 * always gets at least one turn, so a wallet smaller than the number of slots
 * cannot be split honestly — the boot log says the share out loud instead.
 */
export function splitBudget(total: number, demos: number): number {
  return Math.max(1, Math.floor(total / Math.max(1, demos)));
}

/** What is left of the day's voice budget, in turns and characters. */
export type Pool = { turns: number; chars: number };
export type Share = { turns: number; chars: number };

/**
 * Hands one demo its ceiling and takes it out of the pool. A slot that has
 * already spent its share must not be dead for the rest of the day: the share
 * comes from what the day has left, so the cap holds across every visit while
 * the least-spending visitor still gets one.
 */
export function grant(pool: Pool, perDemo: Share): Share {
  const share: Share = {
    turns: Math.min(perDemo.turns, Math.max(0, pool.turns)),
    chars: Math.min(perDemo.chars, Math.max(0, pool.chars)),
  };
  pool.turns -= share.turns;
  pool.chars -= share.chars;
  return share;
}

/** What a demo did not spend goes back, so the next visit gets it instead. */
export function refund(pool: Pool, share: Share, used: Share): Share {
  const returned: Share = {
    turns: Math.max(0, share.turns - Math.max(0, used.turns)),
    chars: Math.max(0, share.chars - Math.max(0, used.chars)),
  };
  pool.turns += returned.turns;
  pool.chars += returned.chars;
  return returned;
}

/** What the supervisor knows about an engine when it has to place a visitor. */
export type EngineFacts = {
  port: number;
  state: "intro" | "live" | "ended" | "unknown";
  viewers: number;
  claiming: boolean;
  stopping: boolean;
  alive: boolean;
  bornAt: number;
  lastSeen: number;
  endedAt: number | null;
};

/** Where the next visitor goes: these engines, a new one, or nowhere yet. */
export type Choice = { kind: "reuse"; ports: number[] } | { kind: "spawn" } | { kind: "busy" };

export type ChoiceLimits = {
  /** A closed tab looks like a reload for a moment: its engine is not free yet. */
  freeGraceMs: number;
  /** An ended demo hands its slot over once its thanks card has been up this long. */
  endedReuseMs: number;
  /** A card nobody ever started is not a demo yet: a visitor may take it. */
  introReuseMs: number;
};

/** Alive, unreserved and watched by nobody: free to be handed over. */
const reusable = (engine: EngineFacts, now: number, limits: ChoiceLimits): boolean =>
  engine.alive &&
  !engine.claiming &&
  !engine.stopping &&
  engine.viewers === 0 &&
  now - engine.lastSeen > limits.freeGraceMs;

/** Aliveness and reservation apply to every engine that is handed over. */
const claimable = (engine: EngineFacts): boolean => engine.alive && !engine.claiming && !engine.stopping;

/**
 * Who gets the next visitor: a warm engine nobody is watching, else a new one
 * while there is room, else an ended demo still on its thanks card, else "busy".
 * `live` counts demos already starting, so simultaneous arrivals cannot all
 * pass the cap check. Pure: this is the pool rule the tests pin down.
 */
export function pickEngine(
  engines: EngineFacts[],
  live: number,
  max: number,
  now: number,
  limits: ChoiceLimits,
): Choice {
  const free = engines.filter((engine) => reusable(engine, now, limits)).sort((a, b) => a.lastSeen - b.lastSeen);
  if (free.length) return { kind: "reuse", ports: free.map((engine) => engine.port) };

  if (fits(live, max)) return { kind: "spawn" };

  const ended = engines
    .filter(
      (engine) =>
        claimable(engine) &&
        engine.state === "ended" &&
        engine.endedAt !== null &&
        now - engine.endedAt > limits.endedReuseMs,
    )
    .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
  if (ended.length) return { kind: "reuse", ports: ended.map((engine) => engine.port) };

  // A tab parked on the start card holds a browser but no demo: taking it costs
  // its visitor nothing, and five forgotten tabs must not lock everybody out.
  const parked = engines
    .filter(
      (engine) =>
        claimable(engine) &&
        engine.state === "intro" &&
        engine.viewers > 0 &&
        now - engine.bornAt > limits.introReuseMs,
    )
    .sort((a, b) => a.bornAt - b.bornAt);
  if (parked.length) return { kind: "reuse", ports: parked.map((engine) => engine.port) };

  return { kind: "busy" };
}

/** What the engine reports about itself. */
export type Health = {
  pid?: number;
  ready: boolean;
  state: "intro" | "live" | "ended";
  clients: number;
  busy: boolean;
  /** Last turn or start, so an abandoned open tab still has a hard cap. */
  lastActiveAt?: number;
};

/** What the supervisor remembers about a running engine. */
export type Lifecycle = {
  bornAt: number;
  lastSeen: number;
  /** First moment the engine was seen ended; reset whenever it is not. */
  endedAt: number | null;
};

export type Limits = {
  /** No viewer for this long and the browser is not needed. */
  idleMs: number;
  /** Ended demos go after this, even with the tab still open. */
  endedMs: number;
  /** No turn or start for this long: an abandoned demo, whatever the sockets. */
  idleActivityMs: number;
  /** An engine spawned for a visitor who never pressed Start. */
  introMs: number;
};

/**
 * "stop" if this demo should be recycled now, otherwise null.
 *
 * Order matters. An ended demo frees its slot first, because the visitor is
 * done and a finished demo must not hold one of five slots; then the hard
 * activity cap, which is what catches a tab left open overnight (its socket
 * stays connected, so "no viewers" never fires); then the ordinary no-viewer
 * idle.
 */
export function recycle(health: Health, child: Lifecycle, now: number, limits: Limits): "stop" | null {
  if (health.state === "ended" && child.endedAt !== null && now - child.endedAt > limits.endedMs) return "stop";
  if (health.busy) return null;
  const active = health.lastActiveAt ?? 0;
  if (active && now - active > limits.idleActivityMs) return "stop";
  if (health.state === "intro" && now - child.bornAt > limits.introMs) return "stop";
  if (health.clients === 0 && now - child.lastSeen > limits.idleMs) return "stop";
  return null;
}
