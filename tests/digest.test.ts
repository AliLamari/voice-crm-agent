import { describe, expect, test } from "bun:test";

import { digestLines } from "../src/web/digest";

describe("digestLines", () => {
  test("nothing worth reading stays nothing", () => {
    expect(digestLines([])).toEqual([]);
    expect(digestLines(["", "   ", "·", "12", "—", "|"])).toEqual([]);
  });

  test("whitespace is collapsed and a line appears once", () => {
    expect(digestLines(["  John   Miller ", "john miller", "JOHN MILLER"])).toEqual(["John Miller"]);
  });

  test("a fragment inside a real sentence is dropped", () => {
    expect(digestLines(["John Miller created Contact", "John Miller", "Contact"])).toEqual([
      "John Miller created Contact",
    ]);
  });

  test("two different sentences both survive", () => {
    expect(digestLines(["Calendar: Today 09:00 Call", "Stream: 3 new records"])).toEqual([
      "Calendar: Today 09:00 Call",
      "Stream: 3 new records",
    ]);
  });

  test("the page order is kept, top-down", () => {
    expect(digestLines(["Beta block", "Alpha block", "Gamma block"])).toEqual([
      "Beta block",
      "Alpha block",
      "Gamma block",
    ]);
  });

  test("a month of events fits in one read, and a flood is still capped", () => {
    // A calendar month is ~1k characters; the old 600/8 default dropped the
    // last events behind "…" and the model answered from the excerpt.
    const month = Array.from({ length: 30 }, (_, i) => `Meeting ${i + 1} with a supplier about pricing`);
    expect(digestLines(month)).toEqual(month);

    const flood = Array.from({ length: 90 }, (_, i) => `Stream entry ${i + 1} about a closed case`);
    const read = digestLines(flood);
    expect(read).toHaveLength(61);
    expect(read.at(-1)).toBe("…");
  });

  test("lines are capped, and a capped digest says it is an excerpt", () => {
    const lines = ["one line", "two line", "three line", "four line"];
    expect(digestLines(lines, { maxLines: 2 })).toEqual(["one line", "two line", "…"]);
  });

  test("a digest that fits has no excerpt marker", () => {
    expect(digestLines(["one line", "two line"], { maxLines: 2 })).toEqual(["one line", "two line"]);
  });

  test("characters are capped, and one long line is cut rather than lost", () => {
    expect(digestLines(["aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc"], { maxChars: 25 })).toEqual([
      "aaaaaaaaaa",
      "bbbbbbbbbb",
      "…",
    ]);
    expect(digestLines(["x".repeat(80)], { maxChars: 20 })).toEqual(["x".repeat(20), "…"]);
  });

  test("the app's own empty-state words are not content", () => {
    expect(digestLines(["No Data"])).toEqual([]);
    expect(digestLines(["Loading…", "Show more"])).toEqual([]);
  });

  test("non-Latin text is content, not layout", () => {
    expect(digestLines(["Сегодня 09:00 звонок", "·", "12"])).toEqual(["Сегодня 09:00 звонок"]);
  });
});
