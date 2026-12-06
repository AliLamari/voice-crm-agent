import { readFileSync } from "node:fs";

/**
 * The site map the crawler writes (`bun run crawl`). It answers "which sections
 * exist and where", never "what is on screen now" — the live page does that
 * (PRODUCT.md §3.1).
 */

export type MapSection = { label: string; route: string; what?: string };
export type SiteMap = Record<string, MapSection>;

/**
 * A heading in the app's own menu (Activities, Sales & Purchases). It is not a
 * page and cannot be opened: it exists so "what is in Activities" is answered
 * from the map instead of guessed from the section names.
 */
export type MapGroup = { label: string; sections: string[]; parent?: string };
export type SiteGroups = Record<string, MapGroup>;
export type SiteFile = { sections: SiteMap; groups: SiteGroups };

/** Rejects a malformed file early instead of failing on the first turn. */
export function parseSiteMap(raw: unknown): SiteMap {
  const sections = (raw as { sections?: unknown } | null)?.sections;
  if (!sections || typeof sections !== "object") throw new Error("site map has no sections");
  const map: SiteMap = {};
  for (const [key, value] of Object.entries(sections as Record<string, unknown>)) {
    const section = value as Partial<MapSection>;
    if (typeof section?.route !== "string" || typeof section?.label !== "string") continue;
    map[key] = { label: section.label, route: section.route, what: section.what };
  }
  if (!Object.keys(map).length) throw new Error("site map is empty");
  return map;
}

/**
 * Menu headings from the same file. Unknown section keys are dropped: a group
 * that names a page the map does not have would answer with a section the demo
 * cannot open.
 */
export function parseSiteGroups(raw: unknown, sections: SiteMap): SiteGroups {
  const source = (raw as { groups?: unknown } | null)?.groups;
  if (!source || typeof source !== "object") return {};
  const groups: SiteGroups = {};
  for (const [label, value] of Object.entries(source as Record<string, unknown>)) {
    const entry = value as { sections?: unknown; parent?: unknown };
    const keys = Array.isArray(entry?.sections)
      ? entry.sections.filter((key): key is string => typeof key === "string" && key in sections)
      : [];
    if (!keys.length) continue;
    groups[label] = { label, sections: [...new Set(keys)] };
    if (typeof entry.parent === "string") groups[label]!.parent = entry.parent;
  }
  // A parent that is not itself a group is noise, not a hierarchy.
  for (const group of Object.values(groups)) {
    if (group.parent && !groups[group.parent]) delete group.parent;
  }
  return groups;
}

export function parseSiteFile(raw: unknown): SiteFile {
  const sections = parseSiteMap(raw);
  return { sections, groups: parseSiteGroups(raw, sections) };
}

