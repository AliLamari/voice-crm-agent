import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { audioFormat, looksLikeSpeech } from "../src/voice/stt";
import { synthesize } from "../src/voice/tts";

// The real prompt from src/web/config.ts, which is what the model echoed.
const PROMPT = "Contact names in this demo: John Miller, Müller. EspoCRM.";

describe("looksLikeSpeech", () => {
  const cases: [string, string, boolean][] = [
    ["the prompt word for word", PROMPT, false],
    ["the prompt with different case and punctuation", "contact names in this demo john miller muller espocrm", false],
    [
      "a prompt echo with a spelling difference is still let through (known gap)",
      "Contact names in this demo: John Miller, Mueller. EspoCRM",
      true,
    ],
    [
      "the prompt translated by the recognizer is still let through (known gap)",
      "Контактные имена в этом демонстрационном примере: John Miller, Müller. EspoCRM.",
      true,
    ],
    ["a name that is inside the prompt", "John Miller", true],
    ["a normal request", "create a contact for Anna Weber", true],
    ["a lone word that is in the prompt", "EspoCRM", true],
    ["silence transcribed as empty", "", false],
    ["whitespace only", "   ", false],
    ["one letter of noise", "a", false],
    ["an echo that grew a word", `${PROMPT} Thank you.`, false],
    ["a Russian request", "Открой контакты", true],
    ["a Russian request naming someone from the prompt", "Открой контакты для John Miller", true],
    ["German with umlauts", "Öffne die Kontakte", true],
    ["Spanish with question marks", "¿Dónde están los contactos?", true],
    ["Polish with diacritics", "Otwórz kontakty", true],
    ["a single Cyrillic letter is noise", "я", false],
  ];

  for (const [name, text, expected] of cases) {
    test(name, () => {
      expect(looksLikeSpeech(text, PROMPT)).toBe(expected);
    });
  }

  test("no prompt means any real words pass", () => {
    expect(looksLikeSpeech("hello", "")).toBe(true);
    expect(looksLikeSpeech("", "")).toBe(false);
  });
});

// The provider's own name for each thing MediaRecorder may hand over; the
// transcription endpoint rejects anything it does not recognise.
describe("audioFormat", () => {
  const cases: [string, string | null][] = [
    ["audio/webm;codecs=opus", "webm"],
    ["audio/ogg", "ogg"],
    ["audio/mp4", "m4a"],
    ["audio/wav", "wav"],
    ["audio/mpeg", "mp3"],
    ["audio/flac", "flac"],
    ["audio/aac", "aac"],
    ["text/plain", null],
    ["", null],
  ];

  for (const [mime, expected] of cases) {
    test(mime || "(empty)", () => expect(audioFormat(mime)).toBe(expected));
  }
});

// A cache hit costs nothing and makes a repeated line start instantly, so a
// broken cache is a money bug, not a performance note. The provider is stubbed:
// this is a table of what gets requested, not a network test.
describe("synthesize cache", () => {
  const realFetch = globalThis.fetch;
  let inputs: string[] = [];

  const options = { apiKey: "test", baseUrl: "https://example.test", model: "tts-test", voice: "sarah", language: "en" };

  beforeEach(() => {
    inputs = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      inputs.push(String((JSON.parse(String(init?.body)) as { input: string }).input));
      return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("the same line is synthesized once", async () => {
    const first = await synthesize("cache me once", options);
    const second = await synthesize("cache me once", options);
    expect(inputs).toEqual(["cache me once"]);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
  });

  test("the same words in another language are another recording", async () => {
    await synthesize("cache me twice", options);
    await synthesize("cache me twice", { ...options, language: "de" });
    expect(inputs).toHaveLength(2);
  });

  test("the same words in another voice are another recording", async () => {
    await synthesize("cache me thrice", options);
    await synthesize("cache me thrice", { ...options, voice: "matilda" });
    expect(inputs).toHaveLength(2);
  });

  test("a failure is not cached, so the next attempt asks again", async () => {
    globalThis.fetch = (async () => new Response("nope", { status: 502 })) as unknown as typeof fetch;
    await expect(synthesize("cache me never", options)).rejects.toThrow("speech request failed: 502");
    globalThis.fetch = (async () =>
      new Response(new Uint8Array([9]), { headers: { "content-type": "audio/mpeg" } })) as unknown as typeof fetch;
    const retried = await synthesize("cache me never", options);
    expect(retried.cached).toBe(false);
  });
});

