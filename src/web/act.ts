import type { Locator, Page } from "playwright";

import { clickWithPointer, highlightTarget, pointAt } from "./crm/pointer";
import { searchList } from "./crm/search";
import { splitDateTime, timeNameOf, type DateTimeParts } from "./datetime";
import { matchOption, normalizeOption } from "./options";
import { recordName } from "./screen";
import { lastHandles, readScreen, type HandleIdentity, type Screen, type ScreenAction, type ScreenField } from "./screen";

/**
 * Actions on screen handles. A handle is a promise about what the model saw:
 * `f2` meant "the field labelled Last Name" when it was handed out. Every call
 * re-reads the page first and refuses when the label, name or role behind that
 * handle changed — so an interrupted turn cannot type into the wrong box or
 * press a different button.
 */

export type ActFailure = {
  ok: false;
  code: "stale" | "not-found" | "not-editable" | "needs-confirmation" | "not-submit" | "page-error";
  message: string;
};

export type ActResult<T> = { ok: true; value: T } | ActFailure;

const HANDLE = /^[far]\d+$/;

const failure = (code: ActFailure["code"], message: string): ActFailure => ({ ok: false, code, message });

const messageOf = (error: unknown): string =>
  error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error);

/** The marker `readScreen` writes on every element it hands out a handle for. */
const marker = (page: Page, id: string) => page.locator(`[data-agent-handle="${id}"]`);

/** True only when two snapshots mean the same element behind a handle. */
export function sameHandle(before: HandleIdentity, now: HandleIdentity): boolean {
  return before.kind === now.kind && before.label === now.label && before.name === now.name && before.role === now.role;
}

/** A fresh screen plus proof that the handle still names the same thing. */
async function resolve(
  page: Page,
  id: string,
): Promise<{ ok: true; screen: Screen; field?: ScreenField; action?: ScreenAction; row?: Screen["rows"][number] } | ActFailure> {
  if (!HANDLE.test(id)) return failure("not-found", `"${id}" is not a handle; use the ids from the last screen read`);

  const before = lastHandles(page).get(id);
  const screen = await readScreen(page);
  const field = screen.fields.find((candidate) => candidate.id === id);
  const action = screen.actions.find((candidate) => candidate.id === id);
  const row = screen.rows.find((candidate) => candidate.id === id);
  if (!field && !action && !row) return failure("not-found", `there is no ${id} on this screen; read the screen again`);

  const now: HandleIdentity = field
    ? { kind: "field", label: field.label, name: field.name, role: "" }
    : action
      ? { kind: "action", label: action.label, name: "", role: action.role }
      : { kind: "row", label: row!.label, name: row!.key, role: "open" };

  if (before && !sameHandle(before, now)) {
    return failure("stale", `${id} was "${before.label}", now it is "${now.label}"; read the screen again`);
  }

  return { ok: true, screen, field, action, row };
}

/**
 * Espo leaves its calendar open after a typed date, and the popup swallows the
 * next control: clicking Duration timed out for 10 s under it (measured). Blur
 * does nothing and Escape reverts the typed date, so the popup is dismissed the
 * way a person dismisses it — a click on empty space inside the field's own cell.
 */
