import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/**
 * `readScreen` hands a closure to `page.evaluate`, and that closure is
 * serialized into the browser: it can only use what it defines itself or what
 * the DOM gives it. A call to a module-level helper (`dialogRole`) compiled fine
 * and then threw "dialogRole is not defined" on every page that had a dialog
 * open — two tour sections failed, and only a browser could see it.
 *
 * This test reads the source: inside the evaluate closure, every call must be a
 * local name, a browser API, or a method of a local value.
 */
const SOURCE = readFileSync(new URL("../src/web/screen.ts", import.meta.url), "utf8");

/** The text of the `page.evaluate(` closure, from `({ ... }) =>` to its `},` call site. */
function closureSource(): string {
  const start = SOURCE.indexOf("page.evaluate(");
  expect(start).toBeGreaterThan(-1);
  const from = SOURCE.indexOf("{", start);
  const to = SOURCE.indexOf("{ maxRows: MAX_ROWS, maxCells: MAX_CELLS }", from);
  expect(to).toBeGreaterThan(from);
  return SOURCE.slice(from, to);
}

/** Names this module defines at the top level — the ones the browser cannot see. */
function moduleNames(): string[] {
  const names = new Set<string>();
  for (const match of SOURCE.matchAll(/^(?:export )?(?:async )?function (\w+)/gm)) names.add(match[1]!);
  for (const match of SOURCE.matchAll(/^(?:export )?const (\w+)/gm)) names.add(match[1]!);
  return [...names];
}

describe("the page closure", () => {
  test("calls only what the page can see", () => {
    const body = closureSource();
    const called = [...body.matchAll(/(?<![.\w$])([a-zA-Z_$][\w$]*)\s*\(/g)].map((match) => match[1]!);
    const unreachable = [...new Set(called)].filter((name) => moduleNames().includes(name));
    expect(unreachable).toEqual([]);
  });
});
