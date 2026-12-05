import type { Page } from "playwright";

import { readScreen } from "./screen";

export type VerifyCheck = { field: string; expected: string; shown: boolean };
export type VerifyReport = { id: string; url: string; checks: VerifyCheck[]; ok: boolean };

const normal = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Reopens the record the CRM saved and checks it shows the values that were
 * typed — from the CRM, not from what is still in memory. Comparison is by
 * value, not by field name: a detail view may put two fields in one cell (a
 * first and last name), so a name is "shown" when it appears in any cell.
 */
export async function verifySaved(
  page: Page,
  url: string,
  id: string,
  expected: Record<string, string>,
): Promise<VerifyReport> {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  // A hash route the browser is already on could be answered from memory; a
  // reload makes the values come from the CRM, which is what is being checked.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".record", { state: "attached", timeout: 20_000 });
  await page.waitForTimeout(500);

  const screen = await readScreen(page);
  const shown = screen.fields.flatMap((field) => [field.value, field.name]);
  const opened = screen.route.includes(`/view/${id}`);

  const checks = Object.entries(expected)
    .filter(([, value]) => value.trim())
    .map(([field, value]) => ({
      field,
      expected: value,
      shown: shown.some((cell) => normal(cell).includes(normal(value))),
    }));

  return { id, url: page.url(), checks, ok: opened && checks.every((check) => check.shown) };
}
