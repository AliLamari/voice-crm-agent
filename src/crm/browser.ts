import { chromium, type Browser, type Locator, type Page } from "playwright";

export const CRM_URL = process.env.CRM_BASE_URL ?? "https://demo.us.espocrm.com/";

// Pinned so screen coordinates and CDP frames share one scale; resizing the
// real window must not move the mapping.
export const VIEWPORT = { width: 1440, height: 900 } as const;

export type Session = {
  browser: Browser;
  page: Page;
  close(): Promise<void>;
};

/**
 * Opens the one browser tab this app talks to. Local headful Chromium by
 * default; BROWSER_CDP_URL switches to a remote browser without touching
 * anything downstream.
 */
export async function openSession(): Promise<Session> {
  const cdpUrl = process.env.BROWSER_CDP_URL;
  const browser = cdpUrl
    ? await chromium.connectOverCDP(cdpUrl)
    : await chromium.launch({
        headless: false,
        args: ["--window-position=120,80", "--window-size=1280,960"],
      });

  const context =
    browser.contexts()[0] ??
    (await browser.newContext({ viewport: { ...VIEWPORT }, deviceScaleFactor: 1 }));
  const page = context.pages()[0] ?? (await context.newPage());
  await page.setViewportSize({ ...VIEWPORT });

  return { browser, page, close: () => browser.close() };
}

/**
 * Enters the public demo. The demo ships with the password pre-filled, so the
 * only step is the Login button; the app shell is #navbar once authenticated.
 */
export async function ensureLoggedIn(page: Page): Promise<void> {
  await page.goto(CRM_URL, { waitUntil: "domcontentloaded" });

  const login = page.getByRole("button", { name: /^login$/i });
  if (await login.count()) {
    // The demo fills the password from its own script; a non-empty field is the
    // cheapest proof that the submit handler is bound, and clicking earlier is
    // a silent no-op.
    await waitForValue(page.locator("#field-password input").first(), 15_000);
    await login.first().click();
  }

  // Attached, not visible: the shell is rendered before its layout settles.
  await page.waitForSelector("#navbar", { state: "attached", timeout: 20_000 }).catch(async () => {
    await login.first().click().catch(() => {});
    await page.waitForSelector("#navbar", { state: "attached", timeout: 30_000 });
  });
}

/** Polls a field until it holds text; Playwright has no built-in "wait for value". */
async function waitForValue(field: Locator, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await field.inputValue().catch(() => "");
    if (value.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
