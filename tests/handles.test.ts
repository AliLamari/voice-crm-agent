import { describe, expect, test } from "bun:test";

import { sameHandle } from "../src/web/act";

/** A handle is a promise about what the model saw; these are the ways it breaks. */
describe("sameHandle", () => {
  const row = { kind: "row" as const, label: "Delivery Status Check", name: "5f63", role: "open" };

  test("an unchanged row is the same handle", () => {
    expect(sameHandle(row, { ...row })).toBe(true);
  });

  test.each([
    ["a different row moved into this position", { ...row, label: "Fix the printer" }],
    ["the same label now points at another record", { ...row, name: "other" }],
    ["a button took the position", { kind: "action" as const, label: row.label, name: "", role: "other" }],
    ["the role changed (a submit moved in)", { ...row, role: "submit" }],
  ])("refuses when %s", (_why, next) => {
    expect(sameHandle(row, next as typeof row)).toBe(false);
  });
});
