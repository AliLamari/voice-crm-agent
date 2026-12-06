import { readFile, writeFile } from "node:fs/promises";

import { ensureLoggedIn, openSession } from "../src/web/crm/browser";
import { readNavigation } from "./nav";

/**
 * Reads only the app's menu and merges its headings into the existing map.
 * No page is opened and no model is called, so this is the cheap way to keep
 * `groups` current without a six-minute crawl.
 */

const OUT = process.env.CRAWL_OUT ?? "site/espocrm.json";
const PROFILE = process.env.CRAWL_PROFILE ?? ".browser-profile-crawl";

const file = await Bun.file(OUT).json().catch(() => null);
if (!file?.sections) {
  console.error(`nav: ${OUT} has no sections — run \`bun run crawl\` first`);
  process.exit(1);
}
const known = new Set<string>(Object.keys(file.sections));

const navigation = await (async () => {
  const session = await openSession(PROFILE);
  try {
    await ensureLoggedIn(session.page);
    return await readNavigation(session.page);
  } finally {
    await session.close();
  }
})();

const missing = navigation.sections
  .map((section) => (section.route === "#" ? "Home" : section.route.slice(1)))
  .filter((key) => !known.has(key));
if (missing.length) console.log(`nav: ${missing.length} menu items are not sections in the map: ${missing.join(", ")}`);

const groups: Record<string, { sections: string[]; parent?: string }> = {};
for (const [label, group] of Object.entries(navigation.groups)) {
  const sections = group.sections.filter((key) => known.has(key));
  if (!sections.length) continue;
  groups[label] = { sections, ...(group.parent && navigation.groups[group.parent] ? { parent: group.parent } : {}) };
}

const text = await readFile(OUT, "utf8");
await writeFile(OUT, `${JSON.stringify({ ...JSON.parse(text), groups }, null, 2)}\n`);

for (const [label, group] of Object.entries(groups)) {
  console.log(`nav: ${label}${group.parent ? ` (under ${group.parent})` : ""} — ${group.sections.length}`);
}
console.log(`nav: ${Object.keys(groups).length} headings → ${OUT}`);