async function closePickers(page: Page, cell: string): Promise<void> {
  // A typed date has to reach the widget before the calendar is hidden. `fill`
  // only fires `input`; `hide()` alone therefore writes the calendar's own date
  // back (measured: 08.12 typed, 07.12 after closing), and a click outside does
  // the same. Commit the value, sync the widget, then hide it — after that no
  // popup is left over the next control, where it swallowed clicks for 10 s.
  const dismissed = await page
    .evaluate(() => {
      const input = document.activeElement as HTMLInputElement | null;
      if (!input || input.tagName !== "INPUT") return false;
      const inputKind = input.classList.contains("time-part")
        ? "time"
        : /^espo-date/.test(input.getAttribute("autocomplete") ?? "")
          ? "date"
          : "";
      if (!inputKind) return false;

      input.dispatchEvent(new Event("change", { bubbles: true }));
      type Widget = Record<string, (arg?: unknown) => unknown> & { datepicker?: unknown; timepicker?: unknown };
      const view = window as unknown as { $?: (target: Element) => Widget };
      if (typeof view.$ !== "function") return false;
      const widget = view.$(input);
      if (inputKind === "date" && typeof widget.datepicker === "function") {
        widget.datepicker("update", input.value);
        widget.datepicker("hide");
      }
      if (inputKind === "time" && typeof widget.timepicker === "function") {
        widget.timepicker("setTime", input.value);
        widget.timepicker("hide");
      }
      return true;
    })
    .catch(() => false);
  if (dismissed) {
    await page.waitForTimeout(80);
    return;
  }

  // A field without a widget of its own: nothing to close.
  const open = await page
    .evaluate(() =>
      [...document.querySelectorAll(".datepicker, .ui-timepicker")].some(
        (node) => (node as HTMLElement).getBoundingClientRect().width > 0,
      ),
    )
    .catch(() => false);
  if (!open) return;

  // No jQuery on the page: dismiss it the way a person does, on empty space
  // inside the field's own cell.
  const spot = await page
    .evaluate((name) => {
      const host = document.querySelector(`.cell[data-name="${name}"]`) as HTMLElement | null;
      const rect = host?.getBoundingClientRect();
      return rect ? { x: Math.round(rect.right - 4), y: Math.round(rect.top + 4) } : null;
    }, cell)
    .catch(() => null);
  if (spot) await page.mouse.click(spot.x, spot.y).catch(() => {});
  await page.waitForTimeout(120);
}

/**
 * Fills one date or time control by its name, re-reading the page when the
 * widget swaps the element underneath us: setting the date re-renders the time
 * control (Espo recomputes the range), and a handle from before that swap waits
 * out the whole timeout. Two passes, the second only after a fresh read.
 */
/**
 * Espo's date and time controls are masked: a value set in one go is thrown
 * away by the mask, and the field stays empty — measured on the contact's
 * Birthday, where `fill("23.03.1985")` left "" and the agent told the visitor
 * three times that the app would not take a date. Typing it key by key is what
 * the mask accepts; a field that took the fill is left alone.
 */
async function typeThroughMask(page: Page, target: Locator, value: string): Promise<void> {
  if (!value) return;
  // Espo's own date/time controls (`autocomplete="espo-…"`) keep their state in
  // the widget, not in the input: a value set by `fill` looks right until the
  // field is left, and then the widget writes its own empty state back. Those
  // fields are always typed; anything else keeps the fast path.
  const masked = await target
    .evaluate((element) => (element.getAttribute("autocomplete") ?? "").startsWith("espo-"))
    .catch(() => false);
  if (!masked) {
    const held = await target.inputValue({ timeout: 2_000 }).catch(() => value);
    if (held) return;
  }
  await target.click({ timeout: 5_000 }).catch(() => {});
  await target.press("ControlOrMeta+a").catch(() => {});
  await target.press("Backspace").catch(() => {});
  await target.type(value, { delay: 25 });
  await page.keyboard.press("Tab").catch(() => {});
  await page.waitForTimeout(150);
}

async function fillControl(page: Page, name: string, value: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const screen = await readScreen(page);
    const field = screen.fields.find((candidate) => candidate.name === name);
    if (!field) return false;
    const target = marker(page, field.id);
    if ((await target.count()) !== 1) continue;
    try {
      await pointAt(page, target);
      await target.fill(value, { timeout: attempt === 0 ? 1_500 : 10_000 });
      await typeThroughMask(page, target, value);
      await closePickers(page, field.cell);
      return true;
    } catch {
      // The control was re-rendered mid-fill; the next pass takes the new one,
      // after the repaint it is waiting for.
      await page.waitForTimeout(150);
    }
  }
  return false;
}

