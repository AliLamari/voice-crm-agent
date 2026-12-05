import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

import { openRouterLlm, type Llm } from "../src/core/llm";
import { config } from "../src/web/config";
import { APP_URL, ensureLoggedIn, openSession } from "../src/web/crm/browser";
import { captureSnapshot } from "../src/web/crm/snapshot";

/**
 * Crawls the target app through its own UI and writes the map the agent uses to
 * choose a section: labels, routes, list columns, toolbar actions and the fields
 * of each create form.
 *
 * It runs on its own profile so it can work while the demo server holds the
 * default one. The map is knowledge, not truth — every action still re-reads the
 * live page (PRODUCT.md §3.1).
 */

const PROFILE = process.env.CRAWL_PROFILE ?? ".browser-profile-crawl";
const OUT = process.env.CRAWL_OUT ?? "site/espocrm.json";
const DESCRIBE = !process.argv.includes("--no-describe");
// One sentence per screen is the cheapest useful description; see PRODUCT §3.1.
const DESCRIBE_PROMPT = `You describe screens of a business app to a first-time visitor.
Reply with ONE sentence of at most 18 words: what this screen is for and what a visitor can do on it.
Concrete nouns from the screen, no marketing, no greetings, no quotes, no code.`;

type ListView = {
  columns: string[];
  rows: number;
  actions: string[];
};

type Section = {
  label: string;
  route: string;
  /** One sentence for questions about the app; cached by `textHash`. */
  what?: string;
  /** Changes whenever the screen's visible text changes, so `what` is re-made. */
  textHash?: string;
  list?: ListView;
  /** A hub page's own links (Administration): they are sections too. */
  links?: string[];
  create?: {
    fields: string[];
    required: string[];
    buttons: string[];
  };
  error?: string;
};

const label = (text: string) => text.replace(/\s+/g, " ").trim();

