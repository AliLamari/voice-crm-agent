/**
 * The dialogue gate: a handful of realistic conversations driven through the
 * composer, the way a visitor types — including lines typed while a turn is
 * still running. Each scenario is a few lines and one expectation; the point is
 * to catch the dumb failures (a lost line, a wrong section, a form that never
 * got saved or cancelled) without a person watching every run.
 *
 * Typed, not spoken: the queue and the tools are the same path, and typing is
 * instant and repeatable. `bun run dialogue [--only name] [--list]`.
 */
import { startViewer } from "./harness";

type Step = { text: string; after?: number };
type Scenario = {
  name: string;
  steps: Step[];
  /** What must appear somewhere in the conversation. */
  want: RegExp;
  /** What must never appear: a wrong section, a save that was not allowed. */
  avoid?: RegExp;
  /** The last tool row of the scenario: what the agent must end up doing. */
  lastTool?: RegExp;
};

/** Waits are from the previous line, not from the end of a turn: that is what a
 *  person does — they keep talking while the agent is working. */
const SCENARIOS: Scenario[] = [
  {
    name: "mind-change",
    steps: [
      { text: "Открой раздел Счета" },
      { text: "нет, лучше контакты", after: 500 },
    ],
    want: /Contacts|Контакты/i,
    avoid: /Открыл раздел «Счета»/i,
  },
  {
    name: "detail-while-working",
    steps: [
      { text: "Создай контакт" },
      { text: "имя Джон", after: 500 },
      { text: "и фамилия Миллер", after: 600 },
      { text: "и телефон +4930123456", after: 700 },
    ],
    want: /Mиллер|Миллер|Miller/i,
  },
  {
    name: "cancel-draft",
    steps: [
      { text: "Создай контакт" },
      { text: "имя Анна", after: 700 },
      { text: "нет, отмени", after: 900 },
    ],
    want: /отмен|cancel|не сохран|не создан|draft was not saved/i,
  },
  {
    name: "save-needs-yes",
    steps: [
      { text: "Создай контакт по имени Тест Гейт" },
      // Not a consent word: "сохрани" is itself an approval, so it would save.
      { text: "покажи, что получилось", after: 1500 },
    ],
    // No "yes" was given: whatever the agent does, it must end with a question
    // back, and nothing may be saved.
    want: /продолж|подтверд|confirm|сохранить|save/i,
    avoid: /saved|сохранён/i,
  },
  {
    name: "question-then-act",
    steps: [
      { text: "Сколько контактов в разделе?" },
      { text: "открой второй", after: 1500 },
    ],
    want: /opened|открыл/i,
  },
  {
    name: "search-refine",
    steps: [
      { text: "Найди в контактах AFP" },
      { text: "нет, Фредерик", after: 900 },
    ],
    want: /Frederick|Фредерик/i,
  },
  {
    name: "show-not-press",
    steps: [{ text: "Покажи в контактах Фредерик" }],
    // Showing is pointing: the row is found and rung, and the turn ends there.
    want: /highlighted .*Frederick/i,
    avoid: /clicked/i,
    lastTool: /^tool: highlighted/,
  },
  {
    name: "show-area",
    steps: [{ text: "Открой контакты" }, { text: "где поиск?", after: 900 }],
    want: /highlighted .*search/i,
    lastTool: /^tool: highlighted/,
  },
  {
    name: "switch-mid-answer",
    steps: [
      { text: "Что есть на главной странице?" },
      { text: "а покажи календарь", after: 700 },
    ],
    want: /Calendar|календар/i,
  },
  {
    name: "mail-folders",
    steps: [
      { text: "Открой почту" },
      { text: "что в черновиках?", after: 1200 },
      { text: "а что в Important?", after: 1600 },
    ],
    want: /Drafts|Черновик|черновик/i,
  },
  {
    name: "two-in-a-row",
    steps: [
      { text: "Открой задачи" },
      { text: "и покажи первую", after: 500 },
    ],
    want: /Tasks|Задачи/i,
  },
  {
    name: "backchannel",
    steps: [
      { text: "Открой контакты" },
      { text: "угу", after: 500 },
      { text: "и найди Фредерик", after: 800 },
    ],
    want: /Frederick|Фредерик/i,
    avoid: /^error:/m,
  },
  {
    name: "unknown-section",
    steps: [{ text: "Открой раздел Счета" }],
    want: /Accounts|Счета|invoice/i,
  },
  {
    name: "typo-section",
    steps: [{ text: "Открой кантакты" }],
    want: /Contacts|Контакты/i,
  },
];

