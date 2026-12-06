/**
 * Decisions the supervisor makes that are worth testing without spawning a
 * browser: whether another demo fits, and how the shared daily wallet is split
 * so no single visitor can spend the whole day.
 */

/** Another demo fits only under the cap; a dead engine does not count. */
export const fits = (live: number, max: number): boolean => live < max;

/**
 * A per-demo ceiling, with a floor: on a small `max` the division alone would
 * leave one visitor unable to finish a normal demo.
 */
export function splitBudget(total: number, demos: number, floor: number): number {
  const share = Math.floor(total / Math.max(1, demos));
  return Math.max(floor, share);
}
