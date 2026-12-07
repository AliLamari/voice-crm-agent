import { describe, expect, test } from "bun:test";

import { DriverLease } from "../src/core/lease";
import { TurnWindow } from "../src/core/limits";
import { DailyCounter } from "../src/core/spend";

describe("TurnWindow", () => {
  test("refuses after the per-minute window fills", () => {
    const budget = new TurnWindow(3);
    const at = 1_000_000;
    expect(budget.allow(at)).toBe(true);
    expect(budget.allow(at + 1_000)).toBe(true);
    expect(budget.allow(at + 2_000)).toBe(true);
    expect(budget.allow(at + 3_000)).toBe(false);
  });

  test("the window slides, and a refusal costs nothing", () => {
    const budget = new TurnWindow(2);
    const at = 1_000_000;
    expect(budget.allow(at)).toBe(true);
    expect(budget.allow(at + 1_000)).toBe(true);
    expect(budget.allow(at + 30_000)).toBe(false);
    // The refused turn left no stamp: a minute after the first, both old stamps
    // are out of the window and both slots are free again.
    expect(budget.allow(at + 61_000)).toBe(true);
    expect(budget.allow(at + 61_500)).toBe(true);
    expect(budget.allow(at + 62_000)).toBe(false);
  });

  test("a window of one allows one turn a minute", () => {
    const budget = new TurnWindow(1);
    expect(budget.allow(0)).toBe(true);
    expect(budget.allow(59_999)).toBe(false);
    expect(budget.allow(60_000)).toBe(true);
  });
});

describe("DriverLease", () => {
  test("the first speaker holds it and others are refused", () => {
    const lease = new DriverLease(60_000);
    expect(lease.claim(1, 1_000)).toBe(true);
    expect(lease.claim(2, 2_000)).toBe(false);
    expect(lease.holder(3_000)).toBe(1);
  });

  test("the lease can be re-claimed by its holder without limit", () => {
    const lease = new DriverLease(60_000);
    lease.claim(1, 1_000);
    expect(lease.claim(1, 2_000)).toBe(true);
  });

  test("idle expiry lets someone else drive", () => {
    const lease = new DriverLease(10_000);
    lease.claim(1, 1_000);
    expect(lease.claim(2, 12_001)).toBe(true);
    expect(lease.holder(12_100)).toBe(2);
  });

  test("leaving releases the lease", () => {
    const lease = new DriverLease(60_000);
    lease.claim(1, 1_000);
    lease.release(1);
    expect(lease.holder(2_000)).toBeNull();
    expect(lease.claim(2, 2_000)).toBe(true);
  });

  test("a stranger cannot release someone else's lease", () => {
    const lease = new DriverLease(60_000);
    lease.claim(1, 1_000);
    lease.release(2);
    expect(lease.holder(2_000)).toBe(1);
  });
});

describe("DailyCounter", () => {
  test("counts up to the cap and then refuses", () => {
    const daily = new DailyCounter(2);
    expect(daily.allow("2026-12-03")).toBe(true);
    daily.take("2026-12-03");
    daily.take("2026-12-03");
    expect(daily.allow("2026-12-03")).toBe(false);
    expect(daily.left).toBe(0);
  });

  test("a new day resets the count", () => {
    const daily = new DailyCounter(1);
    daily.take("2026-12-03");
    expect(daily.allow("2026-12-03")).toBe(false);
    expect(daily.allow("2026-12-04")).toBe(true);
  });

  test("restoring yesterday's record is ignored", () => {
    const daily = new DailyCounter(5);
    daily.restore("2026-12-02", 5, "2026-12-03");
    expect(daily.allow("2026-12-03")).toBe(true);
  });

  test("restoring today's record keeps the count", () => {
    const daily = new DailyCounter(5);
    daily.restore("2026-12-03", 5, "2026-12-03");
    expect(daily.allow("2026-12-03")).toBe(false);
    expect(daily.serialize()).toEqual({ day: "2026-12-03", used: 5 });
  });

  test("it charges units, not only turns: a line costs its characters", () => {
    const chars = new DailyCounter(200);
    chars.take("2026-12-03", 120);
    expect(chars.left).toBe(80);
    expect(chars.allow("2026-12-03")).toBe(true);
    chars.take("2026-12-03", 80);
    expect(chars.left).toBe(0);
    expect(chars.allow("2026-12-03")).toBe(false);
  });

  test("a character budget comes back on the next day without a restart", () => {
    const chars = new DailyCounter(100);
    chars.take("2026-12-03", 100);
    expect(chars.allow("2026-12-03")).toBe(false);
    expect(chars.allow("2026-12-04")).toBe(true);
    expect(chars.left).toBe(100);
  });
});
