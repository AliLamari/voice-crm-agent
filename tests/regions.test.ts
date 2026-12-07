import { describe, expect, test } from "bun:test";

import { regionSelector } from "../src/web/act";

/** "This list" and "the toolbar" are areas, not handles: a visitor points at
 *  them, and the agent should be able to ring the same thing. */
describe("regionSelector", () => {
  test.each([
    ["list", ".list-container, .list"],
    ["Lists", ".list-container, .list"],
    ["the table", ".list-container, .list"],
    ["form", ".record"],
    ["the record", ".record"],
    ["toolbar", ".page-header .header-buttons"],
    ["buttons", ".page-header .header-buttons"],
    ["menu", "#navbar"],
    ["the sidebar", "#navbar"],
    ["search", ".search-container"],
    ["dashboard", ".dashboard"],
    ["folders", ".folders-container"],
  ])("%s rings %s", (name, selector) => {
    expect(regionSelector(name)).toBe(selector);
  });

  test.each([["calendar"], ["f2"], [""], ["header"]])("%s is not an area", (name) => {
    expect(regionSelector(name)).toBe("");
  });
});
