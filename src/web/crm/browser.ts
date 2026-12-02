import {
  chromium,
  type BrowserContext,
  type Locator,
  type Page,
} from "playwright";

export const CRM_URL = process.env.CRM_BASE_URL ?? "https://demo.us.espocrm.com/";

// The demo picks a UI language from the browser locale, and some of those flip
// the whole app to RTL. Pin English so the surface is always the same one.
const APP_URL = `${CRM_URL.replace(/\/$/, "")}/?l=en_US`;

// Pinned so screen coordinates and CDP frames share one scale; resizing the
// real window must not move the mapping.
export const VIEWPORT = { width: 1440, height: 900 } as const;

// A persistent profile keeps the demo session across restarts: the login round
// trip to the US demo costs ~20 s, and paying it on every code change makes the
// dev loop unusable.
const PROFILE_DIR = process.env.BROWSER_PROFILE ?? ".browser-profile";

export type Session = {
  context: BrowserContext;
  page: Page;
  close(): Promise<void>;
};

/**
 * Opens the one browser tab this app talks to. Local Chromium with a persistent
 * profile by default; BROWSER_CDP_URL switches to a remote browser without
 * touching anything downstream.
 */
export async function openSession(): Promise<Session> {
  const cdpUrl = process.env.BROWSER_CDP_URL;
  // Headless by default: the reviewer watches the streamed card, and a second
  // window on screen is just a distraction. HEADFUL=1 brings it back for
  // debugging the CRM by hand.
  const headful = process.env.HEADFUL === "1";

  const context = cdpUrl
    ? (await chromium.connectOverCDP(cdpUrl)).contexts()[0]!
    : await chromium.launchPersistentContext(PROFILE_DIR, {
        headless: !headful,
        viewport: { ...VIEWPORT },
        deviceScaleFactor: 1,
        args: [
          // Chrome only bounces the root scroller until the non-root overscroll
          // feature ships: inner panels (EspoCRM dashlets, lists) stop dead.
          ...(process.env.OSCROLL === "1" ? ["--enable-features=OverscrollEffectOnNonRootScrollers"] : []),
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
  if (process.env.SKIP_LOGIN === "1") {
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
  if (await login.count()) {
    // The demo fills the password from its own script; a non-empty field is the
    // cheapest proof that the submit handler is bound, and clicking earlier is
    // a silent no-op.
    const filledAt = Date.now();
    await waitForValue(page.locator("#field-password input").first(), 15_000);
    console.log(`password pre-filled in ${Date.now() - filledAt}ms`);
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

/** Polls a field until it holds text; Playwright has no built-in "wait for value". */
async function waitForValue(field: Locator, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await field.inputValue().catch(() => "");
    if (value.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
