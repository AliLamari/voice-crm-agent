import type { Page } from "playwright";

import { APP_URL } from "./browser";
import { clickWithPointer, pointAt } from "./pointer";
import type { ActionResult } from "../result";

/**
 * Opens a section by the route the map holds. The app is a hash-router, so this
 * is an in-page navigation: no reload, no lost session, and the visitor sees the
 * page change in the stream. It does not touch a form, so the caller decides
 * what happens to a draft.
 */
export async function openSection(page: Page, route: string): Promise<ActionResult<{ url: string }>> {
  try {
    if (route === "#") {
      // Home has no hash of its own: Espo's router treats a bare "#" as "no
      // route" and leaves the previous view on screen, so going from #Calendar
      // to "#" kept the calendar. The app's own history is the way back.
      const routed = await page
        .evaluate(() => {
          const history = (window as { Backbone?: { history?: { navigate: (route: string, options: { trigger: boolean }) => void } } })
            .Backbone?.history;
          if (!history) return false;
          history.navigate("", { trigger: true });
          return true;
        })
        .catch(() => false);
      if (!routed) {
        // No Backbone (a different shell): the Home tab is the same action.
        const home = page.locator('#navbar a[href="#"]').first();
        if (await home.count()) await clickWithPointer(page, home);
        else await page.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
      }
      await page.locator("#navbar").first().waitFor({ state: "attached", timeout: 20_000 });
      // The dashboard repaints after the route change; the next read re-reads it.
      await page.waitForTimeout(700);
      return { ok: true, value: { url: page.url() } };
    }
    // The agent walks to the menu item before the page changes: the arrow is
    // what tells the visitor where the section came from.
    const item = page.locator(`#navbar a[href="${route}"]`).first();
    if (await item.count()) await pointAt(page, item);
    await page.goto(`${APP_URL}${route}`, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.locator("#navbar").first().waitFor({ state: "attached", timeout: 20_000 });
    // The shell appears before the view paints; the next tool call re-reads the
    // live page anyway, so this only has to cover the visible transition.
    await page.waitForTimeout(700);
    return { ok: true, value: { url: page.url() } };
  } catch (error) {
    return {
      ok: false,
      code: "page-error",
      message: error instanceof Error ? error.message.split("\n")[0]! : String(error),
    };
  }
}
