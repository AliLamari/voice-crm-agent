import { describe, expect, test } from "bun:test";

import { dialogRole } from "../src/web/screen";

/**
 * The prompt's answers are marked in the app's markup, not in its language:
 * "Yes" in English is "Ja" in German and "Да" in Russian, but the button is
 * `data-name="confirm"` in every one of them.
 */
describe("dialogRole", () => {
  test("the two answers carry their own role", () => {
    expect(dialogRole("confirm")).toBe("confirm");
    expect(dialogRole("cancel")).toBe("cancel");
  });

  test.each([["delete"], ["close"], [""], ["confirm-something"]])("%s is not an answer we know", (dataName) => {
    expect(dialogRole(dataName)).toBe("");
  });
});
