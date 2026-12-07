import { describe, expect, test } from "bun:test";

import { splitDateTime, timeNameOf } from "../src/web/datetime";

describe("splitDateTime", () => {
  test.each([
    ["08.12.2026 12:00", { date: "08.12.2026", time: "12:00" }],
    ["8.12.2026 9:05", { date: "08.12.2026", time: "09:05" }],
    ["8.12.26 9:05", { date: "08.12.2026", time: "09:05" }],
    ["08/12/2026, 12:00", { date: "08.12.2026", time: "12:00" }],
    ["2026-12-08 12:00", { date: "08.12.2026", time: "12:00" }],
    ["2026-12-08T12:00", { date: "08.12.2026", time: "12:00" }],
    ["08.12.2026", { date: "08.12.2026", time: "" }],
    ["2026-12-08", { date: "08.12.2026", time: "" }],
    ["  08.12.2026 12:00  ", { date: "08.12.2026", time: "12:00" }],
  ])("%s is read as a date and a time", (input, expected) => {
    expect(splitDateTime(input)).toEqual(expected);
  });

  test.each([
    ["12:00"],
    ["tomorrow at twelve"],
    ["Lunch time"],
    ["08.12"],
    [""],
    ["2026-12"],
  ])("%s is not a pair", (input) => {
    expect(splitDateTime(input)).toBeNull();
  });

  test("the two controls of one cell share the date's name", () => {
    expect(timeNameOf("dateStart")).toBe("dateStart-time");
    expect(timeNameOf("dateEnd")).toBe("dateEnd-time");
  });
});
