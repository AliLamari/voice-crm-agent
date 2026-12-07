import { describe, expect, test } from "bun:test";

import {
  fits,
  grant,
  pickEngine,
  recycle,
  refund,
  splitBudget,
  type Choice,
  type ChoiceLimits,
  type EngineFacts,
  type Health,
  type Lifecycle,
  type Limits,
} from "../src/web/pool";

describe("grant and refund", () => {
  const perDemo = { turns: 120, chars: 12_000 };

  test("a demo takes its share out of the day", () => {
    const pool = { turns: 600, chars: 60_000 };
    expect(grant(pool, perDemo)).toEqual(perDemo);
    expect(pool).toEqual({ turns: 480, chars: 48_000 });
  });

  test("a nearly empty day gives what is left, not a full share", () => {
    const pool = { turns: 7, chars: 30 };
    expect(grant(pool, perDemo)).toEqual({ turns: 7, chars: 30 });
    expect(pool).toEqual({ turns: 0, chars: 0 });
  });

  test("a spent day grants nothing", () => {
    const pool = { turns: 0, chars: 0 };
    expect(grant(pool, perDemo)).toEqual({ turns: 0, chars: 0 });
  });

  test("unused turns go back, so the next visit is not punished for this one", () => {
    const pool = { turns: 480, chars: 48_000 };
    expect(refund(pool, perDemo, { turns: 5, chars: 400 })).toEqual({ turns: 115, chars: 11_600 });
    expect(pool).toEqual({ turns: 595, chars: 59_600 });
  });

  test("a demo that spent more than it was granted cannot grow the day", () => {
    const pool = { turns: 480, chars: 48_000 };
    expect(refund(pool, perDemo, { turns: 200, chars: 20_000 })).toEqual({ turns: 0, chars: 0 });
    expect(pool).toEqual({ turns: 480, chars: 48_000 });
  });

  test("grant after refund hands the same turns to the next visitor", () => {
    const pool = { turns: 600, chars: 60_000 };
    const first = grant(pool, perDemo);
    refund(pool, first, { turns: 0, chars: 0 });
    expect(pool).toEqual({ turns: 600, chars: 60_000 });
    expect(grant(pool, perDemo)).toEqual(perDemo);
  });
});

describe("fits", () => {
  test("a slot is free while live demos are below the cap", () => {
    expect(fits(0, 5)).toBe(true);
    expect(fits(4, 5)).toBe(true);
  });

  test("the cap is the hard edge", () => {
    expect(fits(5, 5)).toBe(false);
    expect(fits(6, 5)).toBe(false);
  });

  test("one visitor is always allowed", () => {
    expect(fits(0, 1)).toBe(true);
    expect(fits(1, 1)).toBe(false);
  });
});

describe("splitBudget", () => {
  test("the wallet is divided evenly", () => {
    expect(splitBudget(600, 5)).toBe(120);
    expect(splitBudget(60_000, 5)).toBe(12_000);
  });

  test("a demo never takes more than its share, however many demos", () => {
    expect(splitBudget(600, 20)).toBe(30);
    expect(splitBudget(1_000, 3)).toBe(333);
  });

  test("a missing or broken demo count still yields a budget", () => {
    expect(splitBudget(600, 0)).toBe(600);
    expect(splitBudget(600, 1)).toBe(600);
    expect(splitBudget(600, -2)).toBe(600);
  });

  test("a wallet smaller than the slots still gives every demo one turn", () => {
    expect(splitBudget(0, 5)).toBe(1);
    expect(splitBudget(3, 5)).toBe(1);
  });

  test("the shares add up to no more than the wallet", () => {
    for (const total of [0, 1, 5, 599, 600, 601, 60_000]) {
      for (const demos of [1, 2, 3, 5, 7]) {
        const share = splitBudget(total, demos);
        if (share > 1) expect(share * demos).toBeLessThanOrEqual(total);
      }
    }
  });
});

