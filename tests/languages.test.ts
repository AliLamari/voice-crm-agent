import { describe, expect, test } from "bun:test";

import { LANGUAGES, languageFor, type Notice } from "../src/web/languages";

/**
 * Every sentence the demo says without the model: a refusal, a limit, a missing
 * microphone. A language that is missing one would silently answer a Russian
 * question in English, so each row is checked against the English keys.
 */
const KEYS: Notice[] = [
  "notRunning",
  "anotherVisitor",
  "agentOff",
  "stillWorking",
  "voiceBudget",
  "tooManyTurns",
  "speechOff",
  "speechFailed",
  "sttOff",
  "sttBudget",
  "sttBusy",
  "recordingTooLong",
  "heardNothing",
  "sttFailed",
  "turnFailed",
];

describe("language notices", () => {
  for (const language of LANGUAGES) {
    test(`${language.code} says all ${KEYS.length} notices in its own words`, () => {
      expect(Object.keys(language.notice).sort()).toEqual([...KEYS].sort());
      for (const key of KEYS) expect(language.notice[key].trim().length).toBeGreaterThan(3);
      if (language.code === "en") return;
      // A row copied from English is untranslated, not translated.
      for (const key of KEYS) expect(language.notice[key]).not.toBe(languageFor("en").notice[key]);
    });
  }

  test("an unknown code falls back to English notices", () => {
    expect(languageFor("xx").notice.notRunning).toBe(LANGUAGES[0]!.notice.notRunning);
  });
});