/** Sets a date and its time as one value, and leaves no calendar open behind. */
async function fillDateTime(
  page: Page,
  dateField: ScreenField,
  timeField: ScreenField,
  parts: DateTimeParts,
): Promise<ActResult<{ field: string; value: string; onForm: boolean }>> {
  const date = marker(page, dateField.id);
  if ((await date.count()) !== 1) {
    return failure("stale", `"${dateField.label}" is no longer on screen; read the screen again`);
  }

  if (!(await fillControl(page, dateField.name, parts.date))) {
    return failure("page-error", `"${dateField.label}" could not be typed into`);
  }
  if (parts.time && !(await fillControl(page, timeField.name, parts.time))) {
    return failure("page-error", `"${timeField.label}" could not be typed into`);
  }

  // The CRM may move the end of a range to keep it after the start; what it
  // holds is the only honest answer, and the model reads it from here.
  const after = await readScreen(page);
  const heldDate = after.fields.find((candidate) => candidate.name === dateField.name);
  const heldTime = after.fields.find((candidate) => candidate.name === timeField.name);
  return {
    ok: true,
    value: {
      field: dateField.name,
      value: `${heldDate?.value ?? ""} ${heldTime?.value ?? ""}`.trim(),
      onForm: after.kind === "form",
    },
  };
}

