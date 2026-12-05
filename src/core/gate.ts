/**
 * The confirmation gate is code, not a prompt: a save is allowed only when the
 * user said yes to the draft that is on screen right now. Any change to the
 * draft bumps the revision and drops the confirmation, so "yes" can never
 * authorise a value the user has not seen.
 */

/** Words that read as approval on their own. */
const YES = /^(?:yes|yeah|yep|yup|ok|okay|sure|go ahead|do it|save(?: it)?|confirm|please do)\b/i;

/** Anything that turns an approval into a correction or a refusal. */
const NOT_APPROVAL = /\b(?:no|not|don'?t|wait|stop|cancel|but|change|instead|hold on|actually)\b/i;

/** True only for an unambiguous approval. Tested as a table in tests/gate.test.ts. */
export const isYes = (text: string): boolean => {
  const clean = text.trim();
  return YES.test(clean) && !NOT_APPROVAL.test(clean);
};

/** A refusal or an interruption; used to withdraw an earlier, unused approval. */
export const isNo = (text: string): boolean => /\b(?:no|cancel|stop|wait|don'?t|not yet|hold on)\b/i.test(text);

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
