import { describe, expect, test } from "bun:test";

import { fits, recycle, splitBudget, type Health, type Lifecycle, type Limits } from "../src/web/pool";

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
    expect(splitBudget(600, 5, 80)).toBe(120);
    expect(splitBudget(60_000, 5, 8_000)).toBe(12_000);
  });

  test("a small cap keeps a usable floor", () => {
    expect(splitBudget(600, 20, 80)).toBe(80);
    expect(splitBudget(1_000, 5, 300)).toBe(300);
  });

  test("a missing or broken demo count still yields a budget", () => {
    expect(splitBudget(600, 0, 80)).toBe(600);
    expect(splitBudget(600, 1, 80)).toBe(600);
  });
});

const MINUTE = 60_000;
const limits: Limits = { idleMs: 10 * MINUTE, endedMs: 2 * MINUTE, idleActivityMs: 30 * MINUTE, introMs: 15 * MINUTE };
const now = 1_000 * MINUTE;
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
