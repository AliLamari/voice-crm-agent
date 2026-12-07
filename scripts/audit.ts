/**
 * The whole-site audit: every section in the site map, opened with the agent's
 * own browser, and a report of what the agent actually got there.
 *
 * No model, so it is cheap and repeatable. The question it answers is the one a
 * visitor should never have to answer for us: on which pages does the agent have
 * nothing to act on, and on which pages can a person press something the agent
 * cannot see? `bun run audit [--limit n] [--section name] [--verbose]`.
 */
import { mkdir } from "node:fs/promises";

import { ensureLoggedIn, openSession } from "../src/web/crm/browser";
import { openSection } from "../src/web/crm/navigate";
import { readScreen } from "../src/web/screen";

type Section = { label: string; route: string; what?: string };
type Map = { sections: Record<string, Section> };

type Finding = {
  key: string;
  label: string;
  route: string;
  kind: string;
  actions: number;
  rows: number;
  fields: number;
  digestChars: number;
  navigated: boolean;
  /** A clickable thing the visitor sees but the agent has no handle for. */
  hidden: string[];
  /** Nothing at all: no actions, no rows, no fields, no words. */
  blind: boolean;
};

const arg = (name: string): string => {
  const at = process.argv.indexOf(name);
  return at > -1 ? (process.argv[at + 1] ?? "") : "";
};
const limit = Number(arg("--limit") || 0);
const only = arg("--section").toLowerCase();
const verbose = process.argv.includes("--verbose");

const map = (await Bun.file("site/espocrm.json").json()) as Map;
let entries = Object.entries(map.sections).map(([key, section]) => ({ key, ...section }));
if (only) entries = entries.filter(({ key, label }) => key.toLowerCase() === only || label.toLowerCase() === only);
if (limit > 0) entries = entries.slice(0, limit);

const session = await openSession(".browser-profile-audit");
const { page } = session;
const findings: Finding[] = [];

try {
  await ensureLoggedIn(page);
  for (const entry of entries) {
    const navigated = (await openSection(page, entry.route)).ok;
    await page.waitForTimeout(800);
    const screen = await readScreen(page).catch(() => null);
    if (!screen) {
      findings.push({
        key: entry.key,
        label: entry.label,
        route: entry.route,
        kind: "unreadable",
        actions: 0,
        rows: 0,
        fields: 0,
        digestChars: 0,
        navigated,
        hidden: [],
        blind: true,
      });
      continue;
    }

    // What a person can press here. Navigation is excluded on purpose: those
    // links are `navigate`, and counting them would drown the real gaps.
    const clickable = await page.evaluate(() => {
      const skip = "#navbar, .navbar, footer, .page-header, .record, .list-container, .search-container, .middle-tabs, .modal";
      const label = (element: Element) => (element.textContent ?? "").replace(/\s+/g, " ").trim();
      return [...document.querySelectorAll("a[href^='#'], button, [data-action]")]
        .filter((element) => !element.closest(skip))
        .filter((element) => (element as HTMLElement).getClientRects().length > 0)
        .map(label)
        .filter((text) => text.length > 0 && text.length <= 40);
    });
    const known = new Set([
      ...screen.actions.map((action) => action.label.toLowerCase()),
      ...screen.rows.map((row) => row.label.toLowerCase()),
    ]);
    const hidden = [...new Set(clickable)].filter((text) => !known.has(text.toLowerCase()));

    findings.push({
      key: entry.key,
      label: entry.label,
      route: entry.route,
      kind: screen.kind,
      actions: screen.actions.length,
      rows: screen.rows.length,
      fields: screen.fields.length,
      digestChars: (screen.digest ?? []).join(" ").length,
      navigated,
      hidden,
      blind:
        screen.actions.length + screen.rows.length + screen.fields.length === 0 && (screen.digest ?? []).length === 0,
    });
  }
} finally {
  await session.close();
}

const blind = findings.filter((finding) => finding.blind);
const half = findings.filter((finding) => !finding.blind && finding.hidden.length > 0);

for (const finding of findings) {
  if (!verbose && !finding.blind && finding.hidden.length === 0) continue;
  console.log(
    `${finding.blind ? "BLIND" : finding.hidden.length ? "HIDDEN" : "ok    "} ${finding.label.padEnd(28)} ${finding.route.padEnd(34)} ${finding.kind.padEnd(9)} a=${finding.actions} r=${finding.rows} f=${finding.fields} text=${finding.digestChars}${finding.navigated ? "" : " NAV-FAILED"}`,
  );
  if (finding.hidden.length) console.log(`       unseen: ${finding.hidden.slice(0, 8).join(" · ")}`);
}

const percent = (part: number) => `${Math.round((part / Math.max(1, findings.length)) * 100)}%`;
console.log(
  `\naudit: ${findings.length} sections — ${blind.length} blind (${percent(blind.length)}), ${half.length} with unseen controls (${percent(half.length)})`,
);
await mkdir(".data", { recursive: true });
await Bun.write(".data/audit.json", `${JSON.stringify(findings, null, 2)}\n`);
process.exit(blind.length ? 1 : 0);
