import type { Page } from "playwright";

import { digestLines } from "./digest";

/**
 * The page as data: what kind of screen it is, what can be typed where, which
 * buttons exist and which rows it shows. Handles (`f1`, `a1`, `r1`) are numbered
 * in DOM order, so re-reading an unchanged screen yields the same names.
 *
 * Kind comes from structure, not from a model: a record form has `.record` with
 * field values, a list has column headers, a dashboard has neither. The CRM's
 * div layout — `data-name` on cells, `.field` as the value box, `data-action` on
 * toolbar buttons — is read in the one `evaluate` below. Where the layout has
 * nothing, nothing is reported; a guessed field is worse than an absent one.
 */

export type ScreenKind = "form" | "record" | "list" | "dashboard" | "other";

export type ScreenField = {
  id: string;
  /** The site's own name for the control; falls back to its cell. */
  name: string;
  /** The cell the control belongs to: a name cell holds first and last name. */
  cell: string;
  label: string;
  type: "text" | "email" | "tel" | "number" | "date" | "checkbox" | "select" | "lookup" | "textarea" | "readonly";
  value: string;
  /** For a select: every choice it offers. Espo renders these in Selectize. */
  options?: string[];
  required: boolean;
  editable: boolean;
};

export type ScreenAction = {
  id: string;
  label: string;
  role: "submit" | "cancel" | "create" | "edit" | "destructive" | "tab" | "other";
  /** The record's own toolbar, the page's, a list's footer, or a dialog's. */
  where: "page" | "record" | "list" | "dialog";
};

export type ScreenRow = {
  id: string;
  /** The app's own id for the record, when the row carries one. */
  key: string;
  /** What the row is called: the link text a person would click. */
  label: string;
  cells: Record<string, string>;
};

/** What a handle pointed at when it was handed out; compared on the next act. */
export type HandleIdentity = {
  kind: "field" | "action" | "row";
  label: string;
  name: string;
  role: string;
};

// The last snapshot per page: the model's handle is a promise that "this is the
// field labelled Last Name", and an action checks that promise before touching
// the DOM. A re-rendered page fails the check instead of typing into the wrong
// box.
const lastByPage = new WeakMap<Page, Map<string, HandleIdentity>>();

export function lastHandles(page: Page): Map<string, HandleIdentity> {
  return lastByPage.get(page) ?? new Map();
}

export type Screen = {
  route: string;
  kind: ScreenKind;
  columns: string[];
  rows: ScreenRow[];
  /** The list's own total ("18"), not the number of rows that fit on screen. */
  total: number | null;
  fields: ScreenField[];
  actions: ScreenAction[];
  /** The CRM's own validation errors, in words. */
  messages: string[];
  /**
   * The page's own words, for screens where structure says nothing: a dashboard,
   * a calendar, a stream. Absent when rows or fields already carry the content.
   */
  digest?: string[];
  /** Where `digest` came from, so the model knows it is the page's own content. */
  digestFrom?: string;
  search: boolean;
};

// A list loads eight rows, then "Show more" appends the rest; the snapshot can
// hold a full page of them, or the agent sees 8 of 27 and calls the rest lost.
// Enough of a list to answer from without a second read; "Show more" is still
// there for the rest. 60 rows of four cells is ~2-2.5k tokens, measured.
const MAX_ROWS = 60;
const MAX_CELLS = 4;

/**
 * A dialog's own vocabulary: Espo marks the two answers with `data-name`, and
 * the label alone cannot say which is which — it is written in the app's
 * language, not the visitor's. "Yes" used to arrive as role "other", so the
 * model had no way to tell a confirmation from a button it did not know.
 */
export function dialogRole(dataName: string): "confirm" | "cancel" | "" {
  if (dataName === "confirm") return "confirm";
  if (dataName === "cancel") return "cancel";
  return "";
}


