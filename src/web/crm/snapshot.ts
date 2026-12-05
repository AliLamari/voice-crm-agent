import type { Page } from "playwright";

/** One editable row of an EspoCRM form, named the way the CRM names it. */
export type SnapshotField = {
  name: string;
  /** The `.cell` this control belongs to; required is a property of the cell. */
  cell: string;
  value: string;
  editable: boolean;
  required: boolean;
};

/**
 * The page as the adapter sees it. Built from `data-name` / `data-action`
 * attributes, never from visible labels: the same instance serves several
 * languages (PRODUCT.md §7.2).
 */
export type PageSnapshot = {
  url: string;
  /** Entity from the route, e.g. "Contact". */
  scope: string;
  view: "create" | "detail" | "other";
  fields: SnapshotField[];
  required: string[];
  validationErrors: string[];
  buttons: string[];
};

/**
 * Reads the open record view in one pass. It navigates nothing and knows
 * nothing about the flow, so it stays usable from any caller.
 */
export async function captureSnapshot(page: Page): Promise<PageSnapshot> {
  const raw = await page.evaluate(() => {
    // Form fields live inside `.record`; the same `[data-name]` also appears in
    // the navbar search and in list rows, so the root is the scope.
    const root = document.querySelector(".record");
    const cells = root ? [...root.querySelectorAll(".cell[data-name]")] : [];

    const fields: { name: string; cell: string; value: string; editable: boolean; required: boolean }[] = [];
    const required: string[] = [];
    const validationErrors: string[] = [];

    for (const cell of cells) {
      const cellName = cell.getAttribute("data-name") ?? "";
      const isRequired = Boolean(cell.querySelector(".required-sign"));
      if (cell.classList.contains("has-error")) validationErrors.push(cellName);

      for (const control of cell.querySelectorAll("input, textarea, select")) {
        const el = control as HTMLInputElement;
        const autocomplete = el.getAttribute("autocomplete") ?? "";
        // Selectize keeps a mirrored text input for its widget, and Espo puts
        // `espo-dummy` on inputs that stand in for a picker; neither accepts a
        // typed value, so neither is a field.
        if (autocomplete === "new-password" || autocomplete === "espo-dummy") continue;
        if (el.type === "hidden" || el.closest(".selectize-input")) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;

        // `emailAddress` and `phoneNumber` controls carry no `data-name`; the
        // cell above them does.
        const name = el.getAttribute("data-name") ?? cellName;
        fields.push({
          name,
          cell: cellName,
          value: el.value ?? "",
          editable: !el.disabled && !el.readOnly,
          required: isRequired,
        });
        if (isRequired) required.push(name);
      }
    }

    return {
      url: location.href,
      hash: location.hash,
      fields,
      required: [...new Set(required)],
      validationErrors,
      buttons: [...document.querySelectorAll(".detail-button-container [data-action]")].map(
        (button) => button.getAttribute("data-action") ?? "",
      ),
    };
  });

  const [scope = ""] = raw.hash.replace(/^#/, "").split("/");
  const view = raw.hash.includes("/create")
    ? "create"
    : raw.hash.includes("/view/")
      ? "detail"
      : "other";

  return {
    url: raw.url,
    scope,
    view,
    fields: raw.fields,
    required: raw.required,
    validationErrors: raw.validationErrors,
    buttons: raw.buttons,
  };
}
