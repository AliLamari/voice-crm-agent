import { describe, expect, test } from "bun:test";

import { matchOption } from "../src/web/options";

/** Choosing an option is decision logic: ties, case, diacritics, no match. */
describe("matchOption", () => {
  const options = ["New", "Assigned", "Closed", "Pending", "Assigned to Team", "Müller"];

  test.each([
    ["exact wins over a longer containing option", "Assigned", 1],
    ["case is ignored", "assigned", 1],
    ["diacritics are ignored", "Muller", 5],
    ["a prefix picks the first containing option", "Pend", 3],
    ["a substring inside a longer option still matches", "Team", 4],
    ["two containing options: the first one wins", "Assign", 1],
    ["nothing matches", "Rejected", -1],
    ["empty wanted means the first option", "", 0],
  ] as const)("%s", (_why, wanted, expected) => {
    expect(matchOption(options, wanted)).toBe(expected);
  });

  test("no options at all is not a match", () => {
    expect(matchOption([], "New")).toBe(-1);
  });
});
