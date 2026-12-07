import {
  chromium,
  type BrowserContext,
  type Locator,
  type Page,
} from "playwright";

import { config } from "../config";

export const CRM_URL = config.crm.url;

// The demo picks a UI language from the browser locale, and some of those flip
// the whole app to RTL. Pin English so the surface is always the same one.
export const APP_URL = `${CRM_URL.replace(/\/$/, "")}/?l=en_US`;

// Pinned so screen coordinates and CDP frames share one scale; resizing the
// real window must not move the mapping.
export const VIEWPORT = config.viewport;

export type Session = {
  context: BrowserContext;
  page: Page;
  close(): Promise<void>;
};

/**
 * Opens the one browser tab this app talks to. Local Chromium with a persistent
 * profile by default; BROWSER_CDP_URL switches to a remote browser without
 * touching anything downstream. Scripts pass their own profile so they can run
 * while the demo server holds the default one.
 */
export async function openSession(profile = config.crm.profile): Promise<Session> {
  // Headless by default: the reviewer watches the streamed card, and a second
  // window on screen is just a distraction.
  const { cdpUrl, headful } = config.crm;

  const context = cdpUrl
    ? (await chromium.connectOverCDP(cdpUrl)).contexts()[0]!
    : await chromium.launchPersistentContext(profile, {
        headless: !headful,
        viewport: { ...VIEWPORT },
        deviceScaleFactor: 1,
        args: [
          // Chrome only bounces the root scroller until the non-root overscroll
          // feature ships: inner panels (EspoCRM dashlets, lists) stop dead.
          ...(config.crm.overscrollEffect ? ["--enable-features=OverscrollEffectOnNonRootScrollers"] : []),
          ...(headful ? ["--window-position=80,40"] : []),
        ],
      });

  const page = context.pages()[0] ?? (await context.newPage());
  await page.setViewportSize({ ...VIEWPORT });

  return { context, page, close: () => context.close() };
}

/**
 * Enters the public demo. The demo ships with the password pre-filled, so the
 * only step is the Login button; the app shell is #navbar once authenticated.
 * With a warm profile the app is already authenticated and this returns at once.
 */
export async function ensureLoggedIn(page: Page): Promise<void> {
  // Test-only seam, inert unless the env var is set: points the same stack at a
  // plain local page (no login form, no app shell) so scroll and input behaviour
  // can be measured deterministically. The demo path never sees this branch.
  if (config.crm.skipLogin) {
    if (page.url() === "about:blank") await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
    return;
  }

  // A browser host that outlives the server already has the app loaded; a
  // reload here would cost the demo's full ~20 s boot on every restart.
  if (page.url().startsWith(CRM_URL) && (await page.locator("#navbar").count())) {
    console.log("app already open, reusing");
    return;
  }

  const loadedAt = Date.now();
  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
  console.log(`demo page in ${Date.now() - loadedAt}ms`);

  const login = page.getByRole("button", { name: /^login$/i });
  // The login screen appears after the app's own boot, so asking "is the button
  // there?" right after domcontentloaded is a race. Wait for whichever of the
  // two states this session is in: the login form or the app shell.
  await page.locator("#login-form, #navbar").first().waitFor({ state: "attached", timeout: 30_000 }).catch(() => {});
  if (await login.count()) {
    // Old demos pre-fill a password input; the current one logs in with the
    // username alone and keeps a hidden password field. Waiting for a value in a
    // field that is not there cost a minute of every first login.
    const password = page.locator("#field-password:not([type='hidden']), #field-password input:not([type='hidden'])").first();
    if (await password.count()) {
      const filledAt = Date.now();
      await waitForValue(password, 15_000);
      console.log(`password pre-filled in ${Date.now() - filledAt}ms`);
    }
    await login.first().click();
  } else {
    console.log("session reused, no login needed");
  }

  // Attached, not visible: the shell is rendered before its layout settles.
  const shellAt = Date.now();
  await page.waitForSelector("#navbar", { state: "attached", timeout: 20_000 }).catch(async () => {
    await login.first().click().catch(() => {});
    await page.waitForSelector("#navbar", { state: "attached", timeout: 30_000 });
  });
  console.log(`app shell in ${Date.now() - shellAt}ms`);
}

/**
 * The shared demo instance drops its session now and then, and the streamed page
 * then sits on the login form: the visitor cannot press anything (the picture is
 * one-way) and every navigation waits out its timeout. Checked before each tool
 * call, which is one DOM query.
 *
 * True when the page is usable — either it was already logged in, or the sign-in
 * worked. False when the app could not be entered at all.
 */
export async function ensureSession(page: Page): Promise<boolean> {
  if (!page.url().startsWith(CRM_URL)) return true;
  const login = await page.locator("#login-form").count().catch(() => 0);
  const navbar = await page.locator("#navbar").count().catch(() => 0);
  if (!login && navbar) return true;
  if (!login) return true; // a view mid-render: not a signed-out page
  console.log("re-login mid-visit: the session was signed out");
  try {
    await ensureLoggedIn(page);
  } catch (error) {
    console.error(`re-login failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  return (await page.locator("#navbar").count().catch(() => 0)) > 0;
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
