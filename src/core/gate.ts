/**
 * The confirmation gate is code, not a prompt: a save is allowed only when the
 * user said yes to the draft that is on screen right now. Any change to the
 * draft bumps the revision and drops the confirmation, so "yes" can never
 * authorise a value the user has not seen.
 */

/**
 * Approval in the eight languages the demo offers. Matching is by whole words
 * of the normalized text, because a word boundary in JavaScript is ASCII-only:
 * "\bда" never matches, and a Russian "да" was silently not a yes.
 */
const YES_FIRST = new Set([
  // en
  "yes", "yeah", "yep", "yup", "ok", "okay", "sure", "go", "do", "save", "confirm", "please",
  // de
  "ja", "gerne", "speichern", "speichere", "gut",
  // fr
  "oui", "accord", "enregistre", "enregistrez", "valide",
  // es
  "si", "vale", "guarda", "guardar", "confirmo",
  // it
  "si", "va", "bene", "salva", "salvare", "confermo",
  // nl
  "ja", "oke", "opslaan", "akkoord",
  // pl
  "tak", "dobrze", "zapisz", "zapisz",
  // ru
  "да", "давай", "хорошо", "ок", "окей", "ладно", "сохрани", "сохраните", "сохраняй", "подтверждаю",
  // The recognizer sometimes answers a short Russian "да" in Latin letters.
  "da",
]);

/**
 * An explicit order to save, wherever it sits in the sentence. "Ну и сохрани
 * потом" was not an approval because "ну" came first, and the visitor was asked
 * for a yes they had already given. Only the save words count — "включи" while a
 * draft is open is still not a save.
 */
const SAVE_ORDER = new Set([
  "save", "speichern", "speichere", "enregistre", "enregistrez", "guarda", "guardar",
  "salva", "salvare", "opslaan", "zapisz", "сохрани", "сохраните", "сохраняй",
]);

export const isSaveOrder = (text: string): boolean => {
  const tokens = words(text);
  if (!tokens.some((token) => SAVE_ORDER.has(token))) return false;
  return !tokens.some((token) => CANCELS.has(token) || token.startsWith("отмен"));
};

/** "go ahead", "do it", "save it": the first words still read as approval. */
const YES_PHRASE = /^(?:go ahead|do it|save it|please do)\b/;

/** Anything anywhere that turns an approval into a correction or a refusal. */
const BLOCKING = new Set([
  "no", "not", "dont", "wait", "stop", "cancel", "but", "change", "instead", "hold", "actually",
  "nein", "nicht", "aber", "warten", "andern", "stopp",
  "non", "pas", "mais", "attendez", "annule", "arrete",
  "pero", "cambia", "espera", "cancela", "para",
  "ma", "cambia", "aspetta", "annulla", "fermo",
  "niet", "maar", "wacht", "wijzig", "stop",
  "nie", "ale", "zmien", "poczekaj", "anuluj",
  "не", "нет", "но", "измени", "поменяй", "подожди", "отмен", "стоп",
]);

/**
 * Edit verbs are not negations. "Измени телефон и сохрани" changes a field and
 * orders the save in one sentence; treating "change" as a refusal here made the
 * agent ask for a yes the visitor had already given, twice.
 */
const EDIT_VERB = new Set(["change", "andern", "cambia", "corrige", "wijzig", "zmien", "измени", "поменяй"]);

/** Words that cancel an order to save: anything but an edit. */
const CANCELS = new Set([...BLOCKING].filter((word) => !EDIT_VERB.has(word)));