/** The navigation is the root of the map: every scope the visitor can reach. */
async function readNavigation(page: Awaited<ReturnType<typeof openSession>>["page"]) {
  const links = await page.evaluate(() =>
    [...document.querySelectorAll("#navbar a[href^='#']")].map((anchor) => ({
      label: (anchor.textContent ?? "").replace(/\s+/g, " ").trim(),
      route: anchor.getAttribute("href") ?? "",
    })),
  );
  const seen = new Set<string>();
  const sections: { label: string; route: string }[] = [{ label: "Home", route: "#" }];
  seen.add("#");
  for (const link of links) {
    // Dropdown parents point at "#", and the user menu links into a single
    // record ("#User/view/1"); only bare "#Scope" routes are pages.
    if (!/^#[A-Za-z][A-Za-z0-9]*$/.test(link.route) || !link.label || seen.has(link.route)) continue;
    seen.add(link.route);
    sections.push(link);
  }
  return sections;
}

/** Administration is a table of links, not navigation: its pages are sections too. */
async function readAdminRoutes(
  page: Awaited<ReturnType<typeof openSession>>["page"],
): Promise<{ label: string; route: string }[]> {
  await openRoute(page, "#Admin");
  const links = await page.evaluate(() =>
    [...document.querySelectorAll(".admin-content-section a[href^='#']")].map((anchor) => ({
      label: (anchor.textContent ?? "").replace(/\s+/g, " ").trim(),
      route: anchor.getAttribute("href") ?? "",
    })),
  );
  const seen = new Set<string>();
  return links.filter((link) => {
    if (!/^#(?:Admin\/[A-Za-z]+|ScheduledJob)$/.test(link.route)) return false;
    if (!link.label || seen.has(link.route)) return false;
    seen.add(link.route);
    return true;
  });
}

async function openRoute(page: Awaited<ReturnType<typeof openSession>>["page"], route: string) {
  const open = async () => {
    await page.goto(`${APP_URL}${route}`, { waitUntil: "domcontentloaded" });
    // Views differ wildly (list, dashboard, calendar, settings); the app's own
    // content container is the one thing every page has.
    await page.locator("#navbar").first().waitFor({ state: "attached", timeout: 30_000 });
    await page.locator(".content").first().waitFor({ state: "attached", timeout: 30_000 });
    await page.waitForTimeout(1200);
  };
  try {
    await open();
  } catch (first) {
    // The shared demo occasionally takes half a minute to paint a view; one
    // retry keeps a slow moment out of the map's failures.
    await page.waitForTimeout(2000);
    try {
      await open();
    } catch (second) {
      const reason = second instanceof Error ? second.message.split("\n")[0] : String(second);
      throw new Error(`page did not open (${reason})`);
    }
  }
}

async function readList(page: Awaited<ReturnType<typeof openSession>>["page"]): Promise<ListView | undefined> {
  // Returns undefined for pages that are not a list at all (dashboard,
  // calendar, settings) and for a scope whose list is still painting.
  // A few scopes paint their list after the header; one retry is cheaper than
  // waiting out a timeout on every section that has no list at all.
  if (!(await page.locator(".list").count())) {
    await page.waitForTimeout(1200);
    if (!(await page.locator(".list").count())) return undefined;
  }
  return page.evaluate(() => {
    const columns = [...document.querySelectorAll(".list th")]
      .map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim())
      // The first header is the select-all box; empty headers are spacer cells.
      .filter((text) => text && !/^select all/i.test(text));
    const actions = [...document.querySelectorAll(".page-header [data-action]")]
      .map((el) => el.getAttribute("data-action") ?? "")
      .filter(Boolean);
    const rows = document.querySelectorAll(".list tbody tr, .list-row").length;
    // The dashboard has a ".list" of dashlets; a real list has column headers.
    return columns.length ? { columns, actions: [...new Set(actions)], rows } : undefined;
  });
}

async function readCreate(page: Awaited<ReturnType<typeof openSession>>["page"], route: string) {
  const create = page.locator('.page-header [data-action="create"]').first();
  if (!(await create.count())) return undefined;
  await create.click();
  // Not every create button opens a record form (Reports opens a builder).
  // A scope without a readable form is still a scope, so this is not a failure.
  const opened = await page
    .locator(".record")
    .first()
    .waitFor({ state: "attached", timeout: 12_000 })
    .then(() => true)
    .catch(() => false);
  if (!opened) {
    await page.goto(`${APP_URL}${route}`, { waitUntil: "domcontentloaded" });
    return undefined;
  }
  await page.waitForTimeout(800);
  const snapshot = await captureSnapshot(page);
  // Leave the form without saving: a crawl must not create records.
  await page.locator('.detail-button-container [data-action="cancel"]').first().click().catch(() => {});
  await page.goto(`${APP_URL}${route}`, { waitUntil: "domcontentloaded" });
  return {
    fields: snapshot.fields.map((field) => field.name),
    required: snapshot.required,
    buttons: snapshot.buttons,
  };
}

/** The screen's own words, clipped: enough to describe it, small enough to hash. */
async function readText(page: Awaited<ReturnType<typeof openSession>>["page"]): Promise<string> {
  const text = await page.evaluate(() => (document.querySelector(".content")?.textContent ?? "").replace(/\s+/g, " ").trim());
  return text.slice(0, 1400);
}

const hashOf = (text: string) => createHash("sha1").update(text).digest("hex").slice(0, 12);

/**
 * One model call per changed screen. A description is knowledge that rarely
 * changes, so it ships in the map and is only re-made when the text moves.
 */
async function describe(llm: Llm, section: Section, text: string): Promise<string | null> {
  const facts = [
    `Screen: "${section.label}" (${section.route})`,
    section.list ? `Columns shown: ${section.list.columns.join(", ")}` : "No table on this screen.",
    section.list?.actions.length ? `Toolbar actions: ${section.list.actions.join(", ")}` : "",
    section.create ? `Create form fields: ${section.create.fields.join(", ") || "none"}` : "No create form.",
    section.links?.length ? `Links on this screen: ${section.links.join(", ")}` : "",
    `Page text: ${text}`,
  ].filter(Boolean);
  const reply = await llm.complete(
    [
      { role: "system", content: DESCRIBE_PROMPT },
      { role: "user", content: facts.join("\n") },
    ],
    [],
  );
  const line = reply.text?.replace(/\s+/g, " ").replace(/^["'`]+|["'`]+$/g, "").trim();
  return line ? line.slice(0, 220) : null;
}
async function main(): Promise<void> {
  const started = Date.now();
  const session = await openSession(PROFILE);
  const page = session.page;
  const failures: string[] = [];
  const sections: Record<string, Section> = {};
  const texts: Record<string, string> = {};
  // A previous map is the description cache: same text, same sentence, no call.
  const previous = await readFile(OUT, "utf8")
    .then((raw) => JSON.parse(raw) as { sections?: Record<string, Section> })
    .catch(() => null);

  try {
    await ensureLoggedIn(page);
    const navigation = await readNavigation(page);
    const admin = await readAdminRoutes(page);
    console.log(`crawl: ${navigation.length} sections on the navigation, ${admin.length} in Administration`);

    for (const item of [...navigation, ...admin]) {
      const key = item.route === "#" ? "Home" : item.route.slice(1);
      const section: Section = { label: item.label, route: item.route };
      try {
        await openRoute(page, item.route);
        const hash = await page.evaluate(() => location.hash);
        if (item.route !== "#" && hash !== item.route) throw new Error(`route did not open (hash ${hash || "empty"})`);
        section.list = await readList(page);
        section.create = await readCreate(page, item.route);
        if (item.route === "#Admin") section.links = admin.map((link) => link.label);
        texts[key] = await readText(page);
        // A hub's links are part of what it is; without them a cached sentence
        // would keep the old, incomplete list forever.
        section.textHash = hashOf(`${texts[key]}|${section.links?.join(",") ?? ""}`);
      } catch (error) {
        section.error = error instanceof Error ? error.message.split("\n")[0] : String(error);
        failures.push(`${key}: ${section.error}`);
      }
      sections[key] = section;
      const views = [section.list && "list", section.create && "create"].filter(Boolean).join("+");
      console.log(`crawl: ${key.padEnd(22)} ${section.label.padEnd(20)} ${section.error ?? views}`);
    }
  } finally {
    await session.close();
  }

  const llm = DESCRIBE && config.voice.apiKey
    ? openRouterLlm({ apiKey: config.voice.apiKey, baseUrl: config.voice.baseUrl, model: config.voice.agentModel })
    : null;
  let made = 0;
  let reused = 0;
  if (llm) {
    for (const [key, section] of Object.entries(sections)) {
      const cached = previous?.sections?.[key];
      if (cached?.what && cached.textHash === section.textHash) {
        section.what = cached.what;
        reused += 1;
        continue;
      }
      const text = texts[key] ?? "";
      const what = await describe(llm, section, text).catch((error) => {
        console.log(`crawl: describe ${key} failed: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
        return null;
      });
      if (what) {
        section.what = what;
        made += 1;
      }
    }
    console.log(`crawl: descriptions ${made} made, ${reused} reused`);
  } else {
    console.log(
      DESCRIBE
        ? "crawl: descriptions skipped (OPENROUTER_API_KEY is not set)"
        : "crawl: descriptions skipped (--no-describe)",
    );
  }

  const map = {
    app: { name: "EspoCRM", baseUrl: APP_URL, crawledAt: new Date().toISOString() },
    sections,
  };
  await mkdir("site", { recursive: true });
  await writeFile(OUT, `${JSON.stringify(map, null, 2)}\n`);

  const withList = Object.values(sections).filter((section) => section.list).length;
  const withCreate = Object.values(sections).filter((section) => section.create).length;
  const withWhat = Object.values(sections).filter((section) => section.what).length;
  console.log(
    `crawl: ${Object.keys(sections).length} sections, ${withList} with a list, ${withCreate} with a create form, ${withWhat} described, ${
      Date.now() - started
    }ms → ${OUT}`,
  );

  if (failures.length) {
    console.error(`crawl: FAIL (${failures.length}):\n  ${failures.join("\n  ")}`);
    process.exit(1);
  }
  console.log("crawl: PASS");
}

await main();