const MINUTE = 60_000;
const SEC = 1_000;
const now = 1_000 * MINUTE;
const choiceLimits: ChoiceLimits = { freeGraceMs: 5 * SEC, endedReuseMs: 30 * SEC, introReuseMs: 60 * SEC };
const engine = (over: Partial<EngineFacts> = {}): EngineFacts => ({
  port: 4301,
  state: "intro",
  viewers: 0,
  claiming: false,
  stopping: false,
  alive: true,
  bornAt: now - MINUTE,
  lastSeen: now - 10 * SEC,
  endedAt: null,
  ...over,
});
const pick = (engines: EngineFacts[], live: number, max = 5): Choice =>
  pickEngine(engines, live, max, now, choiceLimits);

describe("pickEngine", () => {
  test("the first visitor of the day gets a new engine", () => {
    expect(pick([], 0)).toEqual({ kind: "spawn" });
  });

  test("a warm engine nobody watches is handed over before one is started", () => {
    expect(pick([engine({ port: 4302 })], 1)).toEqual({ kind: "reuse", ports: [4302] });
  });

  test("the oldest idle engine goes first, the rest stay as fallbacks", () => {
    const engines = [
      engine({ port: 4301, lastSeen: now - 20 * SEC }),
      engine({ port: 4302, lastSeen: now - 40 * SEC }),
      engine({ port: 4303, lastSeen: now - 30 * SEC }),
    ];
    expect(pick(engines, 3)).toEqual({ kind: "reuse", ports: [4302, 4303, 4301] });
  });

  test("a tab that just closed is not free yet: its reload may still return", () => {
    const justClosed = engine({ lastSeen: now - 4 * SEC });
    expect(pick([justClosed], 1)).toEqual({ kind: "spawn" });
    expect(pick([justClosed], 5)).toEqual({ kind: "busy" });
  });

  test("a reserved, stopping or dead engine is never handed over", () => {
    for (const broken of [{ claiming: true }, { stopping: true }, { alive: false }]) {
      expect(pick([engine(broken)], 5)).toEqual({ kind: "busy" });
    }
  });

  test("an engine someone is watching is not free, however long it sat", () => {
    expect(pick([engine({ viewers: 1, lastSeen: now - 60 * MINUTE })], 5)).toEqual({ kind: "busy" });
  });

  test("a warm engine wins over an ended one, even a much older ended one", () => {
    const engines = [
      // The thanks card is still open, so this one holds a viewer.
      engine({ port: 4301, state: "ended", viewers: 1, endedAt: now - 60 * MINUTE }),
      engine({ port: 4302, lastSeen: now - 6 * SEC }),
    ];
    expect(pick(engines, 5)).toEqual({ kind: "reuse", ports: [4302] });
  });

  test("an ended demo frees its slot only after the grace period", () => {
    expect(pick([engine({ state: "ended", viewers: 1, endedAt: now - 30 * SEC })], 5)).toEqual({ kind: "busy" });
    expect(pick([engine({ state: "ended", viewers: 1, endedAt: now - 31 * SEC })], 5)).toEqual({
      kind: "reuse",
      ports: [4301],
    });
  });

  test("the longest-finished demo goes first", () => {
    const engines = [
      engine({ port: 4301, state: "ended", viewers: 1, endedAt: now - 40 * SEC }),
      engine({ port: 4302, state: "ended", viewers: 1, endedAt: now - 90 * SEC }),
    ];
    expect(pick(engines, 5)).toEqual({ kind: "reuse", ports: [4302, 4301] });
  });

  test("a live demo holds its slot; only the busy card is left", () => {
    expect(pick([engine({ state: "live", viewers: 1 })], 5)).toEqual({ kind: "busy" });
  });

  test("a single-slot pool reuses its engine instead of refusing the visitor", () => {
    expect(pick([engine()], 1, 1)).toEqual({ kind: "reuse", ports: [4301] });
    expect(pick([engine({ viewers: 1, state: "live" })], 1, 1)).toEqual({ kind: "busy" });
  });

  test("a card nobody started is not a demo: its slot can be taken", () => {
    const parked = engine({ state: "intro", viewers: 1, bornAt: now - 61 * SEC });
    expect(pick([parked], 5)).toEqual({ kind: "reuse", ports: [4301] });
    expect(pick([engine({ state: "intro", viewers: 1, bornAt: now - 30 * SEC })], 5)).toEqual({ kind: "busy" });
  });

  test("the oldest parked card goes first, and a finished demo goes before it", () => {
    const parked = [
      engine({ port: 4301, state: "intro", viewers: 1, bornAt: now - 90 * SEC }),
      engine({ port: 4302, state: "intro", viewers: 1, bornAt: now - 70 * SEC }),
    ];
    expect(pick(parked, 5)).toEqual({ kind: "reuse", ports: [4301, 4302] });
    const withEnded = [...parked, engine({ port: 4303, state: "ended", viewers: 1, endedAt: now - 40 * SEC })];
    expect(pick(withEnded, 5)).toEqual({ kind: "reuse", ports: [4303] });
  });

  test("an unfinished demo is never taken for someone else", () => {
    expect(pick([engine({ state: "live", viewers: 1, bornAt: now - 5 * MINUTE })], 5)).toEqual({ kind: "busy" });
  });

  test("the cap counts demos that are still starting", () => {
    expect(pick([], 4)).toEqual({ kind: "spawn" });
    expect(pick([], 5)).toEqual({ kind: "busy" });
  });
});