const arg = (name: string): string => {
  const at = process.argv.indexOf(name);
  return at > -1 ? (process.argv[at + 1] ?? "") : "";
};
if (process.argv.includes("--list")) {
  for (const scenario of SCENARIOS) console.log(`${scenario.name}: ${scenario.steps.map((step) => step.text).join(" → ")}`);
  process.exit(0);
}
const only = arg("--only");

// The agent's spoken lines are played in real time, and a turn waits for the
// playback to finish: with TTS on, every scenario stalls for the length of the
// line. The gate is about turns and tools, so it runs the demo muted.
process.env.VOICE_TTS = process.env.VOICE_TTS ?? "off";
// The supervisor runs with the pointer on, and `highlight` is refused without
// it: a gate that turns it off would test a build nobody sees.
process.env.CRM_POINTER = process.env.CRM_POINTER ?? "1";

const viewer = await startViewer({ port: 4178, profile: ".browser-profile-dialogue" });
const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: string) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} — ${detail}`);
};

try {
  // The scenarios are written in Russian, so the session must be Russian: the
  // agent otherwise decides a Russian typed line is not an instruction.
  await viewer.page.selectOption("#language-intro", "ru");
  await viewer.page.waitForTimeout(300);
  await viewer.session("start");
  await viewer.page.waitForFunction(
    () => ((window as any).__events as string[]).some((event) => event.startsWith("agent:")),
    null,
    { timeout: 120_000 },
  );

  let first = true;
  for (const scenario of SCENARIOS) {
    if (only && only !== scenario.name) continue;
    // Each scenario starts from a clean visit: a draft left open by one would
    // decide what the next one does, and the failure would look like a bug in
    // the agent rather than in the test.
    if (!first) {
      await viewer.session("end");
      // The same button says "Start again" on the ended card; there is no
      // separate control.
      await viewer.session("start");
    }
    first = false;
    const from = await viewer.eventCount();
    const started = Date.now();
    for (const step of scenario.steps) {
      if (step.after) await viewer.page.waitForTimeout(step.after);
      await viewer.page.locator("#say").fill(step.text);
      await viewer.page.locator("#say").press("Enter");
    }

    // Settle: nothing new for eight seconds, or two minutes at most.
    let seen = 0;
    let quiet = 0;
    for (let tick = 0; tick < 1200; tick += 1) {
      const now = await viewer.eventCount();
      if (now > seen) {
        seen = now;
        quiet = 0;
      } else quiet += 1;
      if (quiet > 80) break;
      await viewer.page.waitForTimeout(100);
    }

    const events = await viewer.eventsSince(from);
    const errors = events.filter((event) => event.startsWith("error:"));
    const lines = events.filter((event) => /^(agent|tool|error): /.test(event));
    // The visitor's own words must not satisfy a check: "нет, Ирвинг" would
    // otherwise prove that the agent searched for Irving.
    const text = lines.join("\n");

    const wanted = scenario.want.test(text);
    // A row can be highlighted and then opened in the same turn: what matters
    // is the tool the agent finished on, not that no other tool ran.
    const tools = lines.filter((line) => line.startsWith("tool: "));
    const ended = scenario.lastTool ? scenario.lastTool.test(tools.at(-1) ?? "") : true;
    const avoided = scenario.avoid ? !scenario.avoid.test(text) : true;
    const clean = errors.length === 0;

    console.log(`\n--- ${scenario.name} (${Date.now() - started}ms, ${lines.length} rows)`);
    console.log(
      events
        .filter((event) => /^(agent|tool|error|user): /.test(event))
        .map((line) => `  ${line}`)
        .join("\n"),
    );

    check(`${scenario.name}: the expected result appears`, wanted, scenario.want.source);
    check(`${scenario.name}: no forbidden outcome`, avoided, scenario.avoid ? scenario.avoid.source : "—");
    check(`${scenario.name}: ended on the right tool`, ended, tools.at(-1) ?? "no tools");
    check(`${scenario.name}: no error rows`, clean, errors[0] ?? "none");
  }
} finally {
  await viewer.session("end").catch(() => {});
  await viewer.close();
}

const failed = results.filter((result) => !result.ok);
console.log(`\ndialogue: ${failed.length ? `FAIL (${failed.length} of ${results.length})` : `PASS (${results.length} checks)`}`);
process.exit(failed.length ? 1 : 0);