export async function readScreen(page: Page): Promise<Screen> {
  const screen = (await page.evaluate(
    ({ maxRows, maxCells }) => {
      const text = (element: Element | null | undefined) => (element?.textContent ?? "").replace(/\s+/g, " ").trim();
      const route = location.hash || "#";
      // This closure is serialized into the page, so it cannot call anything
      // from this module — a call to the exported `dialogRole` threw
      // "dialogRole is not defined" here and made every read of a page with a
      // dialog fail. The rule is three lines; tests/dialog.test.ts holds the
      // exported copy to the same truth.
      const answerRole = (element: Element) => {
        const name = element.getAttribute("data-name") ?? "";
        return name === "confirm" ? "confirm" : name === "cancel" ? "cancel" : "";
      };

      // A handle belongs to one snapshot. Clearing first matters on a screen the
      // CRM reuses: the record's read-only Status cell kept its old marker when
      // Edit turned it into a select, so one id pointed at two elements and
      // every action refused as stale.
      for (const element of document.querySelectorAll(
        "[data-agent-handle], [data-agent-picker], [data-agent-id], [data-agent-clear]",
      )) {
        element.removeAttribute("data-agent-handle");
        element.removeAttribute("data-agent-picker");
        element.removeAttribute("data-agent-id");
        element.removeAttribute("data-agent-clear");
      }

      const record = document.querySelector(".record");
      const list = document.querySelector(".list");
      // A dialog can be a form of its own (the report setup, a quick create):
      // it has inputs but no `.record` cell. Only a dialog with controls is a
      // form; a plain question ("discard changes?") stays a dialog.
      const dialog = [...document.querySelectorAll(".modal")].find((modal) => (modal as HTMLElement).offsetWidth > 0) ?? null;
      const dialogForm = dialog?.querySelector("input:not([type=hidden]), textarea, select") ? dialog : null;
      const scope = record ?? dialogForm;

      const columns = [...document.querySelectorAll(".list th")]
        .map(text)
        .filter((column) => column && !/^select all/i.test(column));

      // Same precedence as before: a record outranks a route that also looks
      // like the dashboard, and the dashboard outranks column headers.
      const layoutKind = record
        ? route.includes("/view/")
          ? "record"
          : "form"
        : dialogForm
          ? "form"
          : route === "#"
            ? "dashboard"
            : columns.length
              ? "list"
              : document.querySelector(".dashboard")
                ? "dashboard"
                : "other";

      const rows: { id: string; key: string; label: string; cells: Record<string, string> }[] = [];
      if (list) {
        for (const row of [...document.querySelectorAll(".list-row")].slice(0, maxRows)) {
          const cells: Record<string, string> = {};
          for (const cell of row.querySelectorAll("td.cell[data-name]")) {
            const name = cell.getAttribute("data-name") ?? "";
            const value = text(cell);
            if (!name || name === "r-checkbox" || !value) continue;
            if (Object.keys(cells).length >= maxCells) break;
            cells[name] = value.slice(0, 60);
          }
          if (!Object.keys(cells).length) continue;

          // Only a row that opens a record is a row. Admin lists (extensions,
          // settings tables, the job queue) have rows with no link of their own:
          // their only `/view/` anchor is the hidden "View" entry in the row's
          // dropdown, which is a 0×0 element whose click never lands.
          const nameCell = row.querySelector('td.cell[data-name="name"]');
          const link = ((nameCell ?? row).querySelector('a[href*="/view/"]') ??
            [...row.querySelectorAll('a[href*="/view/"]')].find(
              (anchor) => !anchor.closest(".list-row-dropdown-menu"),
            ) ??
            null) as HTMLAnchorElement | null;
          const label = text(link).slice(0, 80);
          const seen = link?.getBoundingClientRect();
          if (!link || !label || !seen || seen.width === 0 || seen.height === 0) continue;

          const id = `r${rows.length + 1}`;
          link.setAttribute("data-agent-handle", id);
          rows.push({
            id,
            key: row.getAttribute("data-id") || link.getAttribute("href")?.split("/view/")[1] || "",
            label,
            cells,
          });
        }
      }

      // A board (Opportunities, Cases in kanban) has cards, not rows, but the
      // name link on a card is exactly what a person clicks: same handles, same
      // label. Without this the reader called a 42-card board "other" with no
      // row at all, and the agent told the visitor there was nothing to click.
      if (!rows.length) {
        for (const card of [...document.querySelectorAll(".list-container .item[data-id]")].slice(0, maxRows)) {
          // The card's own "View" menu entry is a /view/ link too, and it comes
          // first in the DOM: the name field is the one a person clicks.
          const link = (card.querySelector('div.field[data-name="name"] a[href*="/view/"]') ??
            [...card.querySelectorAll('a[href*="/view/"]')].find(
              (anchor) => !anchor.closest(".list-row-dropdown-menu"),
            ) ??
            null) as HTMLAnchorElement | null;
          const label = text(link).slice(0, 80);
          const seen = link?.getBoundingClientRect();
          if (!link || !label || !seen || seen.width === 0 || seen.height === 0) continue;
          const cells: Record<string, string> = {};
          for (const field of card.querySelectorAll("div.field[data-name]")) {
            const name = field.getAttribute("data-name") ?? "";
            const value = text(field);
            if (!name || !value) continue;
            if (Object.keys(cells).length >= maxCells) break;
            cells[name] = value.slice(0, 60);
          }
          const id = `r${rows.length + 1}`;
          link.setAttribute("data-agent-handle", id);
          rows.push({
            id,
            key: card.getAttribute("data-id") || link.getAttribute("href")?.split("/view/")[1] || "",
            label,
            cells,
          });
        }
      }

      // "1–8 / 12" holds the real total; an empty result has no pagination and
      // says "No Data", which is a total of zero, not an unknown.
      const pagination = text(document.querySelector(".pagination"));
      const shown = Number(pagination.match(/\/\s*(\d+)/)?.[1] ?? NaN);
      const empty = Boolean(document.querySelector(".no-data"));
      // A board (Opportunities) has no pagination, only its own count. Without
      // it the model answered "eight" — the rows it could see — for forty-two.
      const board = Number(text(document.querySelector(".total-count")));
      const total = Number.isFinite(shown) ? shown : Number.isFinite(board) && board > 0 ? board : empty ? 0 : NaN;

      // A read-only cell's text without its buttons: an email's "To" carried
      // "Create ContactCreate LeadAdd to Contact…" glued in front of the address.
      const valueOf = (root: Element | null): string => {
        if (!root) return "";
        const walk = (node: Node): string => {
          if (node.nodeType === 3) return node.textContent ?? "";
          if (node.nodeType !== 1) return "";
          const element = node as Element;
          if (element.matches("button, .btn")) return "";
          // A closed dropdown of quick actions ("Create Contact", "Add to Lead")
          // is not part of the value; only what the page renders is.
          if (element !== root && element.getClientRects().length === 0) return "";
          return [...element.childNodes].map(walk).join(" ");
        };
        return walk(root).replace(/\s+/g, " ").trim();
      };

      const labelOf = (cell: Element, fallback: string): string => {
        const named = cell.querySelector("label");
        const label = (named ? text(named) : fallback).replace(/\s*\*$/, "");
        return label || fallback;
      };

      // A control counts when a person could see and touch it: Espo mirrors
      // selectize and picker inputs as hidden or off-screen duplicates.
      const isControl = (element: Element): boolean => {
        const input = element as HTMLInputElement;
        const autocomplete = input.getAttribute("autocomplete") ?? "";
        if (autocomplete === "new-password" || autocomplete === "espo-dummy") return false;
        if (input.type === "hidden" || input.closest(".selectize-input")) return false;
        const rect = input.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      // An Espo enum's real choices live in the Selectize widget, not in the
      // hidden <select> it mirrors (which holds only the chosen one).
      const optionsOf = (select: HTMLSelectElement): string[] => {
        const widget = (select as unknown as { selectize?: { options?: Record<string, { text?: string }> } }).selectize;
        const fromWidget = widget?.options
          ? Object.values(widget.options)
              .map((option) => (option.text ?? "").trim())
              .filter(Boolean)
          : [];
        const texts = fromWidget.length ? fromWidget : [...select.options].map((option) => option.text.trim()).filter(Boolean);
        return [...new Set(texts)].slice(0, 40);
      };

      const typeOf = (element: Element): "text" | "email" | "tel" | "number" | "date" | "checkbox" | "select" | "textarea" => {
        if (element.tagName === "SELECT") return "select";
        if (element.tagName === "TEXTAREA") return "textarea";
        const type = (element as HTMLInputElement).type;
        return type === "email" || type === "tel" || type === "number" || type === "date" || type === "checkbox" ? type : "text";
      };

      // A detail view has no inputs: the value sits in `.field`. An edit form has
      // the input inside the same `.field`, so one pass covers both; every
      // control becomes its own field so first and last name can be typed apart.
      const fields: {
        id: string;
        name: string;
        cell: string;
        label: string;
        type: string;
        value: string;
        options?: string[];
        required: boolean;
        editable: boolean;
      }[] = [];
      for (const cell of scope ? [...scope.querySelectorAll(".cell[data-name]")] : []) {
        const cellName = cell.getAttribute("data-name") ?? "";
        const box = cell.querySelector(".field");
        if (!cellName || !box) continue;
        // A cell on a tab that is not open is not on the screen: reporting it
        // as a read-only field is how "Theme is read-only" was invented.
        const cellRect = cell.getBoundingClientRect();
        if (cellRect.width === 0 && cellRect.height === 0) continue;
        const label = labelOf(cell, cellName);
        const required = Boolean(cell.querySelector(".required-sign"));

        // A link field is a text input plus a "Select" button that opens a
        // record picker; the chosen record's id goes into a hidden input beside
        // it. Both get marked so the picker flow needs no selectors.
        const nameInput = cell.querySelector('input[data-name$="Name"]') as HTMLInputElement | null;
        const picker = cell.querySelector('[data-action="selectLink"]') as HTMLElement | null;
        const pickerVisible = picker ? picker.getBoundingClientRect().width > 0 : false;
        if (nameInput && picker && pickerVisible) {
          const id = `f${fields.length + 1}`;
          nameInput.setAttribute("data-agent-handle", id);
          picker.setAttribute("data-agent-picker", id);
          const idInput = cell.querySelector('input[type="hidden"][data-name$="Id"]');
          if (idInput) idInput.setAttribute("data-agent-id", id);
          const clear = cell.querySelector('[data-action="clearLink"]');
          if (clear) clear.setAttribute("data-agent-clear", id);
          fields.push({
            id,
            name: cellName,
            cell: cellName,
            label,
            type: "lookup",
            value: (nameInput.value ?? "").slice(0, 140),
            required,
            editable: !nameInput.disabled && !nameInput.readOnly,
          });
          continue;
        }

        // An EspoCRM enum is a hidden <select> plus a selectize widget. The
        // visible box is what a person clicks, so it carries the handle and the
        // chosen items are its value.
        const selectized = cell.querySelector("select.selectized") as HTMLSelectElement | null;
        const selectControl = cell.querySelector(".selectize-control");
        // A selectized select can be waiting on another field and rendered at
        // zero size; it is not a control a person can use yet, so it is not one.
        const selectVisible = selectControl
          ? (() => {
              const rect = selectControl.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            })()
          : false;
        if (selectized && selectControl && selectVisible) {
          const id = `f${fields.length + 1}`;
          // The control outlives its inner input: selectize rebuilds the box on
          // every choice, but the wrapper stays, so the handle stays valid.
          selectControl.setAttribute("data-agent-handle", id);
          fields.push({
            id,
            name: selectized.getAttribute("data-name") || cellName,
            cell: cellName,
            label,
            type: "select",
            value: [...cell.querySelectorAll(".selectize-input .item")]
              .map((item) => text(item))
              .filter(Boolean)
              .join(", ")
              .slice(0, 140),
            options: optionsOf(selectized),
            // A cell that also holds free text (salutation + first/last name)
            // is satisfied by that text: the requirement is on the cell, not on
            // the picker, and asking for a salutation would be inventing work.
            required: required && ![...box.querySelectorAll("input, textarea")].some(isControl),
            editable: !selectized.disabled,
          });
          // A cell can hold a picker and free text side by side (salutation +
          // first/last name), so the loop continues with the remaining controls.
        }

        const controls = [...box.querySelectorAll("input, textarea, select")].filter(isControl);
        if (!controls.length) {
          if (fields.some((field) => field.cell === cellName)) continue;
          const id = `f${fields.length + 1}`;
          // The marker is how an action finds the element again without any
          // selector: it is written here, on the element the handle names.
          box.setAttribute("data-agent-handle", id);
          fields.push({
            id,
            name: cellName,
            cell: cellName,
            label,
            type: "readonly",
            value: valueOf(box).slice(0, 140),
            required,
            editable: false,
          });
          continue;
        }
        for (const control of controls) {
          const input = control as HTMLInputElement;
          const id = `f${fields.length + 1}`;
          control.setAttribute("data-agent-handle", id);
          const type = typeOf(control);
          fields.push({
            id,
            name: input.getAttribute("data-name") || cellName,
            cell: cellName,
            label,
            type,
            value: (input.value ?? "").slice(0, 140),
            ...(type === "select" ? { options: optionsOf(control as HTMLSelectElement) } : {}),
            required,
            editable: !input.disabled && !input.readOnly,
          });
        }
        if (fields.length >= 40) break;
      }

      // Controls outside a `data-name` cell: a dialog's own form, a quick
      // create, a settings modal. Labels come from `label[for]`, a wrapping
      // label, aria-label or the placeholder, in that order.
      const labelFor = (input: HTMLInputElement): string => {
        const own = input.id ? document.querySelector(`label[for="${CSS.escape(input.id)}"]`) : null;
        return (
          text(own) ||
          text(input.closest("label")) ||
          input.getAttribute("aria-label") ||
          input.getAttribute("placeholder") ||
          ""
        ).replace(/\s*\*$/, "");
      };
      for (const control of scope ? [...scope.querySelectorAll("input, textarea, select")] : []) {
        if (!isControl(control) || control.closest(".cell[data-name]")) continue;
        const input = control as HTMLInputElement;
        const id = `f${fields.length + 1}`;
        control.setAttribute("data-agent-handle", id);
        fields.push({
          id,
          name: input.getAttribute("data-name") || input.name || input.id || "field",
          cell: "",
          label: labelFor(input) || input.name || input.id || "field",
          type: typeOf(control),
          value: (input.value ?? "").slice(0, 140),
          required: input.required || Boolean(control.closest(".required")),
          editable: !input.disabled && !input.readOnly,
        });
        if (fields.length >= 40) break;
      }

      // "header-buttons" is the page's own toolbar; a record's Save and Cancel
      // live inside the record. Both are actions, but only the page toolbar is
      // what `readPage` has always reported as the page's actions.
      const actions: { id: string; label: string; role: string; where: "page" | "record" | "list" | "dialog" }[] = [];
      const seenActions = new Set<string>();
      const addAction = (element: Element, where: "page" | "record" | "list" | "dialog", roleHint?: string) => {
        const label = text(element);
        if (!label || label.length > 40) return;
        // Detail views keep the edit-mode Save/Cancel in the DOM but hidden; a
        // handle the model cannot see must not exist.
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        const key = `${where}:${label}`;
        if (seenActions.has(key)) return;
        seenActions.add(key);
        const action = element.getAttribute("data-action") ?? "";
        const byAttribute =
          action === "save" || (element as HTMLButtonElement).type === "submit"
            ? "submit"
            : action === "cancel" || action === "create" || action === "edit"
              ? action
              : "other";
        // Dialog buttons carry no data-action; their label is the only signal,
        // and only "Create" and "Cancel" change what the agent may do. Espo's
        // own prompt marks its answers with data-name, which is language-free.
        const marked = where === "dialog" ? answerRole(element) : "";
        const role =
          marked ||
          (where === "dialog" && byAttribute === "other"
            ? /^create$/i.test(label)
              ? "create"
              : /^cancel$/i.test(label)
                ? "cancel"
                : "other"
            : action === "delete" || /^remove$|^delete$/i.test(label)
              ? "destructive"
              : byAttribute);
        const id = `a${actions.length + 1}`;
        element.setAttribute("data-agent-handle", id);
        actions.push({ id, label, role: roleHint ?? role, where });
      };
      // The whole header, not just its button row: a calendar's Today/Week/Month
      // switcher also lives here, and "change the calendar view" was impossible.
      for (const element of document.querySelectorAll(".page-header [data-action]")) addAction(element, "page");
      // A tab strip (Preferences' Locale/User Interface, a record's Stream) is
      // buttons with data-tab. Without it the fields on other tabs are not just
      // invisible, they are unreachable, and a settings page looks poorer.
      for (const element of document.querySelectorAll(".middle-tabs button[data-tab]")) addAction(element, "page", "tab");
      // Anything in the page body that goes to another route is a control a
      // person can press: a Knowledge Base category, a product category, a
      // report tab, a Quotes link inside Documents, an administration hub's
      // table of links. Without this the agent saw a screen with nothing on it
      // and the visitor was pressing things it had no handle for.
      const content = document.querySelector("#content") ?? document.querySelector(".content") ?? document.body;
      // A hub of two hundred scope links is not something to read; eighty is
      // already more than a visitor will press in one visit.
      // A dropdown says what it is by its current value: the calendar's
      // "Week" button opens Day/Week/Month. It is not a data-action, but it is
      // the only way to change the view, and the items appear after this click.
      for (const element of content.querySelectorAll("a[href^='#'], [data-action], button[data-toggle='dropdown']")) {
        if (actions.length >= 80) break;
        if (
          element.closest(
            ".record, .list-container, .page-header, .search-container, .middle-tabs, .modal, .folders-container, nav, footer, .nav-link",
          )
        ) {
          continue;
        }
        addAction(element, "page");
      }
      for (const element of document.querySelectorAll(".record .detail-button-container [data-action]")) addAction(element, "record");
      // A mailbox is a sidebar of folders, not a list. Without these the Emails
      // section read as an empty page with one Compose button, so "open the
      // drafts" was impossible even though the folder was one click away. The
      // count badges ("2") are links too, and they are not folders.
      for (const element of document.querySelectorAll('.folders-container a[data-action="selectFolder"]:not(.count)')) {
        addAction(element, "page", "folder");
      }
      // A long list shows one page and offers "Show more" at its foot. Without
      // this the model saw 8 of 27 rows and said the rest were not visible.
      for (const element of list ? [...list.querySelectorAll("[data-action]")] : []) {
        if (element.closest(".list-row")) continue;
        addAction(element, "list");
      }

      const messages = [...document.querySelectorAll(".record .cell.has-error")]
        .map((cell) => text(cell.querySelector(".field-error")) || `${cell.getAttribute("data-name") ?? "field"} is invalid`)
        .slice(0, 5);
      // An error page is the page's whole content: "403 — You don't have access
      // to this area". Without it the agent said nothing at all on a screen it
      // had no way to read.
      const errorHeading = document.querySelector("h1.text-5em");
      if (errorHeading) {
        const errorBody = text(errorHeading.closest(".panel-body") ?? errorHeading.parentElement);
        if (errorBody) messages.push(errorBody.slice(0, 240));
      }

      // An open dialog is part of the screen: its words and its buttons. Without
      // this the CRM's "discard changes?" or "similar contact exists" prompt is
      // invisible, and the next click hits a disabled page behind a curtain.
      for (const dialog of [...document.querySelectorAll(".modal")].filter((modal) => (modal as HTMLElement).offsetWidth > 0)) {
        const body = text(dialog.querySelector(".modal-body")) || text(dialog);
        if (body) messages.push(body.slice(0, 240));
        for (const button of dialog.querySelectorAll("[data-action], button, [role='button']")) addAction(button, "dialog");
      }

      // An edit form lives at the record's own `/view/` route, so the route
      // cannot tell it from a read-only view; editable fields can. Without this
      // the screen called itself a record, typing was not a draft, and a save
      // could never be confirmed.
      // Only the record's own cells count: a view still has the Stream comment
      // box (an editable textarea with no cell), and that is not a form.
      const kind: ScreenKind =
        layoutKind === "record" && fields.some((field) => field.editable && field.cell)
          ? "form"
          : layoutKind === "other" && rows.length
            ? "list"
            : layoutKind;

      // A dashboard or a calendar has no columns and no fields, so the text is
      // the page. Only there: a list or a form already reports its content as
      // data, and repeating it as prose is noise the model pays for twice.
      const digestText = (): string[] => {
        // A form or a record reports its content as fields; a dialog is read as
        // a dialog. Everywhere else the words may be the only content there is.
        if (!(kind === "dashboard" || kind === "other")) return [];
        // A page that is nothing but controls (the Administration hub has 69
        // links) already says what it holds; its text is those same words again.
        if (actions.length >= 20) return [];
        const root = document.querySelector("#content") ?? document.querySelector(".content");
        if (!root) return [];
        // Rows, fields and controls are read elsewhere. Controls matter most:
        // a toolbar's labels glued together ("Edit Dashboard Add Dashlet") is
        // what a naive read of the page produced, and it says nothing.
        const skip =
          ".record, .modal, .page-header, nav, footer, script, style, noscript, [hidden], [aria-hidden='true'], button, [data-action], select, textarea, input, .btn, .search-container, .filter-container, th";
        const blockish = new Map<Element, boolean>();
        const isBlock = (element: Element) => {
          const cached = blockish.get(element);
          if (cached !== undefined) return cached;
          const display = getComputedStyle(element).display;
          const answer =
            display === "block" ||
            display === "flex" ||
            display === "grid" ||
            display === "table" ||
            display === "table-row" ||
            display === "table-cell" ||
            display.startsWith("list-item");
          blockish.set(element, answer);
          return answer;
        };
        // Text is grouped by its nearest block, so one row of a stream stays one
        // line while two dashlets stay two.
        const blocks = new Map<Element, string[]>();
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const parent = node.parentElement;
          const words = (node.textContent ?? "").replace(/\s+/g, " ").trim();
          if (!parent || !words || parent.closest(skip)) continue;
          // A parsed list is read as rows; an unparsed one (a stream, a board)
          // is only text, so leaving it in the digest is the only way to see it.
          if (rows.length && parent.closest(".list")) continue;
          if (!parent.getClientRects().length) continue;
          let block: Element | null = parent;
          while (block && block !== root && !isBlock(block)) block = block.parentElement;
          const key = block ?? root;
          const lines = blocks.get(key) ?? [];
          lines.push(words);
          blocks.set(key, lines);
        }
        return [...blocks.values()].map((lines) => lines.join(" ").trim()).filter(Boolean);
      };
      const digest = digestText();

      return {
        route,
        kind,
        columns,
        rows,
        total: Number.isFinite(total) ? total : null,
        fields,
        actions,
        messages,
        ...(digest.length ? { digest } : {}),
        // Search must be the list's own filter: the navbar's global search is
        // always there and would silently search the whole app instead.
        search:
          (columns.length > 0 || rows.length > 0) &&
          Boolean(document.querySelector(".search-container input, .search-container [data-action='search']")),
      };
    },
    { maxRows: MAX_ROWS, maxCells: MAX_CELLS },
  )) as Screen;

  // The page hands over whole blocks; the cap and the noise rules are pure and
  // tested without a browser.
  if (screen.digest) {
    const digest = digestLines(screen.digest);
    if (digest.length) screen.digest = digest;
    else delete screen.digest;
  }
  if (screen.digest) {
    // What these lines are: without a label the model read its own page as
    // metadata and went off to search for what it already had.
    const where = screen.route === "#" ? "Home" : screen.route.replace(/^#/, "");
    screen.digestFrom = `the page's own words (${where})`;
  }

  const handles = new Map<string, HandleIdentity>();
  for (const field of screen.fields) {
    handles.set(field.id, { kind: "field", label: field.label, name: field.name, role: "" });
  }
  for (const action of screen.actions) {
    handles.set(action.id, { kind: "action", label: action.label, name: "", role: action.role });
  }
  for (const row of screen.rows) {
    handles.set(row.id, { kind: "row", label: row.label, name: row.key, role: "open" });
  }
  lastByPage.set(page, handles);

  return screen;
}

/**
 * The name a person would use for a record: its title, or the full name a
 * contact is usually called by. The chat says "saved Anna Weber", never an id.
 */
export function recordName(values: Record<string, string>): string {
  const text = (key: string) => (values[key] ?? "").trim();
  const full = [text("firstName"), text("lastName")].filter(Boolean).join(" ");
  return text("name") || full;
}