const limits: Limits = { idleMs: 10 * MINUTE, endedMs: 2 * MINUTE, idleActivityMs: 30 * MINUTE, introMs: 15 * MINUTE };
const health = (over: Partial<Health> = {}): Health => ({
  ready: true,
  state: "live",
  clients: 1,
  busy: false,
  lastActiveAt: now - MINUTE,
  ...over,
});
const child = (over: Partial<Lifecycle> = {}): Lifecycle => ({
  bornAt: now - MINUTE,
  lastSeen: now - MINUTE,
  endedAt: null,
  ...over,
});

describe("recycle", () => {
  test("a working demo is left alone", () => {
    expect(recycle(health(), child(), now, limits)).toBeNull();
    expect(recycle(health({ state: "intro" }), child(), now, limits)).toBeNull();
  });

  test("an ended demo frees its slot after the grace period, tab or not", () => {
    expect(recycle(health({ state: "ended" }), child({ endedAt: now - MINUTE }), now, limits)).toBeNull();
    expect(recycle(health({ state: "ended", clients: 1 }), child({ endedAt: now - 3 * MINUTE }), now, limits)).toBe("stop");
  });

  test("a turn in flight is never recycled", () => {
    expect(recycle(health({ busy: true, lastActiveAt: now - 40 * MINUTE }), child(), now, limits)).toBeNull();
  });

  test("ended wins over busy: a finished demo frees its slot", () => {
    expect(recycle(health({ state: "ended", busy: true }), child({ endedAt: now - 3 * MINUTE }), now, limits)).toBe(
      "stop",
    );
  });

  test("a demo with no activity timestamp yet is not idle", () => {
    expect(recycle(health({ lastActiveAt: undefined }), child(), now, limits)).toBeNull();
  });

  test("the boundaries themselves are not a stop", () => {
    expect(recycle(health({ state: "ended" }), child({ endedAt: now - 2 * MINUTE }), now, limits)).toBeNull();
    expect(recycle(health({ lastActiveAt: now - 30 * MINUTE }), child(), now, limits)).toBeNull();
    expect(recycle(health({ clients: 0 }), child({ lastSeen: now - 10 * MINUTE }), now, limits)).toBeNull();
  });

  test("a tab left open all night is recycled on inactivity", () => {
    expect(recycle(health({ clients: 1, lastActiveAt: now - 29 * MINUTE }), child(), now, limits)).toBeNull();
    expect(recycle(health({ clients: 1, lastActiveAt: now - 31 * MINUTE }), child(), now, limits)).toBe("stop");
  });

  test("an intro nobody started is recycled", () => {
    expect(recycle(health({ state: "intro" }), child({ bornAt: now - 16 * MINUTE }), now, limits)).toBe("stop");
  });

  test("a closed tab frees the browser after the idle window", () => {
    expect(recycle(health({ clients: 0 }), child({ lastSeen: now - 9 * MINUTE }), now, limits)).toBeNull();
    expect(recycle(health({ clients: 0 }), child({ lastSeen: now - 11 * MINUTE }), now, limits)).toBe("stop");
  });

  test("the ended timer is reset while the demo is not ended", () => {
    // The caller resets endedAt; an old value with a live demo must not stop it.
    expect(recycle(health({ state: "live" }), child({ endedAt: now - 5 * MINUTE }), now, limits)).toBeNull();
  });
});
