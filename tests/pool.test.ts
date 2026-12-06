import { describe, expect, test } from "bun:test";

import { fits, splitBudget } from "../src/web/pool";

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
