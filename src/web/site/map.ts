import { readFileSync } from "node:fs";

/**
 * The site map the crawler writes (`bun run crawl`). It answers "which sections
 * exist and where", never "what is on screen now" — the live page does that
 * (PRODUCT.md §3.1).
 */

export type MapSection = { label: string; route: string; what?: string };
export type SiteMap = Record<string, MapSection>;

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

export function loadSiteMap(path = "site/espocrm.json"): SiteMap | null {
  try {
    return parseSiteMap(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    console.log(`site map not loaded: ${error instanceof Error ? error.message : error}`);
    return null;
  }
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