const words = (text: string): string[] =>
  text
    .toLowerCase()
    // "don't" must stay one word, or the apostrophe turns a refusal into "don"
    // and "t" and the refusal is missed.
    .replace(/['\u2019\u2018]/g, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);

/** True only for an unambiguous approval. Tested as a table in tests/gate.test.ts. */
export const isYes = (text: string): boolean => {
  const tokens = words(text);
  if (!tokens.length) return false;
  const first = tokens[0]!;
  const approves = YES_FIRST.has(first) || YES_PHRASE.test(tokens.join(" "));
  if (!approves) return false;
  return !tokens.some((token) => BLOCKING.has(token) || token.startsWith("отмен"));
};

/** A refusal or an interruption; used to withdraw an earlier, unused approval. */
export const isNo = (text: string): boolean => {
  const tokens = words(text);
  return tokens.some(
    (token) =>
      ["no", "cancel", "stop", "wait", "dont", "hold", "nein", "stopp", "pas", "non", "annule", "para",
       "cancela", "niet", "nie", "anuluj", "нет", "не", "подожди", "стоп"].includes(token) ||
      token.startsWith("отмен"),
  );
};

export type GateState = {
  open: boolean;
  revision: number;
  confirmedRevision: number | null;
  /** The CRM asked "a similar contact exists": a separate decision, separate yes. */
  duplicatePrompt: boolean;
  duplicateOk: boolean;
  fields: Record<string, string>;
  savedId: string | null;
  /** Where the CRM opened the saved record; verification reloads this. */
  savedUrl: string | null;
};

/** Owns the draft's revision and the approval bound to it. */
export class DraftGate {
  /** The record the user said yes to deleting, and when; it expires. */
  private deleteTarget: { id: string; at: number } | null = null;

  private state: GateState = {
    open: false,
    revision: 0,
    confirmedRevision: null,
    duplicatePrompt: false,
    duplicateOk: false,
    fields: {},
    savedId: null,
    savedUrl: null,
  };

  /** A fresh create form: empty draft, nothing confirmed. */
  startDraft(): void {
    this.deleteTarget = null;
    this.state = {
      open: true,
      revision: 0,
      confirmedRevision: null,
      duplicatePrompt: false,
      duplicateOk: false,
      fields: {},
      savedId: null,
      savedUrl: null,
    };
  }

  /** A yes while a record is open authorises deleting that record, briefly. */
  armDelete(id: string): void {
    this.deleteTarget = { id, at: Date.now() };
  }

  /** Deleting needs a yes for this exact record, given moments ago. */
  canDelete(id: string): boolean {
    return Boolean(this.deleteTarget && this.deleteTarget.id === id && Date.now() - this.deleteTarget.at < 120_000);
  }

  clearDelete(): void {
    this.deleteTarget = null;
  }

  /** One field changed, so the draft is a new revision and the yes is void. */
  set(field: string, value: string): void {
    this.state.fields = { ...this.state.fields, [field]: value };
    this.state.revision += 1;
    this.state.confirmedRevision = null;
    // A duplicate consent was given for the values the CRM compared; a change
    // makes it a different question.
    this.state.duplicatePrompt = false;
    this.state.duplicateOk = false;
  }

  /**
   * The user said yes. While a duplicate prompt is open the yes answers that
   * prompt, not the save: they were asked two different questions.
   */
  confirm(): void {
    if (!this.state.open) return;
    if (this.state.duplicatePrompt) this.state.duplicateOk = true;
    else this.state.confirmedRevision = this.state.revision;
  }

  /** The CRM refused the save with "a similar contact may already exist". */
  markDuplicate(): void {
    this.state.duplicatePrompt = true;
    this.state.duplicateOk = false;
    this.state.confirmedRevision = null;
  }

  /** The user closed the duplicate prompt without agreeing: back to the draft. */
  dismissDuplicate(): void {
    this.state.duplicatePrompt = false;
    this.state.duplicateOk = false;
    this.state.confirmedRevision = null;
  }

  withdraw(): void {
    this.state.confirmedRevision = null;
    this.state.duplicateOk = false;
  }

  /** The CRM accepted the draft; the values stay for the verification step. */
  saved(id: string, url = ""): void {
    this.deleteTarget = null;
    this.state.open = false;
    this.state.confirmedRevision = null;
    this.state.duplicatePrompt = false;
    this.state.duplicateOk = false;
    this.state.savedId = id;
    this.state.savedUrl = url;
  }

  /**
   * A form that is not a record applied its change in place. There is no record
   * to reopen, but the page is still worth reading back, so its address stays.
   */
  applied(url: string): void {
    // The values stay: a page that saves in place is read back against them.
    this.deleteTarget = null;
    this.state.open = false;
    this.state.confirmedRevision = null;
    this.state.duplicatePrompt = false;
    this.state.duplicateOk = false;
    this.state.savedId = null;
    this.state.savedUrl = url;
  }

  /** The form is gone without saving. */
  close(): void {
    this.deleteTarget = null;
    this.state = {
      open: false,
      revision: 0,
      confirmedRevision: null,
      duplicatePrompt: false,
      duplicateOk: false,
      fields: {},
      savedId: null,
      savedUrl: null,
    };
  }

  get open(): boolean {
    return this.state.open;
  }

  canSave(): boolean {
    return this.state.open && this.state.confirmedRevision !== null && this.state.confirmedRevision === this.state.revision;
  }

  canConfirmDuplicate(): boolean {
    return this.state.open && this.state.duplicatePrompt && this.state.duplicateOk;
  }

  snapshot(): GateState {
    return { ...this.state, fields: { ...this.state.fields } };
  }

  get fields(): Record<string, string> {
    return { ...this.state.fields };
  }

  get duplicateOpen(): boolean {
    return this.state.duplicatePrompt;
  }

  get savedId(): string | null {
    return this.state.savedId;
  }

  get savedUrl(): string | null {
    return this.state.savedUrl;
  }
}
