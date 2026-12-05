/**
 * Which option a typed word means. Exact match wins; otherwise the first option
 * that contains it. Ambiguity is resolved by taking the first and reporting what
 * was taken, so the caller can correct it — never by silently picking a fuzzy
 * best guess.
 */

/** Lowercase, no diacritics, single spaces: "Müller" and "muller" are equal. */
export const normalizeOption = (value: string): string =>
  value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Index of the option to take, or -1 when nothing matches. */
export function matchOption(options: string[], wanted: string): number {
  const target = normalizeOption(wanted);
  if (!target) return options.length ? 0 : -1;

  const exact = options.findIndex((option) => normalizeOption(option) === target);
  if (exact >= 0) return exact;

  return options.findIndex((option) => normalizeOption(option).includes(target));
}