/** Writes one value into the field behind a handle and returns what it holds. */
export async function typeInto(
  page: Page,
  fieldId: string,
  value: string,
): Promise<ActResult<{ field: string; value: string; onForm: boolean }>> {
  try {
    const resolved = await resolve(page, fieldId);
    if (!resolved.ok) return resolved;
    const { screen, field } = resolved;
    if (!field) return failure("not-found", `${fieldId} is an action, not a field`);
    if (!field.editable) return failure("not-editable", `"${field.label}" cannot be typed into`);

    // "08.12.2026 12:00" on either half of a date-time cell fills both controls:
    // one sentence in, one action out, and no half-set end date.
    const pair = splitDateTime(value);
    if (pair) {
      const dateField = field.name.endsWith("-time")
        ? screen.fields.find((candidate) => candidate.name === field.name.slice(0, -5))
        : field;
      const timeField = dateField ? screen.fields.find((candidate) => candidate.name === timeNameOf(dateField.name)) : undefined;
      if (dateField && timeField) return fillDateTime(page, dateField, timeField, pair);
    }

    const target = marker(page, fieldId);
    if ((await target.count()) !== 1) {
      return failure("stale", `"${field.label}" is no longer on screen as ${fieldId}; read the screen again`);
    }

    if (field.type === "checkbox") {
      await pointAt(page, target);
      await target.setChecked(/^(true|yes|1)$/i.test(value), { timeout: 10_000 });
    } else if (field.type === "select") {
      // A selectize enum: open it, read the options, take the matching one. An
      // empty value means "the first option", which is how the tour fills a
      // required enum without inventing a label.
      //
      // Do not type to filter: Espo's selectize drops the shown item while
      // filtering and closes the list on a miss, which left the form looking
      // empty after a wrong value. Every enum option is already in the DOM, so
      // a match and a click are enough.
      const box = target.locator(".selectize-input").first();
      await clickWithPointer(page, box, { timeout: 10_000 });
      const dropdown = page.locator(".selectize-dropdown:visible").last();
      await dropdown.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});

      // Read the option and the element it lives on in one pass: a selectize
      // dropdown for a nullable enum starts with an empty placeholder, so the
      // n-th real label is not the n-th element. Clicking by the old index chose
      // "Mrs." when "Dr." was asked for.
      const options = await dropdown
        .locator(".option")
        .evaluateAll((nodes) =>
          nodes
            .map((node, position) => ({ position, text: (node.textContent ?? "").replace(/\s+/g, " ").trim() }))
            .filter((option) => option.text.length > 0),
        )
        .catch(() => [] as { position: number; text: string }[]);
      const labels = options.map((option) => option.text);
      const index = matchOption(labels, value);
      if (index < 0) {
        // Close the list by clicking the field's own label: Escape would cancel
        // the whole edit form in Espo, and the form must stay usable after a
        // refusal. The refusal names the options that do exist.
        const close = field.cell ? page.locator(`.cell[data-name="${field.cell}"] label`).first() : null;
        if (close && (await close.count())) await close.click({ timeout: 3_000 }).catch(() => {});
        else await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(150);
        if (!labels.length) return failure("not-found", `"${field.label}" shows no options to choose from`);
        return failure(
          "not-found",
          `no option matches "${value}" in ${field.label}; options: ${labels.slice(0, 8).join(", ")}`,
        );
      }
      await clickWithPointer(page, dropdown.locator(".option").nth(options[index]!.position), { timeout: 10_000 });
      const chosen = labels[index]!;

      // Selectize rebuilds the control on a choice and the handle goes with it,
      // so the proof is read by name instead of from the marked element: a
      // locator on a gone handle waited out its 30 s timeout on every select —
      // measured 33 s per change, which read as a frozen demo. The proof is the
      // field's own chosen item, not the whole cell: a sibling select in the same
      // cell (Preferences holds three) must not be able to satisfy it.
      const applied = () =>
        page.evaluate(
          ({ name, cell, want }) => {
            const box =
              document.querySelector(`.field[data-name="${name}"]`) ??
              document.querySelector(`.cell[data-name="${cell}"] .field`);
            const picked = [...(box?.querySelectorAll(".selectize-input .item") ?? [])]
              .map((node) => node.textContent ?? "")
              .join(" ")
              .replace(/\s+/g, " ");
            return picked.includes(want);
          },
          { name: field.name, cell: field.cell || field.name, want: chosen },
        );
      let shown = await applied();
      for (let attempt = 0; attempt < 8 && !shown; attempt += 1) {
        await page.waitForTimeout(80);
        shown = await applied();
      }
      if (!shown) return failure("page-error", `"${field.label}" did not take "${chosen}"`);
      return { ok: true, value: { field: field.name, value: chosen, onForm: screen.kind === "form" } };
    } else if (field.type === "lookup") {
      // A link field: open its own picker, search there, take the matching row.
      // An empty value means "the first existing record", which is how a
      // required link is filled without inventing a name.
      const picker = page.locator(`[data-agent-picker="${fieldId}"]`);
      if ((await picker.count()) !== 1) {
        return failure("stale", `"${field.label}" has no picker any more; read the screen again`);
      }
      await picker.click({ timeout: 10_000 });

      const modal = page.locator(".modal:visible").first();
      await modal.waitFor({ state: "visible", timeout: 8_000 });

      const openModal = () =>
        page.evaluate(() => {
          const open = [...document.querySelectorAll(".modal")].find((modal) => (modal as HTMLElement).offsetWidth > 0);
          return open ? [...open.querySelectorAll(".list-row")].map((row) => row.textContent ?? "").join("|") : "";
        });
      const labelsNow = () =>
        page.evaluate(() => {
          const open = [...document.querySelectorAll(".modal")].find((modal) => (modal as HTMLElement).offsetWidth > 0);
          if (!open) return [] as string[];
          return [...open.querySelectorAll(".list-row")]
            .map((row) =>
              (row.querySelector('a[href*="/view/"]')?.textContent ?? row.textContent ?? "").replace(/\s+/g, " ").trim(),
            )
            .filter(Boolean);
        });

      const before = await openModal();
      const filter = modal.locator('input[data-name="textFilter"]').first();
      if (value.trim() && (await filter.count())) {
        await filter.fill(value);
        await filter.press("Enter");
        // The picker list refetches on its own; wait for the rows to change
        // rather than for a delay, exactly as the list search does.
        await page
          .waitForFunction(
            (previous) => {
              const open = [...document.querySelectorAll(".modal")].find((modal) => (modal as HTMLElement).offsetWidth > 0);
              const now = open ? [...open.querySelectorAll(".list-row")].map((row) => row.textContent ?? "").join("|") : "";
              return now !== previous;
            },
            before,
            { timeout: 8_000 },
          )
          .catch(() => {});
      } else {
        await page
          .waitForFunction(() => {
            const open = [...document.querySelectorAll(".modal")].find((modal) => (modal as HTMLElement).offsetWidth > 0);
            return Boolean(open?.querySelector(".list-row"));
          }, null, { timeout: 8_000 })
          .catch(() => {});
      }

      // A refusal must leave the form usable: close the picker explicitly,
      // Escape is not guaranteed to reach it.
      const closePicker = async () => {
        const close = modal.getByRole("button", { name: "Cancel", exact: true }).first();
        if (await close.count()) await close.click({ timeout: 5_000 }).catch(() => {});
        await modal.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});
      };

      const labels = await labelsNow();
      if (!labels.length) {
        // Say what does exist instead of leaving the agent to guess.
        let found: string[] = [];
        if (value.trim() && (await filter.count())) {
          await filter.fill("").catch(() => {});
          await filter.press("Enter").catch(() => {});
          await page
            .waitForFunction(() => {
              const open = [...document.querySelectorAll(".modal")].find((modal) => (modal as HTMLElement).offsetWidth > 0);
              return Boolean(open?.querySelector(".list-row"));
            }, null, { timeout: 4_000 })
            .catch(() => {});
          found = await labelsNow();
        }
        await closePicker();
        const list = found.length ? `; found: ${found.slice(0, 5).join(", ")}` : "";
        return failure(
          "not-found",
          value.trim() ? `no record matches "${value}" for ${field.label}${list}` : `the picker for ${field.label} shows no records`,
        );
      }

      const index = matchOption(labels, value);
      if (index < 0) {
        await closePicker();
        return failure(
          "not-found",
          `no record matches "${value}" for ${field.label}; found: ${labels.slice(0, 5).join(", ")}`,
        );
      }

      await clickWithPointer(page, modal.locator(".list-row").nth(index).locator('a[href*="/view/"]').first(), {
        timeout: 10_000,
      });
      await modal.waitFor({ state: "hidden", timeout: 8_000 }).catch(() => {});

      // Typing a name without picking a record leaves the hidden id empty, and
      // the CRM would silently save a link to nothing. The id is the proof.
      const chosen = labels[index]!;
      const after = await readScreen(page);
      const now = after.fields.find((candidate) => candidate.name === field.name);
      const fresh = page.locator(`[data-agent-handle="${now?.id ?? fieldId}"]`);
      const linkId = await fresh
        .evaluate((input) => {
          const cell = input.closest(".cell[data-name]");
          return (cell?.querySelector('input[type="hidden"][data-name$="Id"]') as HTMLInputElement | null)?.value ?? "";
        })
        .catch(() => "");
      const shown = now?.value ?? (await fresh.inputValue().catch(() => ""));
      if (!linkId || !normalizeOption(shown).includes(normalizeOption(chosen))) {
        return failure("page-error", `the picker did not set ${field.label}`);
      }
      return { ok: true, value: { field: field.name, value: chosen, onForm: screen.kind === "form" } };
    } else {
      await pointAt(page, target);
      await target.fill(value, { timeout: 10_000 });
      await typeThroughMask(page, target, value);
      await closePickers(page, field.cell);
    }

    // The input decides what it holds: a lookup may rewrite what was typed, and
    // the model must be told that rather than assume its string stuck.
    const actual = await target.inputValue({ timeout: 5_000 }).catch(() => value);
    return { ok: true, value: { field: field.name, value: actual, onForm: screen.kind === "form" } };
  } catch (error) {
    return failure("page-error", messageOf(error));
  }
}

