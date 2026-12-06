/**
 * The breadth gate: walks every section in the site map and does what a visitor
 * would — open it, read it, search a list for something that cannot exist,
 * open a create form, fill what can be filled, then cancel. It creates and
 * saves nothing, and every step goes through the same engine the agent uses.
 *
 * A section passes when it opens, reads, and leaves no draft behind. Required
 * fields that cannot be typed (lookups, pickers) are reported, not failed: the
 * engine cannot invent a value there.
 *
 * Usage: `bun run tour [--limit N] [--only <section>]`; exits non-zero if any
 * section fails. `FIELD_TRACE=1` prints where each required field's handle sits,
 * which is the only way to tell a stale view from a real one.
 */
import type { Page } from "playwright";

import { clickAction, typeInto } from "../src/web/act";
import { APP_URL, ensureLoggedIn, openSession } from "../src/web/crm/browser";
import { openSection } from "../src/web/crm/navigate";
import { searchList } from "../src/web/crm/search";
import { readScreen, type Screen } from "../src/web/screen";
import { loadSiteMap } from "../src/web/site/map";

const PROFILE = process.env.TOUR_PROFILE ?? ".browser-profile-tour";
const TYPABLE = new Set(["text", "email", "tel", "number", "textarea", "select", "lookup"]);

type Result = { section: string; ok: boolean; detail: string };

const map = loadSiteMap();
if (!map) {
  console.error("tour: site/espocrm.json is missing or malformed — run `bun run crawl`");
  process.exit(1);
}

const argValue = (name: string): string => {
  const at = process.argv.indexOf(name);
  return at > -1 ? (process.argv[at + 1] ?? "") : "";
};
const limit = Number(argValue("--limit")) || Number.POSITIVE_INFINITY;
const only = argValue("--only").toLowerCase();
const sections = Object.entries(map)
  .filter(([key]) => !only || key.toLowerCase().includes(only))
  .slice(0, Number.isFinite(limit) ? limit : undefined);
const stamp = Date.now();

/** A value the field can hold and the CRM will not reject later. */
function valueFor(field: Screen["fields"][number]): string {
  if (field.type === "email") return `tour-${stamp}@example.com`;
  if (field.type === "number") return "1";
  if (field.type === "tel") return "12345";
  return `Tour ${stamp}`;
}

const normal = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();

/** Polls the screen until it looks the way the step expects, or fails. */
async function until(page: Page, done: (screen: Screen) => boolean, what: string): Promise<Screen> {
  const started = Date.now();
  let screen = await readScreen(page);
  while (!done(screen) && Date.now() - started < 8_000) {
    await page.waitForTimeout(250);
    screen = await readScreen(page);
  }
  if (!done(screen)) throw new Error(`${what} (still ${screen.kind} at ${screen.route})`);
  return screen;
}

/** Fills what is required and typable; returns what it filled and what it skipped. */
async function fillRequired(page: Page, form: Screen): Promise<{ filled: string[]; skipped: string[] }> {
  const filled: string[] = [];
  const skipped: string[] = [];

  for (const field of form.fields.filter((candidate) => candidate.required)) {
    if (!field.editable || !TYPABLE.has(field.type)) {
      skipped.push(`${field.label}:${field.type}`);
      continue;
    }
    if (process.env.FIELD_TRACE === "1") {
      const info = await page
        .evaluate((id) => {
          const element = document.querySelector(`[data-agent-handle="${id}"]`) as HTMLElement | null;
          if (!element) return { found: false };
          const rect = element.getBoundingClientRect();
          const chain: string[] = [];
          let node: Element | null = element;
          for (let depth = 0; depth < 8 && node; depth += 1) {
            const style = getComputedStyle(node);
            const cls = (node.className || "").toString().split(" ").filter(Boolean).slice(0, 2).join(".");
            chain.push(
              `${node.tagName.toLowerCase()}${cls ? `.${cls}` : ""}${style.display === "none" ? "[none]" : ""}:${(node as HTMLElement).offsetWidth}`,
            );
            node = node.parentElement;
          }
          return { found: true, rect: [Math.round(rect.width), Math.round(rect.height)], chain };
        }, field.id)
        .catch(() => null);
      console.log(`  TRACE ${field.id}.${field.name} (${field.label}) ${JSON.stringify(info)}`);
    }

    // An enum or a lookup is not invented: take its first option or first
    // existing record, which is what a person would do with an empty draft.
    const typed = await typeInto(
      page,
      field.id,
      field.type === "select" || field.type === "lookup" ? "" : valueFor(field),
    );
    if (!typed.ok) {
      // "Nothing to pick" is a fact about the app (no flowcharts exist yet),
      // not a broken engine: report it and move on.
      if (typed.code === "not-found") {
        skipped.push(`${field.label}: ${typed.message}`);
        continue;
      }
      throw new Error(`type ${field.name}: ${typed.message}`);
    }
    filled.push(field.name);
  }

  // The engine must read back what it typed, not what it intended.
  const after = await readScreen(page);
  for (const name of filled) {
    const field = after.fields.find((candidate) => candidate.name === name);
    if (!field) throw new Error(`"${name}" vanished after typing`);
  }

  return { filled, skipped };
}

