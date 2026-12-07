import type { Page } from "playwright";

import type { ActionResult } from "../result";
import { readScreen, type Screen } from "../screen";

/**
 * Types into the list's own text filter, the same one a visitor uses. Reading
 * only the visible page is not enough: Cases shows eight rows of twelve, and a
 * record that is not on screen is not missing (PRODUCT.md §4.2).
 *
 * An empty query clears the filter instead of searching for nothing.
 */
export async function searchList(
  page: Page,
  query: string,
): Promise<ActionResult<Pick<Screen, "route" | "columns" | "rows" | "total">>> {
  // A filtered-out list disappears from the DOM ("No Data"), so the filter
  // itself is the proof that this page is searchable.
  const hasFilter = await page
    .locator('.search-container input.text-filter, .search-container button[data-action="search"]')
    .count();
  if (!hasFilter) {
    return {
      ok: false,
      code: "not-on-form",
      message: "this page has no list; its content is text — read the page and answer from it",
    };
  }

  try {
    const filter = page.locator(".search-container input.text-filter").first();
    if (!(await filter.isVisible().catch(() => false))) {
      // The filter is collapsed behind the magnifier button on a fresh page.
      await page.locator('.search-container button[data-action="search"]').first().click().catch(() => {});
      await filter.waitFor({ state: "visible", timeout: 5_000 });
    }

    /** One request through the app's own filter, waiting for the rows to change. */
    const run = async (term: string) => {
      // Rows or board cards: a kanban filter changes the cards, not `.list-row`.
      const signature = () =>
        page.evaluate(() => {
          const first = document.querySelector(".list-row");
          const card = document.querySelector(".list-container .item[data-id]");
          return `${document.querySelectorAll(".list-row").length}|${document.querySelectorAll(".list-container .item[data-id]").length}|${(first ?? card)?.textContent ?? ""}`;
        });
      const before = await signature();

      if (!term.trim()) {
        await page.locator('.search-container [data-action="reset"]').first().click().catch(() => {});
      } else {
        await filter.fill(term.trim().slice(0, 120));
        await filter.press("Enter");
      }
      // Wait for the list to settle rather than to change: a search that
      // legitimately finds nothing never changes anything, and waiting only for
      // a change cost the full 8 s timeout on every empty result — measured on
      // "Irving" in Contacts, twice in a row with the wildcard retry.
      const deadline = Date.now() + 2_500;
      let last = before;
      let same = 0;
      while (Date.now() < deadline) {
        await page.waitForTimeout(100);
        const now = await signature();
        if (now === last) {
          same += 1;
          if (same >= 3) break;
        } else {
          last = now;
          same = 0;
        }
      }
      return readScreen(page);
    };

    let read = await run(query);
    // Espo's filter matches from the start of the value: "boss" finds nothing
    // in "Meeting with Boss", while "*boss*" finds it. A person means the
    // substring, so one wildcard retry does what they asked.
    if (query.trim() && !read.rows.length && !/[*%]/.test(query)) {
      read = await run(`*${query.trim()}*`);
    }

    return { ok: true, value: { route: read.route, columns: read.columns, rows: read.rows, total: read.total } };
  } catch (error) {
    return {
      ok: false,
      code: "page-error",
      message: error instanceof Error ? error.message.split("\n")[0]! : String(error),
    };
  }
}
