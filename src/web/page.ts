import { LANGUAGES } from "./languages";

/**
 * The page as it is served: the app chrome's own strings are in the page, not
 * fetched. Otherwise a fresh tab paints an empty language picker in English and
 * redraws itself when `hello` arrives — the flicker a visitor sees before the
 * demo has even started.
 *
 * The same JSON still rides in `hello`; the inline copy only makes the first
 * paint correct.
 */

export async function indexHtml(): Promise<string> {
  // Read per request, not cached: editing the page in development must show up
  // on the next reload, as it did when the file was served directly.
  const raw = await Bun.file(`${import.meta.dir}/public/index.html`).text();
  const ui = LANGUAGES.map(({ code, label, ui, openers }) => ({ code, label, ui, openers }));
  return raw.replace("/*__LANGUAGES__*/ null", JSON.stringify(ui));
}