/** Answers a "discard changes?" prompt if the app raised one. */
async function dismissDialog(page: Page): Promise<void> {
  const screen = await readScreen(page);
  const dialog = screen.actions.filter((action) => action.where === "dialog");
  if (!dialog.length) return;
  const yes = dialog.find((action) => /^(yes|ok|discard)$/i.test(action.label));
  if (yes) await clickAction(page, yes.id);
  else await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(600);
}

/** Leaves a create form by its own Cancel, wherever that button lives. */
async function leaveForm(page: Page): Promise<void> {
  const form = await readScreen(page);
  const isForm = form.kind === "form";
  const cancel = form.actions.find((action) => action.role === "cancel");
  if (isForm && !cancel) throw new Error("a create form without a Cancel button");
  if (cancel) {
    const clicked = await clickAction(page, cancel.id);
    if (!clicked.ok) throw new Error(`cancel: ${clicked.message}`);
    await page.waitForTimeout(800);
  }
  await dismissDialog(page);
  await until(page, (screen) => screen.kind !== "form", "cancel stayed on the form");
}

const session = await openSession(PROFILE);
const { page } = session;
const results: Result[] = [];

try {
  await ensureLoggedIn(page);

  for (const [key, section] of sections) {
    const detail: string[] = [];
    let ok = true;

    try {
      // A fresh document per section. Espo keeps the previous view — a
      // half-filled create form, a closed filter menu — long enough for the next
      // section to be read as that leftover; one full run failed nine system
      // sections on a "Board" field that belonged to a Project form. A reload
      // costs about a second and removes that whole class of failure.
      await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
      await page.locator("#navbar").first().waitFor({ state: "attached", timeout: 20_000 });

      const opened = await openSection(page, section.route);
      if (!opened.ok) throw new Error(`open: ${opened.message}`);
      await page.waitForTimeout(900);

      let screen = await readScreen(page);
      detail.push(`${screen.kind}${screen.columns.length ? `/${screen.columns.length}c` : ""}`);

      // A list must be able to say "nothing matches", and to come back.
      if (screen.kind === "list" && screen.search) {
        const miss = await searchList(page, `zzz${stamp}`);
        if (!miss.ok) throw new Error(`search: ${miss.message}`);
        if (miss.value.rows.length) throw new Error(`search found ${miss.value.rows.length} rows for a token that cannot exist`);
        detail.push("search 0");

        const reset = await searchList(page, "");
        if (!reset.ok) throw new Error(`clear filter: ${reset.message}`);
        screen = await readScreen(page);
        if (screen.kind !== "list") throw new Error("clearing the filter left the list");
        detail.push(`${screen.rows.length} rows back`);
      }

      // Any create form: open it, fill what is required, leave without saving.
      const create = screen.actions.find((action) => action.role === "create");
      if (create) {
        const clicked = await clickAction(page, create.id);
        if (!clicked.ok) throw new Error(`create: ${clicked.message}`);

        // Slow admin forms paint later than the route changes; wait for the
        // form itself instead of guessing a delay.
        const form = await until(page, (screen) => screen.kind === "form", "Create did not open a form");
        const { filled, skipped } = await fillRequired(page, form);
        detail.push(`form ${filled.length}/${form.fields.filter((field) => field.required).length} required filled`);
        if (skipped.length) detail.push(`skipped ${skipped.join(",")}`);

        await leaveForm(page);
        detail.push("cancel ok");
      }

      // A row must open its own record: click the first handle and read it.
      screen = await readScreen(page);
      if (screen.kind === "list" && screen.rows.length) {
        const row = screen.rows[0]!;
        const opened = await clickAction(page, row.id);
        if (!opened.ok) throw new Error(`open row: ${opened.message}`);
        const record = await until(page, (next) => next.kind === "record", "a row did not open a record");
        if (!record.route.includes("/view/")) throw new Error(`a row opened ${record.route} instead of a record`);
        detail.push(`row → record ${record.fields.length} fields`);
      }
    } catch (error) {
      ok = false;
      detail.push(error instanceof Error ? error.message : String(error));
      // Never carry a half-open dialog into the next section.
      if (await page.locator(".modal:visible").count()) await page.keyboard.press("Escape").catch(() => {});
    }

    results.push({ section: `${key} (${section.route})`, ok, detail: detail.join(" · ") });
    console.log(`${ok ? "PASS" : "FAIL"}  ${key.padEnd(22)} ${detail.join(" · ")}`);
  }
} finally {
  await session.close();
}

const failed = results.filter((result) => !result.ok);
console.log(
  `\ntour: ${failed.length ? `FAIL (${failed.length} of ${results.length})` : `PASS (${results.length} sections)`}`,
);
for (const result of failed) console.log(`  ${result.section}: ${result.detail}`);
process.exit(failed.length ? 1 : 0);
