/**
 * The page's words, cut down to what is worth reading. Structure (rows, fields,
 * actions) says what can be done; this is for the screens where the answer is
 * text — a dashboard, a calendar, a stream.
 *
 * Kept pure and separate from the DOM read so the rules are testable without a
 * browser: normalise, drop noise, drop what a longer line already says, cap.
 */

export type DigestOptions = { maxChars?: number; maxLines?: number };

const LETTER = /\p{L}/u;
// The app's own placeholders for "nothing here": true, but the rows count
// already says so, and as a digest they read like content.
const NOISE = new Set(["no data", "loading", "loading…", "loading...", "show more"]);

const clean = (line: string) => line.replace(/\s+/g, " ").trim();

/**
 * Lines from the rendered page, in order, salted with nothing:
 * a line with no word in it ("·", "12", "—") is layout, not content.
 */
export function digestLines(lines: string[], options: DigestOptions = {}): string[] {
  // A month of calendar events is ~1k characters and a stream ~3k: a 600/8 cap
  // cut the calendar to eight events plus "…", and the model then guessed at the
  // rest. Matched to the list's row cap — the whole visible page is cheaper than
  // a second read that cannot find anything.
  const maxChars = options.maxChars ?? 3_000;
  const maxLines = options.maxLines ?? 60;
  const kept: string[] = [];
  const seen = new Set<string>();

  // Longest first, so a short fragment inside a real sentence is dropped
  // instead of the sentence being dropped around it.
  const candidates = [
    ...new Set(lines.map(clean).filter((line) => line.length > 1 && LETTER.test(line) && !NOISE.has(line.toLowerCase()))),
  ].sort(
    (a, b) => b.length - a.length,
  );

  for (const line of candidates) {
    const lower = line.toLowerCase();
    if (seen.has(lower)) continue;
    if (candidates.some((other) => other !== line && other.length > line.length && other.toLowerCase().includes(lower))) {
      continue;
    }
    seen.add(lower);
    kept.push(line);
  }

  // Back to the order the page shows them: a digest reads top-down.
  const order = new Map(lines.map((line, index) => [clean(line), index]));
  kept.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));

  const out: string[] = [];
  let chars = 0;
  let cut = false;
  for (const line of kept) {
    if (out.length >= maxLines) {
      cut = true;
      break;
    }
    if (chars + line.length > maxChars) {
      // One long line is still better than nothing, if it is the only one.
      if (!out.length) out.push(line.slice(0, maxChars));
      cut = true;
      break;
    }
    out.push(line);
    chars += line.length;
  }
  // An excerpt that does not say it is an excerpt invites a wrong count: read
  // eight cards of forty-two and answer "eight opportunities".
  if (cut && out.length) out.push("…");
  return out;
}
