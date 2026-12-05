/**
 * End-to-end drill for the generic engine: create a contact by pressing its
 * Create button and typing into handles, correct one field, save, reopen the
 * record and check it shows the values; then prove a save without a name is
 * refused and a cancelled form leaves nothing behind.
 * Usage: `bun run flow`. Exits non-zero at the first failed step.
 */
import type { Page } from "playwright";

import { clickAction, removeRecord, submitAction, typeInto } from "../src/web/act";
import { ensureLoggedIn, openSession } from "../src/web/crm/browser";
import { openSection } from "../src/web/crm/navigate";
import { searchList } from "../src/web/crm/search";
import { readScreen, type Screen } from "../src/web/screen";
import { verifySaved } from "../src/web/verify";
import { config } from "../src/web/config";

class StepFailed extends Error {}

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new StepFailed(what);
  return value;
}

/** Contacts → its own Create button → the form as the engine sees it. */
async function openCreate(page: Page): Promise<Screen> {
  const opened = await openSection(page, "#Contact");
  if (!opened.ok) throw new StepFailed(`open Contacts: ${opened.message}`);
  await page.waitForTimeout(600);

  const list = await readScreen(page);
  const create = must(
    list.actions.find((action) => action.role === "create"),
    "no Create button on the Contacts list",
  );
  const clicked = await clickAction(page, create.id);
  if (!clicked.ok) throw new StepFailed(`press Create: ${clicked.message}`);
  await page.waitForTimeout(900);
  return readScreen(page);
}

/** Types one value by the field's own name, as the adapter used to. */
async function fill(page: Page, screen: Screen, name: string, value: string): Promise<void> {
  const field = must(
    screen.fields.find((candidate) => candidate.name === name),
    `the form has no "${name}" field`,
  );
  const typed = await typeInto(page, field.id, value);
  if (!typed.ok) throw new StepFailed(`type ${name}: ${typed.message}`);
}

/** Waits for the screen to look the way the step expects. */
async function until(page: Page, done: (screen: Screen) => boolean, what: string): Promise<Screen> {
  const started = Date.now();
  let screen = await readScreen(page);
  while (!done(screen) && Date.now() - started < 10_000) {
    await page.waitForTimeout(300);
    screen = await readScreen(page);
  }
  if (!done(screen)) throw new StepFailed(`${what} (still ${screen.kind} at ${screen.route})`);
  return screen;
}

const stamp = Date.now();
const draft: Record<string, string> = {
  firstName: "Voice Test",
  lastName: `Draft ${stamp}`,
  emailAddress: `voice-${stamp}@example.com`,
};
const corrected = { ...draft, lastName: `Müller ${stamp}` };

const session = await openSession(config.crm.flowProfile);
const { page } = session;
let failed = false;

