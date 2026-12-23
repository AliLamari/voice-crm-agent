/**
 * Prints `docs/notes.html` to `src/web/public/notes.pdf`.
 *
 * The PDF is the page itself at A4, so the notes stay one source that a browser
 * can also open. Regenerate after editing the HTML: `bun run notes`.
 */
import { chromium } from "playwright";

const source = `${import.meta.dir}/../docs/notes.html`;
const target = `${import.meta.dir}/../src/web/public/notes.pdf`;

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(`file://${source}`, { waitUntil: "load" });
await page.emulateMedia({ media: "print" });
await page.pdf({ path: target, preferCSSPageSize: true, printBackground: true });
await browser.close();

console.log(`notes: ${target}`);
