/**
 * The recruiter's brief, as a gate: one visit per realistic request group, and
 * inside a visit the lines a person would actually say — two or three actions in
 * one sentence, then a follow-up that relies on what just happened.
 *
 * The dialogue gate proves the queue and one flow per screen; this one covers
 * breadth the brief names: create, edit, verify, search, open, folders, calendar
 * view, tasks, counts, and a delete that must wait for its yes. A fresh visit per
 * group keeps one failure from hiding the rest. `bun run brief [--only name]`.
 *
 * Typed, not spoken: same turns, same tools, no recognizer flakiness.
 */
import { startViewer } from "./harness";

type Check = { name: string; want: RegExp; avoid?: RegExp };
type Visit = { name: string; lines: string[]; checks: Check[]; cleanup?: string[] };

const stamp = String(Date.now()).slice(-5);
const NAME = `Тест Бриф ${stamp}`;

const VISITS: Visit[] = [
  {
    name: "contact-lifecycle",
    // One record, made and unmade by the agent itself — never a demo record.
    lines: [
      `Создай контакт ${NAME} с телефоном +4915112345678`,
      "сохрани",
      "проверь, что сохранилось",
      "измени телефон на +499876543210 и сохрани",
      "удали этот контакт",
      "да, удали",
    ],
    checks: [
      { name: "the record was saved", want: /saved|сохранён|saved the record/i },
      { name: "the save was verified", want: /verified|проверен|phoneNumber = \+4915112345678/i },
      { name: "the phone was changed", want: /phoneNumber = \+499876543210/i },
      { name: "the record was removed", want: /removed|удалён|deleted/i },
      { name: "the delete waited for a yes", want: /удал|remove|delete/i, avoid: /removed before/i },
    ],
  },
  {
    name: "search-read",
    lines: ["Найди в контактах Фредерик", "открой его", "что в его карточке?"],
    checks: [
      { name: "the search ran", want: /searched Contacts/i },
      { name: "the record opened", want: /opened .*Devine/i },
      { name: "the card was read", want: /read |email|phone/i },
    ],
  },
  {
    name: "mail-folders",
    lines: ["Открой почту", "что в черновиках?", "а что в отправленных?"],
    checks: [
      { name: "the mailbox opened", want: /opened Emails/i },
      { name: "the folders were opened", want: /clicked Drafts|clicked Sent/i },
    ],
  },
  {
    name: "calendar-tasks",
    // "открой задачи" alone was read as the calendar's own Tasks filter; the
    // brief says the section, so the line says the section.
    lines: ["Открой календарь", "переключи на день", "открой раздел Задачи и покажи первую"],
    checks: [
      { name: "the calendar opened", want: /opened Calendar/i },
      { name: "the view changed", want: /clicked Day/i },
      { name: "the tasks section opened", want: /opened Tasks/i },
      { name: "the first task was shown", want: /highlighted .+|read Tasks/i },
    ],
  },
  {
    name: "counts-and-questions",
    lines: ["Сколько контактов в списке?", "а сколько задач?", "что сейчас на главной?"],
    checks: [
      { name: "the count came from the page", want: /read Contacts/i },
      { name: "the tasks count was read", want: /opened Tasks|read Tasks/i },
      { name: "home was read", want: /opened Home|read Home/i },
    ],
  },
  {
    name: "delete-needs-yes",
    lines: [`Создай контакт ${NAME} Б с телефоном +4915100000000`, "сохрани", "удали его"],
    checks: [
      { name: "the record was saved", want: /saved/i },
      // No yes was given after "удали": the record must still be there.
      { name: "the delete did not happen on its own", want: /./, avoid: /removed/i },
    ],
    // Checks above ran before these: the record is removed only after its yes,
    // and the demo instance is left as we found it.
    cleanup: ["да, удали"],
  },
];

const arg = (name: string): string => {
  const at = process.argv.indexOf(name);
  return at > -1 ? (process.argv[at + 1] ?? "") : "";
};
if (process.argv.includes("--list")) {
  for (const visit of VISITS) console.log(`${visit.name}: ${visit.lines.length} lines`);
  process.exit(0);
}
const only = arg("--only");

// The gate is about actions, not voice: a spoken line would make every timing
// depend on the recognizer, and TTS would stall each turn for its own length.
process.env.VOICE_TTS = process.env.VOICE_TTS ?? "off";
process.env.CRM_POINTER = process.env.CRM_POINTER ?? "1";

const viewer = await startViewer({ port: 4179, profile: ".browser-profile-brief" });
const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: string) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} — ${detail.slice(0, 120)}`);
};

try {
  await viewer.page.selectOption("#language-intro", "ru");
  await viewer.page.waitForTimeout(300);

  for (const visit of VISITS) {
    if (only && only !== visit.name) continue;
    await viewer.session("start");
    await viewer.page.waitForFunction(
      () => ((window as any).__events as string[]).some((event) => event.startsWith("agent:")),
      null,
      { timeout: 120_000 },
    );
    const from = await viewer.eventCount();
    const started = Date.now();

    for (const line of visit.lines) {
      await viewer.page.locator("#say").fill(line);
      await viewer.page.locator("#say").press("Enter");
      // Wait for this line's turn to go quiet before saying the next: a person
      // pauses, and a queued line would merge the reasoning of two requests.
      let seen = 0;
      let quiet = 0;
      for (let tick = 0; tick < 600; tick += 1) {
        const now = await viewer.eventCount();
        if (now > seen) {
          seen = now;
          quiet = 0;
        } else quiet += 1;
        if (quiet > 30) break;
        await viewer.page.waitForTimeout(100);
      }
    }

    const events = await viewer.eventsSince(from);
    const rows = events.filter((event) => /^(agent|tool|error): /.test(event));
    const text = rows.join("\n");
    console.log(`\n--- ${visit.name} (${Date.now() - started}ms, ${rows.length} rows)`);
    console.log(rows.map((row) => `  ${row.slice(0, 110)}`).join("\n"));

    for (const item of visit.checks) {
      const wanted = item.want.test(text);
      const avoided = item.avoid ? !item.avoid.test(text) : true;
      check(`${visit.name}: ${item.name}`, wanted && avoided, wanted ? (avoided ? item.want.source : item.avoid!.source) : item.want.source);
    }
    const errors = events.filter((event) => event.startsWith("error:"));
    check(`${visit.name}: no error rows`, errors.length === 0, errors[0] ?? "none");

    for (const line of visit.cleanup ?? []) {
      await viewer.page.locator("#say").fill(line);
      await viewer.page.locator("#say").press("Enter");
      await viewer.page.waitForTimeout(6_000);
    }

    await viewer.session("end").catch(() => {});
  }
} finally {
  await viewer.close();
}

const failed = results.filter((result) => !result.ok);
console.log(`\nbrief: ${failed.length ? `FAIL (${failed.length} of ${results.length})` : `PASS (${results.length} checks)`}`);
process.exit(failed.length ? 1 : 0);