/**
 * The areas of a page an answer can be about. A visitor saying "this list" or
 * "the toolbar" means the whole region, not a handle, and the model should be
 * able to show it without inventing a selector.
 */
const REGIONS: Record<string, string> = {
  list: ".list-container, .list",
  table: ".list-container, .list",
  form: ".record",
  record: ".record",
  toolbar: ".page-header .header-buttons",
  button: ".page-header .header-buttons",
  menu: "#navbar",
  navigation: "#navbar",
  sidebar: "#navbar",
  search: ".search-container",
  dashboard: ".dashboard",
  folder: ".folders-container",
};

/** "the folders", "Lists", "record" → the selector of that area, or nothing. */
export function regionSelector(name: string): string {
  const key = name
    .trim()
    .toLowerCase()
    .replace(/^the\s+/, "")
    .replace(/s$/, "");
  return REGIONS[key] ?? "";
}

/**
 * Rings what the visitor asked about — "where is the table?" — without touching
 * it. A handle from the last read is the exact thing the model saw; a region
 * word ("list", "toolbar") rings that area; a section name falls back to its
 * menu item, which is what a person would point at.
 */
export async function highlightOnScreen(page: Page, target: string): Promise<ActResult<{ label: string }>> {
  const wanted = target.trim();
  if (!wanted) return failure("not-found", "nothing was named to highlight");

  if (HANDLE.test(wanted)) {
    const resolved = await resolve(page, wanted);
    if (!resolved.ok) return resolved;
    const label = resolved.field?.label ?? resolved.action?.label ?? resolved.row?.label ?? wanted;
    const element = marker(page, wanted);
    if ((await element.count()) !== 1) {
      return failure("stale", `"${label}" is no longer on screen as ${wanted}; read the screen again`);
    }
    await highlightTarget(page, element);
    return { ok: true, value: { label } };
  }

  const region = regionSelector(wanted);
  if (region) {
    const area = page.locator(region).first();
    if (await area.count()) {
      const box = await area.boundingBox().catch(() => null);
      if (box && box.width > 1 && box.height > 1) {
        await highlightTarget(page, area, 5_000);
        return { ok: true, value: { label: wanted } };
      }
    }
  }

  const section = page.locator("#navbar a").filter({ hasText: wanted }).first();
  if (!(await section.count())) {
    return failure("not-found", `"${target}" is not a handle from the last read and no menu item matches it`);
  }
  await highlightTarget(page, section);
  return { ok: true, value: { label: wanted } };
}

