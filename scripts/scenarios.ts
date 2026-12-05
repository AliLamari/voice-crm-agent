import { startViewer } from "./harness";

/**
 * The scenario gate: says the lines from docs/SCENARIOS.md to the real page and
 * checks the answers. Everything cancels except the hero scenario, which creates
 * one contact with a unique name — the job's second check is "complete the task
 * and see the result", so it has to be saved and reopened. Costs about two cents
 * per run.
 *
 * Each scenario is a few lines and the words that must appear in what the agent
 * says or does; `{stamp}` becomes one timestamp per run. A scenario fails if the
 * agent claims something the readings do not support, or if a step is an error.
 */

type Scenario = {
  id: string;
  say: string[];
  /** Every pattern must appear in the agent's lines or the tool steps. */
  expect: RegExp[];
  /** Lines that must not appear (invented answers, wrong section). */
  reject?: RegExp[];
};

const SCENARIOS: Scenario[] = [
  { id: "A1 go home", say: ["Go home"], expect: [/home/i] },
  { id: "A2 calendar", say: ["Open the calendar"], expect: [/calendar/i] },
  { id: "A3 cases", say: ["Open cases"], expect: [/cases/i] },
  { id: "A4 unknown section", say: ["Open the payroll section"], expect: [/payroll/i], reject: [/hacked/i] },
  { id: "A5 where am I", say: ["Where am I?"], expect: [/cases/i] },
  { id: "B2 count", say: ["How many cases are there?"], expect: [/\b\d+\b/] },
  {
    id: "B3 columns",
    say: ["What columns does this list show?"],
    expect: [/name/i, /status|priority/i],
  },
  {
    id: "B4 rows",
    say: ["Which cases are open?"],
    expect: [/case|status|assigned|closed|delivery/i],
  },
  {
    id: "B5 search hit",
    say: ["Is there a case about product support?"],
    expect: [/product support/i],
  },
  {
    id: "B6 open record",
    say: ["Open the product support case"],
    expect: [/product support|opened/i],
    reject: [/cannot open|can't open/i],
  },
  {
    id: "B7 fields",
    say: ["What's in it?"],
    expect: [/monitor|repair|question|status|assigned|account|national lumber|patrick|opened record/i],
  },
  { id: "B8 map knowledge", say: ["What do invoices do?"], expect: [/invoice/i] },
  {
    id: "B9 no record",
    say: ["Is there a case about payroll export?"],
    expect: [/no|none|not/i],
    reject: [/payroll export question/i],
  },
  {
    id: "C2/C3 correction and cancel",
    say: ["Open cases", "Create a contact for Voice Test Gate", "Last name is GateMüller", "Cancel"],
    expect: [/cancel/i],
    // "nothing was saved" is the correct answer; only a claim of success is wrong.
    reject: [/saved the contact|contact was saved|i'?ve (saved|created) the contact/i],
  },
  {
    // A record is opened by clicking its row handle, not by a name lookup.
    id: "B10 open a record from a row",
    say: ["Open cases", "Open the first record in this list"],
    expect: [/tool: opened (?!record)/i],
  },
  {
    // The job's second check: the record must exist and be seen again, not just
    // described. The patterns match tool steps, so a claim alone cannot pass.
    id: "C1 hero: create, correct, save, verify",
    say: [
      "Open contacts",
      "Create a contact with first name Voice and last name Gate {stamp}",
      "Actually the last name is Müller {stamp}",
      "Yes",
      "Verify the record",
      // Clean up the record this run created: deleting needs its own yes, and
      // the tool row proves it happened.
      "Delete this record",
      "Yes",
    ],
    expect: [
      /tool: saved .+/i,
      /tool: reopened .+, all \d+ values shown/i,
      /müller/i,
      /tool: removed .+/i,
    ],
    reject: [/save refused|not saved|could not save|duplicate/i],
  },
  { id: "D9 capabilities", say: ["What can you do?"], expect: [/section|read|search|record|contact/i] },
];

// The gate runs its own server and browser profile: the demo may be in use, and
// two viewers would fight over the same browser and its driver lease.
const PORT = 4174;

if (!process.env.OPENROUTER_API_KEY) {
  console.error("scenarios: OPENROUTER_API_KEY is required (the gate talks to the model)");
  process.exit(1);
}

const viewer = await startViewer({ port: PORT, profile: ".browser-profile-scenarios" });
const { page } = viewer;

async function say(line: string): Promise<void> {
  await viewer.say(line);
}

async function session(action: "start" | "end" | "again"): Promise<void> {
  await viewer.session(action);
}

const results: { id: string; ok: boolean; detail: string }[] = [];
// One stamp per run: the hero record is unique, so re-runs never collide.
const STAMP = Date.now();

async function run(): Promise<void> {
  await session("start");
  // The greeting is one TTS call behind the click; give it a moment, then check.
  const spoke = await page
    .waitForFunction(() => ((window as any).__events as string[]).some((event) => event.startsWith("agent:")), null, {
      timeout: 15_000,
    })
    .then(() => true)
    .catch(() => false);
  results.push({
    id: "D6 greeting",
    ok: spoke,
    detail: spoke ? "agent spoke first" : "the agent did not speak first",
  });
  console.log(`${spoke ? "PASS" : "FAIL"}  D6 greeting — ${spoke ? "agent spoke first" : "no greeting"}`);

  for (const scenario of SCENARIOS) {
    const seen: string[] = [];
    let broken = false;
    for (const raw of scenario.say) {
      const line = raw.replace("{stamp}", String(STAMP));
      const start = await page.evaluate(() => (window as any).__events.length as number);
      await say(line);
      const fresh = await page.evaluate((from) => (window as any).__events.slice(from) as string[], start);
      seen.push(...fresh);
      if (fresh.some((event) => event.startsWith("error:"))) broken = true;
    }
    const text = seen.join(" | ");
    const missing = scenario.expect.filter((pattern) => !pattern.test(text));
    const wrong = (scenario.reject ?? []).filter((pattern) => pattern.test(text));
    const ok = !missing.length && !wrong.length && !broken;
    const detail = ok
      ? seen.filter((event) => event.startsWith("agent:")).slice(-1)[0]?.slice(0, 100) ?? "ok"
      : [
          missing.length ? `missing ${missing.map(String).join(", ")}` : "",
          wrong.length ? `wrong ${wrong.map(String).join(", ")}` : "",
          broken ? "an error step" : "",
        ]
          .filter(Boolean)
          .join("; ");
    results.push({ id: scenario.id, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"}  ${scenario.id}${ok ? "" : ` — ${detail}`}`);
  }

  // End, then a fresh start: the previous conversation must not survive.
  await session("end");
  const ended = await page.evaluate(() => !(document.getElementById("done") as HTMLElement).hidden);
  await session("again");
  await page.waitForTimeout(2500);
  const rows = await page.evaluate(() => document.querySelectorAll("#log > *").length);
  const freshGreeting = await page.evaluate(() => (window as any).__events.join(" | ").split("session: live").length - 1);
  const sessionOk = ended && rows <= 2 && freshGreeting >= 1;
  results.push({
    id: "D6 end and restart",
    ok: sessionOk,
    detail: `${ended ? "thanks shown" : "no thanks"}, ${rows} rows, ${freshGreeting} starts`,
  });
  console.log(`${sessionOk ? "PASS" : "FAIL"}  D6 end and restart — ${results.at(-1)!.detail}`);
}

try {
  await run();
} finally {
  await viewer.close();
}

const failed = results.filter((result) => !result.ok);
console.log(`\nscenarios: ${failed.length ? `FAIL (${failed.length} of ${results.length})` : `PASS (${results.length} checks)`}`);
if (failed.length) process.exit(1);
