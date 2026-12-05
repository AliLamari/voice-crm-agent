import { describe, expect, test } from "bun:test";
import { cleanChips } from "../src/web/suggest";

/** A model answer is untrusted input: only lines the demo can stand behind keep. */
describe("cleanChips", () => {
  test("keeps the first three usable lines", () => {
    expect(cleanChips(["Open Contacts", "What is this page?", "Show recent activity", "One more"])).toEqual([
      "Open Contacts",
      "What is this page?",
      "Show recent activity",
    ]);
  });

  test("never offers deleting", () => {
    expect(
      cleanChips(["Remove this record", "Delete Anna", "Wipe the list", "Open Cases", "Erase the draft"]),
    ).toEqual(["Open Cases"]);
  });

  test("the removal stems of every offered language are banned", () => {
    expect(
      cleanChips([
        "Убери этот контакт",
        "Убрать запись",
        "Cancella il contatto",
        "Suprime el contacto",
        "Skasuj kontakt",
      ]),
    ).toEqual([]);
    // "Cancel the form" is a legitimate line: only the Italian double-l is banned.
    expect(cleanChips(["Cancel the form"])).toEqual(["Cancel the form"]);
  });

  test("never offers deleting in the visitor's language either", () => {
    expect(
      cleanChips(["Lösche den Kontakt", "Удали контакт", "Supprimer ce contact", "Elimina el contacto", "Öffne Fälle"]),
    ).toEqual(["Öffne Fälle"]);
  });

  test("trims, unbullets, drops the trailing period and empty lines", () => {
    expect(cleanChips(["  - Open   Contacts. ", "", "   ", "What is this page?"])).toEqual([
      "Open Contacts",
      "What is this page?",
    ]);
  });

  test("drops duplicates regardless of case", () => {
    expect(cleanChips(["Open Contacts", "open contacts", "Open Cases"])).toEqual(["Open Contacts", "Open Cases"]);
  });

  test("drops a line too long to sit in a chip", () => {
    const long = "Create a contact for a person with a very long name and several extra words";
    expect(cleanChips([long, "What is this page?"])).toEqual(["What is this page?"]);
  });

  test("anything that is not a list of strings yields nothing", () => {
    expect(cleanChips(undefined)).toEqual([]);
    expect(cleanChips("Open Contacts")).toEqual([]);
    expect(cleanChips([1, null, { text: "Open" }])).toEqual([]);
  });
});