/**
 * Espo paints the view before its data lands: opening a mail folder shows "No
 * Data" for a moment, and a read in that window said "the folder is empty" while
 * two drafts were on their way. So a click that can repaint a list waits for the
 * list itself: rows on screen and not growing, the app's own "nothing here"
 * standing still, or the list gone for good (the click opened a form).
 */
async function settleList(page: Page): Promise<void> {
  const view = () =>
    page
      .evaluate(() => {
        const list = Boolean(document.querySelector(".list-container, .list"));
        const rows = document.querySelectorAll(".list-row").length;
        const empty = Boolean(document.querySelector(".no-data"));
        const busy = document.querySelectorAll(".list-container .spinner, .list-container .loading").length;
        return { list, rows, empty, busy };
      })
      .catch(() => null);

  let last = "";
  let steady = 0;
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    await page.waitForTimeout(80);
    const now = await view();
    if (!now) return;
    const signature = now.list ? `${now.rows}|${now.empty}|${now.busy}` : "gone";
    steady = signature === last ? steady + 1 : 0;
    last = signature;
    // Data is up. An empty list is believed once it has stood still, and so is
    // a list that went away — but the second takes longer, because a view swap
    // can drop the container for a few frames before the new one mounts.
    if (steady >= 3 && (now.rows > 0 || now.empty)) return;
    if (steady >= 6 && !now.list) return;
  }
}

/**
 * Presses the button behind a handle. Saving is not here on purpose: a submit
 * goes through `submit`, which needs a confirmed draft, so no click can bypass
 * the gate.
 */