export function loadSiteFile(path = "site/espocrm.json"): SiteFile | null {
  try {
    return parseSiteFile(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    console.log(`site map not loaded: ${error instanceof Error ? error.message : error}`);
    return null;
  }
}

/** Sections only: the crawler scripts need nothing else. */
export function loadSiteMap(path = "site/espocrm.json"): SiteMap | null {
  return loadSiteFile(path)?.sections ?? null;
}

const normalize = (value: string) =>
  value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** "contacts" → "contact", so a plural in speech still finds the section. */
const singular = (value: string) => (value.endsWith("s") ? value.slice(0, -1) : value);

/**
 * Speech rarely matches a label exactly: "go home", "the contacts page",
 * "deals". Matching is case-insensitive, ignores punctuation, and accepts a
 * plural or a key in place of a label. No fuzzy search: an unknown name is
 * reported with the known ones, which the model can then use.
 */
export function findSection(map: SiteMap, query: string): { key: string; section: MapSection } | null {
  const wanted = normalize(query);
  if (!wanted) return null;
  const entries = Object.entries(map);
  const exact = entries.find(([key, section]) => normalize(key) === wanted || normalize(section.label) === wanted);
  if (exact) return { key: exact[0], section: exact[1] };
  const plural = entries.find(
    ([key, section]) => singular(normalize(key)) === singular(wanted) || singular(normalize(section.label)) === singular(wanted),
  );
  if (plural) return { key: plural[0], section: plural[1] };
  return null;
}

const words = (value: string) =>
  normalize(value)
    .split(" ")
    .filter((word) => word.length > 2);

/**
 * Ranks sections by how many query words appear in the label or the description.
 * "deals" finds Opportunities through its description, which is exactly why the
 * descriptions are stored. No match is a valid answer: the caller says so.
 */
function rankSections(map: SiteMap, query: string): { key: string; section: MapSection; score: number }[] {
  const wanted = words(query);
  if (!wanted.length) return [];
  return Object.entries(map)
    .map(([key, section]) => {
      const named = `${normalize(section.label)} ${normalize(key)}`;
      const described = normalize(section.what ?? "");
      // A word in the name counts double: "contacts" names Contacts, while
      // "page" only happens to sit in a description.
      const score = wanted.reduce(
        (sum, word) => sum + (named.includes(word) ? 2 : 0) + (described.includes(word) ? 1 : 0),
        0,
      );
      return { key, section, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
}

export function searchSections(map: SiteMap, query: string, limit = 3): { key: string; section: MapSection }[] {
  return rankSections(map, query)
    .slice(0, limit)
    .map(({ key, section }) => ({ key, section }));
}

/**
 * The section the visitor meant. A label or key wins; otherwise the words of a
 * phrase are matched against labels and descriptions — "the contacts page" and
 * "deals" are how people speak, and refusing them while the map knows the answer
 * costs a turn. An ambiguous phrase is refused instead of guessed: two equally
 * close sections are a question, not an answer.
 */
export function resolveSection(map: SiteMap, query: string): { key: string; section: MapSection } | null {
  const exact = findSection(map, query);
  if (exact) return exact;
  const ranked = rankSections(map, query);
  if (!ranked.length) return null;
  const [best, next] = ranked;
  // One clear winner, or nothing: a tie is a question the map must not answer.
  return next && next.score === best!.score ? null : { key: best!.key, section: best!.section };
}

/**
 * The section a route belongs to: "#" is the Home dashboard, and a record view
 * ("#Case/view/x") belongs to its scope. Returns null when the map does not
 * know the route, which the caller must say instead of inventing a section.
 */
export function sectionForRoute(map: SiteMap, route: string): { key: string; section: MapSection } | null {
  const key = !route || route === "#" ? "Home" : route.replace(/^#/, "").split("/")[0]!;
  const section = map[key];
  return section ? { key, section } : null;
}

/** Names for a refusal message: enough to steer the model without a second call. */
export const sectionLabels = (map: SiteMap): string[] =>
  [...new Set(Object.values(map).map((section) => section.label))].sort();

/** A menu heading by name, the same way people say it ("activities"). */
export function findGroup(groups: SiteGroups, query: string): MapGroup | null {
  const wanted = normalize(query);
  if (!wanted) return null;
  const entries = Object.values(groups);
  const exact = entries.find((group) => normalize(group.label) === wanted);
  if (exact) return exact;
  return entries.find((group) => singular(normalize(group.label)) === singular(wanted)) ?? null;
}

export function sectionsInGroup(groups: SiteGroups, map: SiteMap, label: string): MapSection[] {
  const group = groups[label];
  if (!group) return [];
  return group.sections.map((key) => map[key]).filter((section): section is MapSection => Boolean(section));
}

/** The heading a section sits under, for an answer about the section itself. */
export function groupFor(groups: SiteGroups, key: string): string | null {
  return Object.values(groups).find((group) => group.sections.includes(key))?.label ?? null;
}

/**
 * What the visitor can reach from the menu. Administration pages are left out:
 * a refusal that lists fifty settings screens buries the four that matter.
 */
export const navLabels = (map: SiteMap, groups: SiteGroups): string[] =>
  [
    ...new Set([
      ...Object.values(map)
        .filter((section) => !section.route.startsWith("#Admin/"))
        .map((section) => section.label),
      ...Object.values(groups).map((group) => group.label),
    ]),
  ].sort();
