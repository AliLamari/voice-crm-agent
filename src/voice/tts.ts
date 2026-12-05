/**
 * Speech out: text → mp3 via OpenRouter's OpenAI-compatible speech endpoint.
 *
 * Everything here is one provider call plus a cache. A scripted demo repeats
 * most of its lines, and a cached line costs nothing and starts instantly, so
 * the cache is not an optimisation but part of the budget.
 */

export type TtsOptions = {
  apiKey: string;
  baseUrl: string;
  model: string;
  voice: string;
  /** ISO 639-1; the provider would guess it from the text, this makes it sure. */
  language?: string;
};

export type Speech = { audio: Uint8Array; mime: string; cached: boolean };

type CacheEntry = { audio: Uint8Array; mime: string };

// Bounded by bytes and entries: a long-running server must not accumulate every
// line ever spoken.
const CACHE_BYTES = 20 * 1024 * 1024;
const CACHE_ENTRIES = 500;
const cache = new Map<string, CacheEntry>();
let cacheBytes = 0;

function remember(key: string, entry: CacheEntry): void {
  cache.set(key, entry);
  cacheBytes += entry.audio.byteLength;
  while (cacheBytes > CACHE_BYTES || cache.size > CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    const dropped = cache.get(oldest);
    if (dropped) cacheBytes -= dropped.audio.byteLength;
    cache.delete(oldest);
  }
}

/** Synthesizes one line. Throws with the provider's own words when it fails. */
export async function synthesize(text: string, options: TtsOptions): Promise<Speech> {
  // The same words in two languages are two different recordings.
  const key = `${options.model}|${options.voice}|${options.language ?? ""}|${text}`;
  const hit = cache.get(key);
  if (hit) return { ...hit, cached: true };

  const response = await fetch(`${options.baseUrl.replace(/\/$/, "")}/audio/speech`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: options.model,
      input: text,
      voice: options.voice,
      response_format: "mp3",
      // Flash v2.5 picks the language from the voice and the text; an explicit
      // code keeps a German line from being read with English phonetics.
      ...(options.language
        ? { provider: { options: { elevenlabs: { language_code: options.language } } } }
        : {}),
    }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    const body = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
    throw new Error(`speech request failed: ${response.status}${body ? ` ${body}` : ""}`);
  }

  // The response is the audio itself; the mime only tells the player what it is.
  const audio = new Uint8Array(await response.arrayBuffer());
  const mime = response.headers.get("content-type")?.split(";")[0] ?? "audio/mpeg";
  if (audio.byteLength === 0) throw new Error("speech request returned no audio");

  remember(key, { audio, mime });
  return { audio, mime, cached: false };
}