try {
  await ensureLoggedIn(page);

  let form = await openCreate(page);
  console.log(`create form: ${form.fields.length} fields · ${form.actions.map((action) => action.label).join(", ")}`);
  for (const [name, value] of Object.entries(draft)) await fill(page, form, name, value);

  form = await readScreen(page);
  for (const name of Object.keys(draft)) {
    console.log(`  ${name.padEnd(13)} = ${JSON.stringify(form.fields.find((field) => field.name === name)?.value ?? "")}`);
  }

  // One field changes after the first read, the way a spoken correction will.
  await fill(page, form, "lastName", corrected.lastName);
  console.log(`correction: lastName ${JSON.stringify(draft.lastName)} → ${JSON.stringify(corrected.lastName)}`);

  form = await readScreen(page);
  const save = must(
    form.actions.find((action) => action.role === "submit"),
    "the form has no Save button",
  );
  const saved = await submitAction(page, save.id, { confirmed: true });
  if (!saved.ok) throw new StepFailed(`save: ${saved.message}`);
  if (saved.value.outcome !== "saved") throw new StepFailed(`save answered ${saved.value.outcome}, expected saved`);

  const id = /\/view\/([A-Za-z0-9]+)/.exec(saved.value.url)?.[1];
  if (!id) throw new StepFailed(`save did not open a record (still at ${saved.value.url})`);
  console.log(`saved → #Contact/view/${id}`);

  const reopenedAt = Date.now();
  const report = await verifySaved(page, saved.value.url, id, corrected);
  console.log(`reopened in ${Date.now() - reopenedAt}ms`);
  for (const check of report.checks) {
    console.log(`  ${check.field.padEnd(13)} ${check.shown ? "ok " : "MISSING"} expected ${JSON.stringify(check.expected)}`);
  }
  console.log(`verify: ${report.checks.filter((check) => check.shown).length}/${report.checks.length} values shown`);
  if (!report.ok) throw new StepFailed("the saved record does not show the draft");

  // A save the CRM rejects must come back as validation, not as success.
  form = await openCreate(page);
  await fill(page, form, "emailAddress", draft.emailAddress ?? "");
  form = await readScreen(page);
  const refused = await submitAction(
    page,
    must(form.actions.find((action) => action.role === "submit"), "the form has no Save button").id,
    { confirmed: true },
  );
  if (!refused.ok) throw new StepFailed(`save: ${refused.message}`);
  if (refused.value.outcome !== "validation") {
    throw new StepFailed(`expected a validation failure, got ${refused.value.outcome}`);
  }
  const rejected = await readScreen(page);
  console.log(`validation: refused without a name; messages ${rejected.messages.join(" | ") || "none"}`);
  if (!rejected.messages.some((message) => /name/i.test(message))) {
    throw new StepFailed("the form does not show which field is wrong");
  }
  const leave = must(
    rejected.actions.find((action) => action.role === "cancel"),
    "the form has no Cancel button",
  );
  if (!(await clickAction(page, leave.id)).ok) throw new StepFailed("could not leave the rejected form");

  // Cancelling a filled form must leave no record. The search first proves it
  // sees the record saved above, then proves the cancelled name is absent.
  form = await openCreate(page);
  await fill(page, form, "firstName", "Cancel Probe");
  await fill(page, form, "lastName", String(stamp));
  form = await readScreen(page);
  const cancel = must(
    form.actions.find((action) => action.role === "cancel"),
    "the form has no Cancel button",
  );
  if (!(await clickAction(page, cancel.id)).ok) throw new StepFailed("cancel failed");
  await page.waitForTimeout(800);
  if (page.url().includes("/create")) throw new StepFailed(`cancel stayed on the form (${page.url()})`);

  const control = await searchList(page, "Voice Test");
  if (!control.ok) throw new StepFailed(`search for "Voice Test": ${control.message}`);
  const sees = control.value.rows.some((row) => Object.values(row.cells).some((cell) => cell.includes(corrected.lastName)));
  if (!sees) throw new StepFailed(`search does not see the saved record (${control.value.rows.length} rows)`);

  const absent = await searchList(page, "Cancel Probe");
  if (!absent.ok) throw new StepFailed(`search for "Cancel Probe": ${absent.message}`);
  if (absent.value.rows.length) throw new StepFailed(`cancel left a record: ${JSON.stringify(absent.value.rows[0]?.cells)}`);
  console.log(`cancel: no record; search sees the saved one and 0 rows for "Cancel Probe"`);

  // Another entity through the same handles: a Case whose Account is picked
  // inside the picker, saved and reopened. Proves lookups, not just typing.
  const cases = await openSection(page, "#Case");
  if (!cases.ok) throw new StepFailed(`open Cases: ${cases.message}`);
  await page.waitForTimeout(700);

  const list = await readScreen(page);
  const createCase = must(list.actions.find((action) => action.role === "create"), "no Create button on Cases");
  if (!(await clickAction(page, createCase.id)).ok) throw new StepFailed("press Create on Cases");
  const caseForm = await until(page, (screen) => screen.kind === "form", "Create did not open a Case form");

  const caseName = `Voice Case ${stamp}`;
  await fill(page, caseForm, "name", caseName);

  const account = must(
    caseForm.fields.find((field) => field.name === "account" && field.type === "lookup"),
    "the Case form has no Account lookup",
  );
  const picked = await typeInto(page, account.id, "Irving's Sport Goods");
  if (!picked.ok) throw new StepFailed(`pick Account: ${picked.message}`);
  console.log(`lookup: Account → ${JSON.stringify(picked.value.value)}`);

  const ready = await readScreen(page);
  const saveCase = must(ready.actions.find((action) => action.role === "submit"), "the Case form has no Save button");
  const savedCase = await submitAction(page, saveCase.id, { confirmed: true });
  if (!savedCase.ok) throw new StepFailed(`save Case: ${savedCase.message}`);
  if (savedCase.value.outcome !== "saved") throw new StepFailed(`Case save answered ${savedCase.value.outcome}`);

  const caseId = /\/view\/([A-Za-z0-9]+)/.exec(savedCase.value.url)?.[1];
  if (!caseId) throw new StepFailed(`Case save opened no record (${savedCase.value.url})`);

  const caseReport = await verifySaved(page, savedCase.value.url, caseId, {
    name: caseName,
    account: picked.value.value,
  });
  for (const check of caseReport.checks) {
    console.log(`  case ${check.field.padEnd(9)} ${check.shown ? "ok " : "MISSING"} ${JSON.stringify(check.expected)}`);
  }
  if (!caseReport.ok) throw new StepFailed("the saved case does not show what was entered");
  console.log(`case: saved ${caseId}, name and account shown`);

  // Remove what this run created, and prove it is gone — both the case (a
  // visible Remove in its menu) and the contact (behind the same menu).
  const removedCase = await removeRecord(page, caseId, savedCase.value.url);
  if (!removedCase.ok) throw new StepFailed(`remove case: ${removedCase.message}`);
  console.log(`removed case ${caseId}; gone from the list`);

  const removedContact = await removeRecord(page, id, saved.value.url);
  if (!removedContact.ok) throw new StepFailed(`remove contact: ${removedContact.message}`);
  console.log(`removed contact ${id}; gone from the list`);

  console.log("flow: PASS");
} catch (error) {
  failed = true;
  console.error(`flow: FAIL — ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await session.close();
}

process.exit(failed ? 1 : 0);
