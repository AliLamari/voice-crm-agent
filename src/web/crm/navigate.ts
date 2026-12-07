import type { Page } from "playwright";

import { APP_URL } from "./browser";
import { clickWithPointer, pointAt } from "./pointer";
import type { ActionResult } from "../result";

/**
 * Opens a section by the route the map holds. The app is a hash-router, so this
 * is an in-page navigation: no reload, no lost session, and the visitor sees the
 * page change in the stream.
 *
 * A route change out of a form with unsaved edits is not a route change: Espo
 * asks "Are you sure you want to leave the form?" and keeps the form on screen,
 * while `location.hash` has already moved. The visitor's own request to go
 * somewhere is the answer, so that prompt is confirmed here; any other dialog is
 * left for the model to read. The result says whether a draft was dropped,
 * because that is what the visitor has to be told.
 */

/** The leave-form question, or null when no such prompt is up. */
async function leavePrompt(page: Page): Promise<string | null> {
  return page
    .evaluate(() => {
      const dialog = [...document.querySelectorAll(".modal.dialog-confirm")].find(
        (node) => (node as HTMLElement).offsetWidth > 0,
      ) as HTMLElement | undefined;
      if (!dialog) return null;
      const text = dialog.querySelector(".confirm-message") ?? dialog;
      return (text.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
    })
    .catch(() => null);
}

/** Answers the prompt with its own confirm button; true when the answer landed. */
async function confirmLeave(page: Page): Promise<boolean> {
  const confirm = page.locator('.modal.dialog-confirm button[data-name="confirm"]').first();
  if ((await confirm.count()) !== 1 || !(await confirm.isVisible().catch(() => false))) return false;
  await clickWithPointer(page, confirm).catch(() => {});
  await page
    .waitForFunction(
      () =>
        ![...document.querySelectorAll(".modal.dialog-confirm")].some(
          (node) => (node as HTMLElement).offsetWidth > 0,
        ),
      null,
      { timeout: 5_000 },
    )
    .catch(() => {});
  return (await leavePrompt(page)) === null;
}

/** True when the view really is on the route: a prompt over the old form is not. */
async function arrived(page: Page, route: string): Promise<boolean> {
  return page
    .evaluate((wanted) => {
      const hash = location.hash;
      if (wanted === "#" ? hash !== "" : !hash.startsWith(wanted)) return false;
      return ![...document.querySelectorAll(".modal.dialog-confirm")].some(
        (node) => (node as HTMLElement).offsetWidth > 0,
      );
    }, route)
    .catch(() => false);
}

/** Waits for the view to move, answering the leave prompt the route raised. */
async function settle(
  page: Page,
  route: string,
  fromForm: boolean,
): Promise<{ ok: true; droppedDraft: boolean } | { ok: false; message: string }> {
  let droppedDraft = false;
  const deadline = Date.now() + 6_000;
  for (;;) {
    const prompt = await leavePrompt(page);
    if (prompt) {
      // A dialog over a form we were leaving is that question; anything else is
      // the model's to read, not ours to answer.
      if (!fromForm || !(await confirmLeave(page))) {
        return { ok: false, message: `the app is asking: ${prompt}` };
      }
      droppedDraft = true;
      continue;
    }
    if (await arrived(page, route)) return { ok: true, droppedDraft };
    if (Date.now() > deadline) {
      return { ok: false, message: `the app did not open ${route === "#" ? "Home" : route}` };
    }
    await page.waitForTimeout(120);
  }
}

export async function openSection(
  page: Page,
  route: string,
): Promise<ActionResult<{ url: string; droppedDraft: boolean }>> {
  try {
    // A route change out of a form is the case that raises the prompt later.
    const fromForm = /\/(?:create|view)(?:\/|$)/.test(page.url());

    if (route === "#") {
      // The arrow walks to the menu item before the page changes: it is what
      // tells the visitor where the section came from.
      const home = page.locator('#navbar a[href="#"]').first();
      if (await home.count()) await pointAt(page, home);
      // Home has no hash of its own: Espo's router treats a bare "#" as "no
      // route" and leaves the previous view on screen, so going from #Calendar
      // to "#" kept the calendar. The app's own history is the way back.
      const routed = await page
        .evaluate(() => {
          const history = (window as {
            Backbone?: { history?: { navigate: (route: string, options: { trigger: boolean }) => void } };
          }).Backbone?.history;
          if (!history) return false;
          history.navigate("", { trigger: true });
          return true;
        })
        .catch(() => false);
      if (!routed) {
        await page.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
      }
      await page.locator("#navbar").first().waitFor({ state: "attached", timeout: 20_000 });
    } else {
      const item = page.locator(`#navbar a[href="${route}"]`).first();
      if (await item.count()) await pointAt(page, item);
      await page.goto(`${APP_URL}${route}`, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await page.locator("#navbar").first().waitFor({ state: "attached", timeout: 20_000 });
    }

    const settled = await settle(page, route, fromForm);
    if (!settled.ok) return { ok: false, code: "page-error", message: settled.message };

    // The view repaints after the route change; the next read re-reads it.
    await page.waitForTimeout(300);
    return { ok: true, value: { url: page.url(), droppedDraft: settled.droppedDraft } };
  } catch (error) {
    return {
      ok: false,
      code: "page-error",
      message: error instanceof Error ? error.message.split("\n")[0]! : String(error),
    };
  }
}
