/**
 * Three next lines for the visitor, written by a small model from the screen as
 * it is now. Rules per section would be a matrix of exceptions; the screen model
 * already says what exists, so the model is asked to turn that into sentences a
 * person could say, and the server keeps only what it can honestly offer.
 *
 * Everything here is best effort: a failure returns no chips, and the page keeps
 * the ones it had. A demo must not break because a suggestion call was slow.
 */

import type { Screen } from "./screen";

export type SuggestInput = {
  /** The site map's name for this section, when the route is known. */
  section: string;
  screen: Screen;
  /** The last thing the visitor said and the last thing the agent said. */
  exchange: { user: string; agent: string };
  /** English name of the session language ("German"); the lines are written in it. */
  language: string;
};

/** The brief is English (that is how the CRM reads); only the lines are not. */
function system(language: string): string {
  return [
    "You write the next line a visitor might send to a voice agent that is driving a live EspoCRM demo in a browser.",
    "Each line is what the VISITOR says, in the imperative, as if speaking to the agent.",
    "The agent can open any section by name, read the current page, answer questions about it, type into fields, click buttons, save a form after the visitor confirms, cancel a form, search a list, open a record by its row, and remove a record only after a separate confirmation.",
    "Never suggest removing, deleting or erasing anything.",
    "Only suggest things that are true of the screen described. Never invent names, values, emails or records that are not on screen; on an empty form suggest what to do with the form, not what to type into it.",
    "Write exactly 3 lines, each under 48 characters, no trailing period, no quotes.",
    `Write the lines in ${language}, even though this brief is in English; keep section, field and record names exactly as they appear.`,
    'Return only JSON: {"chips": ["...", "...", "..."]}',
  ].join(" ");
}

/** The screen as a short brief: enough to be specific, small enough to be cheap. */
function brief(input: SuggestInput): string {
  const { screen, section, exchange } = input;
  const lines = [`Screen: ${section || "unknown section"}, kind ${screen.kind}`];
  if (screen.columns.length) lines.push(`Columns: ${screen.columns.join(", ")}`);
  if (screen.rows.length) {
    lines.push(`Rows: ${screen.rows.map((row) => row.label).slice(0, 5).join(" | ")}`);
  }
  if (screen.fields.length) {
    lines.push(
      `Fields: ${screen.fields
        .slice(0, 10)
        .map((field) => `${field.label}${field.required ? " (required)" : ""}${field.value ? ` = ${field.value.slice(0, 40)}` : ""}`)
        .join("; ")}`,
    );
  }
  if (screen.actions.length) {
    lines.push(`Buttons: ${screen.actions.map((action) => `${action.label} [${action.role}]`).join("; ")}`);
  }
  if (screen.messages.length) lines.push(`The app is showing: ${screen.messages.join("; ")}`);
  if (exchange.user) lines.push(`Visitor just said: ${exchange.user.slice(0, 200)}`);
  if (exchange.agent) lines.push(`Agent just answered: ${exchange.agent.slice(0, 300)}`);
  return lines.join("\n");
}

/** Keeps only lines the demo can stand behind: short, unique, non-destructive. */
export function cleanChips(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  // Destructive lines are wrong in every language, and the model writes chips in
  // the visitor's. Stems only: "entfernen", "löschen", "usuń", "удали". "cancell"
  // is Italian, never English "cancel", which is a legitimate line to offer.
  const banned =
    /\b(remove|delete|erase|wipe|lösch|entfern|supprim|effac|elimin|cancell|borr|suprim|verwijd|usu[nń]|skas)|(удал|сотр|уб[еа]р|убр)/i;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const text = item
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[-•*]\s*/, "")
      .replace(/\.$/, "");
    if (!text || text.length > 60 || banned.test(text)) continue;
    if (out.some((existing) => existing.toLowerCase() === text.toLowerCase())) continue;
    out.push(text);
    if (out.length === 3) break;
  }
  return out;
}

export async function suggestChips(
  input: SuggestInput,
  options: { apiKey: string; baseUrl: string; model: string },
): Promise<string[]> {
  // The provider now and then answers with an empty message; one retry is
  // cheaper than shipping no chips at all.
  // A failed call is worth the same retry as an empty answer: the chips are
  // best effort either way, and the page keeps the ones it had.
  const first = await ask(input, options).catch(() => []);
  if (first.length) return first;
  return ask(input, options).catch(() => []);
}

async function ask(
  input: SuggestInput,
  options: { apiKey: string; baseUrl: string; model: string },
): Promise<string[]> {
  const response = await fetch(`${options.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.apiKey}`,
      "content-type": "application/json",
      "x-title": "cedric-demo",
    },
    body: JSON.stringify({
      model: options.model,
      messages: [
        { role: "system", content: system(input.language) },
        { role: "user", content: brief(input) },
      ],
      temperature: 0.5,
      // Three short lines need no reasoning, and a thinking model spends a
      // second and a half on them before writing anything: measured 2.4 s with
      // it on, 0.7 s off. 300 tokens is still room for any thinking model.
      max_tokens: 300,
      response_format: { type: "json_object" },
      reasoning: { enabled: false },
    }),
    signal: AbortSignal.timeout(6_000),
  });

  if (!response.ok) throw new Error(`suggest request failed: ${response.status}`);

  const result = (await response.json()) as {
    choices?: { message?: { content?: unknown }; finish_reason?: string }[];
    usage?: unknown;
  };
  const choice = result.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    console.log(`suggest empty: ${choice?.finish_reason} ${JSON.stringify(result.usage).slice(0, 160)}`);
    return [];
  }
  const parsed: unknown = JSON.parse(content);
  const chips = parsed && typeof parsed === "object" ? (parsed as { chips?: unknown }).chips : undefined;
  const clean = cleanChips(chips);
  if (!clean.length) console.log(`suggest raw: ${JSON.stringify(content).slice(0, 300)}`);
  return clean;
}