export async function clickAction(
  page: Page,
  actionId: string,
): Promise<ActResult<{ label: string; role: string; where: string }>> {
  try {
    const resolved = await resolve(page, actionId);
    if (!resolved.ok) return resolved;

    // A row is clicked through the same handle and reports the record it opened.
    if (resolved.row) {
      if (!resolved.row.key) return failure("not-found", `"${resolved.row.label}" has no record link to open`);
      const link = marker(page, actionId);
      if ((await link.count()) !== 1) {
        return failure("stale", `"${resolved.row.label}" is no longer on screen; read the screen again`);
      }
      await clickWithPointer(page, link, { timeout: 10_000 });
      try {
        await page.waitForFunction(() => /\/view\//.test(location.hash), null, { timeout: 15_000 });
      } catch {
        return failure("page-error", `"${resolved.row.label}" did not open a record`);
      }
      return { ok: true, value: { label: resolved.row.label, role: "open", where: "row" } };
    }

    const { action } = resolved;
    if (!action) return failure("not-found", `${actionId} is a field, not an action`);
    if (action.role === "submit") {
      return failure("needs-confirmation", `"${action.label}" saves; use submit(${actionId}) so the draft is confirmed`);
    }
    if (action.role === "destructive") {
      return failure("needs-confirmation", `"${action.label}" deletes; use remove() so the user confirms this record`);
    }

    const target = marker(page, actionId);
    if ((await target.count()) !== 1) {
      return failure("stale", `"${action.label}" is no longer on screen as ${actionId}; read the screen again`);
    }

    // Was there a list before the click at all? A toolbar button on a form
    // cannot repaint one, and waiting for it would only add delay.
    const before = await page
      .evaluate(() => ({
        list: Boolean(document.querySelector(".list-container, .list")),
        hash: location.hash,
      }))
      .catch(() => ({ list: false, hash: "" }));
    await clickWithPointer(page, target, { timeout: 10_000 });
    // A button that changes the view — a folder, a tab, "Show more" — has not
    // finished when its click returns: the data lands a moment later. A route
    // change is the app fetching a new view, so let that request land first; the
    // old "No Data" stays on screen until it does.
    if (before.list && action.where !== "dialog") {
      const after = await page.evaluate(() => location.hash).catch(() => before.hash);
      if (after !== before.hash) await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
      await settleList(page);
    }
    return { ok: true, value: { label: action.label, role: action.role, where: action.where } };
  } catch (error) {
    return failure("page-error", messageOf(error));
  }
}

export type SaveAnswer = {
  outcome: "saved" | "validation" | "duplicate" | "unchanged";
  url: string;
  /** The cells the CRM marked, when it marked any. */
  messages: string[];
};

/**
 * Waits for the CRM to answer a save. It answers in one of four ways: it opens
 * the record, it marks cells it rejects, it asks about a duplicate, or — on a
 * settings page saved in place — its Save button goes (or it says there was
 * nothing to save). Which one it was is read from the page, never assumed.
 */
export async function saveAnswer(page: Page, submitId?: string): Promise<SaveAnswer> {
  await page.waitForFunction(
    (id) => {
      const toast = document.querySelector("#notification") as HTMLElement | null;
      const notModified = Boolean(toast && toast.offsetWidth > 0 && /not modified/i.test(toast.textContent ?? ""));
      return (
        /\/view\//.test(location.hash) ||
        Boolean(document.querySelector(".record .cell.has-error")) ||
        // A prompt inserted but still fading in has no size yet; treating it as
        // open here would read the URL before it is actionable.
        Boolean([...document.querySelectorAll(".modal")].find((modal) => (modal as HTMLElement).offsetWidth > 0)) ||
        // A settings page (Preferences, Administration) saves in place: the
        // route does not change and no record view opens, so the Save button
        // going is the only proof that the page accepted it.
        (Boolean(id) && !document.querySelector(`[data-agent-handle="${id}"]`)) ||
        notModified
      );
    },
    submitId ?? null,
    { timeout: 20_000 },
  );

  if (await page.locator(".record .cell.has-error").count()) {
    const messages = await page.evaluate(() =>
      [...document.querySelectorAll(".record .cell.has-error")].map((cell) => cell.getAttribute("data-name") ?? "field"),
    );
    return { outcome: "validation", url: page.url(), messages };
  }
  if (await page.locator(".modal:visible").count()) return { outcome: "duplicate", url: page.url(), messages: [] };
  const unchanged = await page.evaluate(() => {
    const toast = document.querySelector("#notification") as HTMLElement | null;
    return Boolean(toast && toast.offsetWidth > 0 && /not modified/i.test(toast.textContent ?? ""));
  });
  if (unchanged) return { outcome: "unchanged", url: page.url(), messages: [] };
  return { outcome: "saved", url: page.url(), messages: [] };
}

/**
 * Presses a save button. The argument is the confirmation gate at the type
 * level: the only shape accepted carries `confirmed: true`, so no branch can
 * save a draft the user has not approved. Binding that yes to a draft revision
 * is the gate's job in `core/`.
 */
export async function submitAction(
  page: Page,
  actionId: string,
  gate: { confirmed: true },
): Promise<ActResult<SaveAnswer>> {
  void gate;
  try {
    const resolved = await resolve(page, actionId);
    if (!resolved.ok) return resolved;

    const { action } = resolved;
    if (!action) return failure("not-found", `${actionId} is a field, not an action`);
    if (action.role !== "submit") {
      return failure("not-submit", `"${action.label}" does not save; use click(${actionId}) instead`);
    }

    const target = marker(page, actionId);
    if ((await target.count()) !== 1) {
      return failure("stale", `"${action.label}" is no longer on screen as ${actionId}; read the screen again`);
    }

    await clickWithPointer(page, target, { timeout: 10_000 });
    return { ok: true, value: await saveAnswer(page, actionId) };
  } catch (error) {
    return failure("page-error", messageOf(error));
  }
}

/**
 * Answers an open dialog that asks whether to create a duplicate, with its own
 * Create button. It is separate from `click` on purpose: creating a duplicate is
 * a second question, and it needs the gate's separate consent.
 */
export async function confirmDialog(page: Page): Promise<ActResult<SaveAnswer>> {
  try {
    const screen = await readScreen(page);
    const create = screen.actions.find((action) => action.where === "dialog" && action.role === "create");
    if (!create) return failure("not-found", "no dialog with a Create button is open");

    const target = marker(page, create.id);
    if ((await target.count()) !== 1) return failure("stale", "the dialog changed; read the screen again");

    await clickWithPointer(page, target, { timeout: 10_000 });
    return { ok: true, value: await saveAnswer(page) };
  } catch (error) {
    return failure("page-error", messageOf(error));
  }
}

/**
 * Deletes the record that is open, then proves it is gone. The caller is the
 * gate's business: `remove` must not run unless the user said yes to this exact
 * record. EspoCRM keeps Remove inside the record's "…" menu, so the menu is
 * opened first; the confirmation dialog is answered by its Remove button, and
 * the old URL is reopened to check the record no longer exists.
 */
export async function removeRecord(
  page: Page,
  id: string,
  url: string,
): Promise<ActResult<{ id: string; label: string }>> {
  try {
    // The caller may be on another record after a previous delete.
    if (!page.url().includes(`/view/${id}`)) {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(800);
    }

    let screen = await readScreen(page);
    if (screen.kind !== "record") return failure("not-found", "no record is open to remove");

    // Remember what the record is called and where its list lives: after the
    // delete, absence from that list is the proof (the record's old URL still
    // renders a stale view, so the URL proves nothing).
    const values = Object.fromEntries(screen.fields.map((field) => [field.name, field.value]));
    const label = recordName(values) || screen.fields.find((field) => field.value.trim())?.value || "";
    const listRoute = url.split("/view/")[0] ?? "#";

    let remove = screen.actions.find((action) => action.role === "destructive");
    if (!remove) {
      const menu = page.locator(".record .detail-button-container .dropdown-toggle").first();
      if (!(await menu.count())) return failure("not-found", "this record has no Remove action");
      await menu.click({ timeout: 5_000 });
      await page.waitForTimeout(400);
      screen = await readScreen(page);
      remove = screen.actions.find((action) => action.role === "destructive");
    }
    if (!remove) return failure("not-found", "this record has no Remove action");

    await marker(page, remove.id).click({ timeout: 10_000 });

    const dialog = page.locator(".modal:visible").first();
    await dialog.waitFor({ state: "visible", timeout: 8_000 });
    const confirm = dialog.getByRole("button", { name: /^(remove|delete|yes|ok)$/i }).first();
    if (!(await confirm.count())) {
      await dialog.getByRole("button", { name: /^cancel$/i }).first().click({ timeout: 5_000 }).catch(() => {});
      return failure("not-found", "the delete dialog has no Remove button");
    }
    await confirm.click({ timeout: 10_000 });

    await page.waitForFunction((wanted) => !location.hash.includes(`/view/${wanted}`), id, { timeout: 15_000 });

    // Proof by list: search for the record's own label and require no row with
    // this id. Espo's router keeps showing a stale view at a deleted record's
    // URL, so opening that URL again would prove nothing.
    await page.goto(`${listRoute}`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(800);
    if (label) {
      const found = await searchList(page, label);
      if (!found.ok) return failure("page-error", `the list could not be searched to prove the delete: ${found.message}`);
    }
    const list = await readScreen(page);
    if (list.rows.some((row) => row.key === id)) {
      return failure("page-error", `record ${id} is still in the list after Remove`);
    }
    return { ok: true, value: { id, label } };
  } catch (error) {
    return failure("page-error", messageOf(error));
  }
}
