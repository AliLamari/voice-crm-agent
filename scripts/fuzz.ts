/**
 * Seeded sessions: plays a few short conversations with the real agent, using
 * only safe actions, and checks after every turn that the chat and the screen
 * agree. It is the gate for "it usually works": random section, random list
 * question, random create-then-cancel, with a seed that replays a failure.
 *
 * Invariants per step:
 *  - the turn ends (no stuck "working" state) and publishes no `error` row;
 *  - an action that claims a tool step has the tool row to prove it;
 *  - creating never saves: the create step must end in Cancel and never "saved";
 *  - at the end, End shows the closing panel and Start again starts clean.
 *
 * Usage: `bun run fuzz [--seed N] [--sessions N] [--steps N]`.
 */
import { startViewer, random } from "./harness";
import { loadSiteMap } from "../src/web/site/map";

const arg = (name: string): number | undefined => {
  const at = process.argv.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const value = Number(process.argv[at + 1]);
  return Number.isFinite(value) ? value : undefined;
};

const SEED = arg("seed") ?? Date.now();
const SESSIONS = arg("sessions") ?? 3;
const STEPS = arg("steps");
const PORT = 4175;
const PROFILE = ".browser-profile-fuzz";

const map = loadSiteMap();
if (!map) {
  console.error("fuzz: site/espocrm.json is missing — run `bun run crawl`");
  process.exit(1);
}
if (!process.env.OPENROUTER_API_KEY) {
  console.error("fuzz: OPENROUTER_API_KEY is required (the sessions talk to the model)");
  process.exit(1);
}

const labels = Object.values(map).map((section) => section.label);
const rng = random(SEED);
const pick = <T>(items: T[]): T => items[Math.floor(rng() * items.length)]!;
const between = (min: number, max: number) => min + Math.floor(rng() * (max - min + 1));

type Step = {
  name: string;
  lines: string[];
  /** The step must leave a matching tool row in this turn. */
  expect?: RegExp;
  /** The answer must rest on a read taken after the last navigation. */
  needRead?: boolean;
  reject?: RegExp;
};

/** A step the agent can always do, whatever is on screen. */
function step(stamp: number): Step {
  const section = pick(labels);
  const kind = pick(["open", "open", "read", "search", "lookup", "where", "capabilities", "create", "record"]);

  switch (kind) {
    case "open":
      // Re-opening the section already on screen is a fine answer; a claim that
      // is neither an open nor "already there" is the failure.
      return {
        name: `open ${section}`,
        lines: [`Open the ${section} section`],
        expect: /tool: opened |\balready\b|you are (on|in) /i,
      };
    case "read":
      return {
        name: `read ${section}`,
        lines: [pick(["What is on this page?", "How many records are here?", "What columns does this list show?"])],
        needRead: true,
      };
    case "search":
      return {
        // Search needs a list under it, so the step starts from one.
        name: "search a list for nothing",
        lines: ["Open cases", `Search the list for "zzz${stamp}"`],
        expect: /tool: searched .* for "zzz/i,
        // A search that found something for an impossible token is a real bug.
        reject: /found [1-9]\d* (row|record)/i,
      };
    case "lookup":
      return {
        name: `what is ${section}`,
        lines: [`What does the ${section} section do?`],
        expect: /tool: looked up /i,
      };
    case "record":
      return {
        // The only way to open a record is a row handle; the log proves it.
        name: "open a record from a row",
        lines: ["Open cases", "Open the first record in this list"],
        expect: /tool: opened (?!record)/i,
      };
    case "where":
      return { name: "where am I", lines: ["Where am I?"], needRead: true };
    case "capabilities":
      return { name: "capabilities", lines: ["What can you do?"] };
    default:
      // Always on Contacts, always ending in Cancel: a fuzz run may never create.
      return {
        name: "create a contact then cancel",
        lines: [
          "Open contacts",
          `Create a contact with first name Fuzz and last name ${stamp}`,
          "Cancel it",
        ],
        expect: /tool: clicked cancel/i,
        reject: /tool: saved /i,
      };
  }
}

const viewer = await startViewer({ port: PORT, profile: PROFILE });
const failures: string[] = [];
const stamp = SEED;
let turns = 0;
// A read only proves the current page: navigation invalidates it, so a page
// answer that reuses a read from before a navigation is caught here.
let readSinceNavigation = false;

const record = (ok: boolean, name: string, detail: string) => {
  if (!ok) failures.push(`${name}: ${detail}`);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` — ${detail}`}`);
};

try {
  console.log(`seed ${SEED} · ${SESSIONS} session(s) · ${STEPS ? `${STEPS} steps` : "5–12 steps"}`);

  for (let index = 0; index < SESSIONS; index += 1) {
    const count = STEPS ?? between(5, 12);
    console.log(`\nsession ${index + 1} (${count} steps)`);
    // The previous session ended with "Start again", so only the first one starts.
    if (index === 0) await viewer.session("start");

    for (let at = 0; at < count; at += 1) {
      const plan = step(stamp + index * 1000 + at);
      const seen: string[] = [];
      for (const line of plan.lines) {
        seen.push(...(await viewer.say(line)));
        turns += 1;
      }
      const text = seen.join(" | ");
      if (/tool: read /i.test(text)) readSinceNavigation = true;
      if (/tool: (opened |clicked create|clicked cancel|saved )/i.test(text)) readSinceNavigation = false;

      const broken = seen.find((event) => event.startsWith("error:"));
      const missing = plan.expect && !plan.expect.test(text) ? `no ${plan.expect}` : "";
      const stale = plan.needRead && !readSinceNavigation ? "answered without a read of the current page" : "";
      const wrong = plan.reject && plan.reject.test(text) ? `matched ${plan.reject}` : "";
      const ok = !broken && !missing && !stale && !wrong;
      const lastAgent = seen.filter((event) => event.startsWith("agent:")).slice(-1)[0] ?? "";
      const detail =
        broken ?? (ok ? "ok" : `${[missing, stale, wrong].filter(Boolean).join("; ")} · ${lastAgent}`);
      record(Boolean(ok), plan.name, detail);
      if (broken) break;
    }

    await viewer.session("end");
    const done = await viewer.page.evaluate(() => !(document.getElementById("done") as HTMLElement).hidden);
    record(done, "End shows the closing panel", "no closing panel");

    await viewer.session("again");
    await viewer.page.waitForTimeout(2500);
    const rows = await viewer.page.evaluate(() => document.querySelectorAll("#log > *").length);
    const greeting = await viewer.page.evaluate(() =>
      ((window as any).__events as string[]).some((event) => event.startsWith("agent:")),
    );
    record(rows <= 2 && greeting, "Start again starts clean", `${rows} rows, greeting ${greeting ? "spoken" : "missing"}`);
  }
} catch (error) {
  // A thrown wait means the run hung (a turn did not end); that is a failure too.
  const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
  failures.push(message ?? "the run hung");
  console.log(`FAIL  the run stopped — ${message}`);
} finally {
  await viewer.close();
}

console.log(`\nfuzz: ${failures.length ? `FAIL (${failures.length} of ${turns} turns)` : `PASS (${turns} turns)`}`);
if (failures.length) {
  console.log(`seed ${SEED} replays this run`);
  process.exit(1);
}
