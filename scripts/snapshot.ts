/**
 * Gate for the CRM adapter: opens the Contact create form and proves the
 * snapshot gives the flow what it needs. Usage: `bun run snapshot`.
 */
import { APP_URL, ensureLoggedIn, openSession } from "../src/web/crm/browser";
import { captureSnapshot } from "../src/web/crm/snapshot";
import { config } from "../src/web/config";

/** Fields the create-contact flow cannot work without. */
const NEEDED = ["firstName", "lastName", "emailAddress", "phoneNumber"];

const session = await openSession(config.crm.flowProfile);
const { page } = session;

let failed = false;
try {
  await ensureLoggedIn(page);
  await page.goto(`${APP_URL}#Contact/create`, { waitUntil: "domcontentloaded" });
  // The first and last name inputs share the `name` cell; that cell is the
  // route's signal that the form is on screen.
  await page.waitForSelector('.record .cell[data-name="name"] input[data-name="firstName"]', {
    state: "visible",
    timeout: 20_000,
  });

  const snapshot = await captureSnapshot(page);
  const byName = new Map(snapshot.fields.map((field) => [field.name, field]));

  console.log(`snapshot: ${snapshot.scope}/${snapshot.view} · ${snapshot.fields.length} fields · ${snapshot.buttons.length} buttons`);
  console.log("");
  for (const field of snapshot.fields) {
    const value = JSON.stringify(field.value.length > 24 ? `${field.value.slice(0, 24)}…` : field.value);
    const flags = [field.editable ? "editable" : "read-only", field.required ? "required" : ""].filter(Boolean).join(" ");
    console.log(`  ${field.name.padEnd(20)} ${value.padEnd(26)} ${flags}`);
  }
  console.log("");
  console.log(`required: ${snapshot.required.join(", ") || "none"}`);
  console.log(`buttons:  ${snapshot.buttons.join(", ")}`);

  const problems: string[] = [];
  if (snapshot.view !== "create") problems.push(`view is "${snapshot.view}", expected "create"`);

  for (const name of NEEDED) {
    const field = byName.get(name);
    if (!field) problems.push(`missing field ${name}`);
    else if (!field.editable) problems.push(`${name} is not editable`);
  }
  if (!snapshot.required.includes("lastName")) problems.push("the name cell does not report lastName as required");

  const duplicates = [...new Set(snapshot.fields.map((field) => field.name).filter((name, i, all) => all.indexOf(name) !== i))];
  if (duplicates.length) problems.push(`duplicate field names: ${duplicates.join(", ")}`);

  for (const action of ["save", "cancel"]) {
    if (!snapshot.buttons.includes(action)) problems.push(`missing button ${action}`);
  }

  if (problems.length) {
    failed = true;
    console.error("");
    for (const problem of problems) console.error(`FAIL: ${problem}`);
    console.error(`snapshot: FAIL (${problems.length} problems)`);
  } else {
    console.log("");
    console.log(`snapshot: PASS (${5 + NEEDED.length} checks)`);
  }
} finally {
  await session.close();
}

process.exit(failed ? 1 : 0);
