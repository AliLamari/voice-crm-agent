import { describe, expect, test } from "bun:test";

import {
  findGroup,
  groupFor,
  navLabels,
  parseSiteFile,
  parseSiteGroups,
  sectionsInGroup,
  type SiteMap,
} from "../src/web/site/map";

const sections: SiteMap = {
  Home: { label: "Home", route: "#" },
  Account: { label: "Accounts", route: "#Account" },
  Contact: { label: "Contacts", route: "#Contact" },
  Document: { label: "Documents", route: "#Document" },
  Product: { label: "Products", route: "#Product" },
  Quote: { label: "Quotes", route: "#Quote" },
  Admin: { label: "Administration", route: "#Admin" },
  Currency: { label: "Currency", route: "#Admin/currency" },
};

const raw = {
  sections: Object.fromEntries(Object.entries(sections)),
  groups: {
    CRM: { sections: ["Account", "Contact"] },
    Business: { sections: ["Document"] },
    "Sales & Purchases": { sections: ["Product", "Quote"], parent: "Business" },
    Ghost: { sections: ["Nope"] },
    Empty: { sections: [] },
    Orphan: { sections: ["Quote"], parent: "Missing" },
  },
};

describe("parseSiteGroups", () => {
  const groups = parseSiteGroups(raw, sections);

  test("keeps only groups that name a section the map has", () => {
    expect(Object.keys(groups)).toEqual(["CRM", "Business", "Sales & Purchases", "Orphan"]);
    expect(groups.Ghost).toBeUndefined();
    expect(groups.Empty).toBeUndefined();
  });

  test("an unknown parent is dropped, not invented", () => {
    expect(groups["Sales & Purchases"]?.parent).toBe("Business");
    expect(groups.Orphan?.parent).toBeUndefined();
  });

  test("a file without groups still parses", () => {
    expect(parseSiteGroups({ sections: raw.sections }, sections)).toEqual({});
    expect(parseSiteGroups(null, sections)).toEqual({});
  });

  test("parseSiteFile returns sections and groups together", () => {
    const file = parseSiteFile(raw);
    expect(file.sections.Contact?.label).toBe("Contacts");
    expect(file.groups.CRM?.sections).toEqual(["Account", "Contact"]);
  });
});

describe("findGroup", () => {
  const groups = parseSiteGroups(raw, sections);

  test("matches a heading however it is said", () => {
    expect(findGroup(groups, "CRM")?.label).toBe("CRM");
    expect(findGroup(groups, "crm")?.label).toBe("CRM");
    expect(findGroup(groups, "sales & purchases")?.label).toBe("Sales & Purchases");
    expect(findGroup(groups, "  Business  ")?.label).toBe("Business");
  });

  test("a plural heading still matches", () => {
    expect(findGroup(groups, "Crm")?.label).toBe("CRM");
  });

  test("an unknown heading is null", () => {
    expect(findGroup(groups, "Activities")).toBeNull();
    expect(findGroup(groups, "")).toBeNull();
    expect(findGroup(groups, "   ")).toBeNull();
  });
});

describe("sectionsInGroup", () => {
  const groups = parseSiteGroups(raw, sections);

  test("returns the sections under a heading, in menu order", () => {
    expect(sectionsInGroup(groups, sections, "CRM").map((section) => section.label)).toEqual(["Accounts", "Contacts"]);
    expect(sectionsInGroup(groups, sections, "Sales & Purchases").map((section) => section.label)).toEqual([
      "Products",
      "Quotes",
    ]);
  });

  test("an unknown heading has no sections", () => {
    expect(sectionsInGroup(groups, sections, "Missing")).toEqual([]);
  });
});

describe("groupFor", () => {
  const groups = parseSiteGroups(raw, sections);

  test("names the heading a section sits under", () => {
    expect(groupFor(groups, "Contact")).toBe("CRM");
    expect(groupFor(groups, "Product")).toBe("Sales & Purchases");
  });

  test("a section outside the menu has no heading", () => {
    expect(groupFor(groups, "Home")).toBeNull();
    expect(groupFor(groups, "Currency")).toBeNull();
  });
});

describe("navLabels", () => {
  const groups = parseSiteGroups(raw, sections);

  test("lists menu sections and headings, never the administration pages", () => {
    expect(navLabels(sections, groups)).toEqual([
      "Accounts",
      "Administration",
      "Business",
      "CRM",
      "Contacts",
      "Documents",
      "Home",
      "Orphan",
      "Products",
      "Quotes",
      "Sales & Purchases",
    ]);
    expect(navLabels(sections, groups)).not.toContain("Currency");
  });
});
