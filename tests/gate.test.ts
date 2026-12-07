import { describe, expect, test } from "bun:test";

import { DraftGate, isNo, isSaveOrder, isYes } from "../src/core/gate";

describe("isYes", () => {
  const cases: [string, boolean][] = [
    ["yes", true],
    ["Yes, save it.", true],
    ["okay", true],
    ["sure", true],
    ["go ahead", true],
    ["please do", true],
    ["yes please", true],
    ["no", false],
    ["not yet", false],
    ["wait a second", false],
    ["stop", false],
    ["cancel", false],
    ["yes, but change the email", false],
    ["yes, actually make it Anna", false],
    ["yes and use a different email", true],
    ["mhm", false],
    ["", false],
    // The demo is offered in eight languages; a yes is a yes in each of them.
    ["да", true],
    ["Да, сохрани", true],
    ["Хорошо, давай, сохрани.", true],
    ["Сохрани", true],
    ["ja", true],
    ["Ja, speichern", true],
    ["oui", true],
    ["Oui, enregistre", true],
    ["sí", true],
    ["sì", true],
    ["tak", true],
    ["Oke, opslaan", true],
    ["нет", false],
    ["Не сохраняй", false],
    ["nein", false],
    ["non", false],
    ["niet", false],
    ["nie", false],
    ["Da.", true],
    ["Да, но измени email", false],
    ["да, нет", false],
  ];

  for (const [text, expected] of cases) {
    test(JSON.stringify(text), () => expect(isYes(text)).toBe(expected));
  }
});

describe("isNo", () => {
  const cases: [string, boolean][] = [
    ["no", true],
    ["No, thanks", true],
    ["cancel", true],
    ["stop", true],
    ["wait, his last name is Müller", true],
    ["don't save it", true],
    ["yes", false],
    ["create a contact for John", false],
    ["нет", true],
    ["Не сохраняй", true],
    ["nein", true],
    ["non", true],
    ["niet", true],
    ["да", false],
  ];

  for (const [text, expected] of cases) {
    test(JSON.stringify(text), () => expect(isNo(text)).toBe(expected));
  }
});

describe("DraftGate", () => {
  test("a fresh draft cannot be saved", () => {
    const gate = new DraftGate();
    gate.startDraft();
    expect(gate.canSave()).toBe(false);
  });

  test("confirmation binds to the revision it was given for", () => {
    const gate = new DraftGate();
    gate.startDraft();
    gate.set("firstName", "John");
    gate.confirm();
    expect(gate.canSave()).toBe(true);
  });

  test("changing a field after yes withdraws the yes", () => {
    const gate = new DraftGate();
    gate.startDraft();
    gate.set("firstName", "John");
    gate.confirm();
    gate.set("lastName", "Müller");
    expect(gate.canSave()).toBe(false);
    expect(gate.snapshot().confirmedRevision).toBeNull();
  });

  test("withdrawing and re-confirming works on the same revision", () => {
    const gate = new DraftGate();
    gate.startDraft();
    gate.set("lastName", "Müller");
    gate.confirm();
    gate.withdraw();
    expect(gate.canSave()).toBe(false);
    gate.confirm();
    expect(gate.canSave()).toBe(true);
  });

  test("deleting needs a yes for that exact record, and nothing else", () => {
    const gate = new DraftGate();
    gate.armDelete("rec-1");

    expect(gate.canDelete("rec-1")).toBe(true);
    expect(gate.canDelete("rec-2")).toBe(false);

    gate.clearDelete();
    expect(gate.canDelete("rec-1")).toBe(false);

    gate.armDelete("rec-1");
    gate.close();
    expect(gate.canDelete("rec-1")).toBe(false);
  });

  test("saving closes the draft but keeps the values for verification", () => {
    const gate = new DraftGate();
    gate.startDraft();
    gate.set("lastName", "Müller");
    gate.confirm();
    gate.saved("record-1");
    expect(gate.canSave()).toBe(false);
    expect(gate.savedId).toBe("record-1");
    expect(gate.fields.lastName).toBe("Müller");
  });

  test("a save in place keeps its values and leaves no record to reopen", () => {
    const gate = new DraftGate();
    gate.startDraft();
    gate.set("theme", "Dark");
    gate.applied("https://demo/#Preferences");
    expect(gate.canSave()).toBe(false);
    expect(gate.savedId).toBeNull();
    expect(gate.savedUrl).toBe("https://demo/#Preferences");
    expect(gate.fields.theme).toBe("Dark");
  });

  test("a duplicate prompt needs its own yes", () => {
    const gate = new DraftGate();
    gate.startDraft();
    gate.set("lastName", "Müller");
    gate.confirm();
    gate.markDuplicate();
    expect(gate.canSave()).toBe(false);
    expect(gate.canConfirmDuplicate()).toBe(false);
    gate.confirm();
    expect(gate.canConfirmDuplicate()).toBe(true);
    expect(gate.canSave()).toBe(false);
  });

  test("confirmDuplicate is refused when no prompt is open", () => {
    const gate = new DraftGate();
    gate.startDraft();
    gate.set("lastName", "Müller");
    gate.confirm();
    expect(gate.canConfirmDuplicate()).toBe(false);
  });

  test("a different draft cannot inherit the duplicate consent", () => {
    const gate = new DraftGate();
    gate.startDraft();
    gate.set("lastName", "Müller");
    gate.confirm();
    gate.markDuplicate();
    gate.confirm();
    gate.set("firstName", "Johann");
    expect(gate.canConfirmDuplicate()).toBe(false);
    expect(gate.canSave()).toBe(false);
  });

  test("closing forgets everything", () => {
    const gate = new DraftGate();
    gate.startDraft();
    gate.set("lastName", "Müller");
    gate.confirm();
    gate.close();
    expect(gate.canSave()).toBe(false);
    expect(gate.savedId).toBeNull();
    expect(gate.fields).toEqual({});
  });
});

describe("isSaveOrder", () => {
  test.each([
    // A save word anywhere, as long as nothing cancels it.
    ["ну и сохрани потом", true],
    ["сохрани", true],
    ["save it please", true],
    ["да, сохраните", true],
    // Not a save, even with a draft open.
    ["включи", false],
    ["покажи, что получилось", false],
    ["не сохраняй", false],
    ["нет, сохрани", false],
    // A change and a save in one sentence is one instruction, not a correction.
    ["измени телефон на +499876543210 и сохрани", true],
    ["change the phone and save", true],
    ["отмени", false],
  ])("%s → %s", (text, expected) => {
    expect(isSaveOrder(text)).toBe(expected);
  });

  test("a first-word yes is not the same thing", () => {
    expect(isYes("ну и сохрани потом")).toBe(false);
    expect(isYes("сохрани")).toBe(true);
  });
});
