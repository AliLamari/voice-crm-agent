/**
 * Speech in: one recorded utterance → text via OpenRouter's transcription
 * endpoint. Request/response only — the provider has no streaming here, so the
 * page has to decide where an utterance ends (client-side VAD).
 */

export type SttOptions = {
  apiKey: string;
  baseUrl: string;
  model: string;
  /** Omit to let the model detect the language; used by the rescue retry. */
  language?: string;
  prompt: string;
};

export type Transcript = { text: string; ms: number };

/** MediaRecorder's mime → the format name the provider expects. */
const FORMATS: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
  "audio/flac": "flac",
  "audio/aac": "aac",
};

export function audioFormat(mime: string): string | null {
  return FORMATS[mime.split(";")[0]!.trim().toLowerCase()] ?? null;
}

/**
 * Speech models answer silence with their own prompt, word for word. Such a
 * "transcript" is the model talking to itself, so it must never become a turn:
 * it costs a request, a model call and a spoken reply. Short real words are
 * kept even when they appear inside the prompt ("John Miller" is a person, not
 * an echo); only a near-complete echo is rejected.
 */
export function looksLikeSpeech(text: string, prompt: string): boolean {
  const normalize = (value: string) =>
    value
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      // Letters of any script: a Russian request used to normalise to nothing
      // here and was thrown away as if the room had been silent.
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  const heard = normalize(text);
  if (heard.length < 2) return false;
  const said = normalize(prompt);
  if (!said) return true;
  if (heard === said) return false;
  const mostlyEcho = heard.length >= said.length * 0.6 && (said.includes(heard) || heard.includes(said));
  return !mostlyEcho;
}

/**
 * The alphabets a transcript can arrive in. Latin and Cyrillic are the two the
 * demo's eight languages use; anything else is a letter from a script nobody
 * here speaks.
 */
export type Script =
  | ""
  | "latin"
  | "cyrillic"
  | "han"
  | "kana"
  | "hangul"
  | "arabic"
  | "hebrew"
  | "greek"
  | "thai"
  | "devanagari"
  | "other";

const SCRIPTS: [Exclude<Script, "" | "other">, RegExp][] = [
  ["latin", /\p{Script=Latin}/gu],
  ["cyrillic", /\p{Script=Cyrillic}/gu],
  ["han", /\p{Script=Han}/gu],
  ["kana", /\p{Script=Hiragana}|\p{Script=Katakana}/gu],
  ["hangul", /\p{Script=Hangul}/gu],
  ["arabic", /\p{Script=Arabic}/gu],
  ["hebrew", /\p{Script=Hebrew}/gu],
  ["greek", /\p{Script=Greek}/gu],
  ["thai", /\p{Script=Thai}/gu],
  ["devanagari", /\p{Script=Devanagari}/gu],
];

/** The script most of the transcript's letters are written in, "" if none. */
export function scriptOf(text: string): Script {
  let best: Script = "";
  let bestCount = 0;
  for (const [name, pattern] of SCRIPTS) {
    const count = text.match(pattern)?.length ?? 0;
    if (count > bestCount) {
      best = name;
      bestCount = count;
    }
  }
  if (bestCount) return best;
  return /\p{L}/u.test(text) ? "other" : "";
}

/**
 * A transcript in a script no visitor can have spoken: the recognizer hears
 * noise and answers with a sentence of its own — Chinese for a door, Turkish for
 * a chair. It is never a command: acting on it would click through the CRM on a
 * hallucination. "" means the line is written in Latin or Cyrillic only.
 *
 * Two letters, not a majority: no offered language writes Han or Hangul, so a
 * couple of such letters inside an otherwise English line is still invented.
 */
export function foreignScript(text: string): Script {
  let worst: Script = "";
  let worstCount = 1;
  for (const [name, pattern] of SCRIPTS) {
    if (name === "latin" || name === "cyrillic") continue;
    const count = text.match(pattern)?.length ?? 0;
    if (count > worstCount) {
      worst = name;
      worstCount = count;
    }
  }
  return worst;
}

export async function transcribe(audio: Uint8Array, mime: string, options: SttOptions): Promise<Transcript> {
  const format = audioFormat(mime);
  if (!format) throw new Error(`unsupported audio type "${mime}"`);

  const started = Date.now();
  const response = await fetch(`${options.baseUrl.replace(/\/$/, "")}/audio/transcriptions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: options.model,
      input_audio: { data: Buffer.from(audio).toString("base64"), format },
      ...(options.language ? { language: options.language } : {}),
      // A prompt is a hint, and the recognizer answers silence with it word for
      // word — that is how the demo once turned a quiet room into a sentence
      // about John Miller. Empty means no hint at all.
      ...(options.prompt.trim() ? { prompt: options.prompt } : {}),
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const body = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
    throw new Error(`transcription failed: ${response.status}${body ? ` ${body}` : ""}`);
  }

  const result = (await response.json()) as { text?: string };
  return { text: (result.text ?? "").trim(), ms: Date.now() - started };
}
