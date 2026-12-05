import { describe, expect, test } from "bun:test";

import {
  findSection,
  parseSiteMap,
  resolveSection,
  searchSections,
  sectionForRoute,
  sectionLabels,
  type SiteMap,
} from "../src/web/site/map";

const map: SiteMap = {
  Home: { label: "Home", route: "#", what: "The dashboard." },
  Contact: { label: "Contacts", route: "#Contact", what: "People." },
  Opportunity: { label: "Opportunities", route: "#Opportunity", what: "Deals." },
  KnowledgeBaseArticle: { label: "Knowledge Base", route: "#KnowledgeBaseArticle", what: "Help pages." },
};

describe("findSection", () => {
  test("matches a label in any case", () => {
    expect(findSection(map, "Contacts")?.key).toBe("Contact");
    expect(findSection(map, "contacts")?.key).toBe("Contact");
    expect(findSection(map, "CONTACT")?.key).toBe("Contact");
  });

  test("matches a plural or singular form", () => {
    expect(findSection(map, "opportunity")?.key).toBe("Opportunity");
    expect(findSection(map, "Knowledge Bases")?.key).toBe("KnowledgeBaseArticle");
  });

  test("matches the home page", () => {
    expect(findSection(map, "home")?.key).toBe("Home");
  });

  test("returns null for something the app does not have", () => {
    expect(findSection(map, "invoices")).toBeNull();
    expect(findSection(map, "   ")).toBeNull();
  });

  test("a section list is unique and sorted", () => {
    expect(sectionLabels(map)).toEqual(["Contacts", "Home", "Knowledge Base", "Opportunities"]);
  });
});

describe("resolveSection", () => {
  test("a label still wins", () => {
    expect(resolveSection(map, "Contacts")?.key).toBe("Contact");
  });

  test("how people actually speak is matched by its words", () => {
    expect(resolveSection(map, "the contacts page")?.key).toBe("Contact");
    expect(resolveSection(map, "sales deals")?.key).toBe("Opportunity");
  });

  test("two equally close sections are a question, not a guess", () => {
    expect(resolveSection(map, "people deals")).toBeNull();
  });

  test("nothing known is null", () => {
    expect(resolveSection(map, "payroll")).toBeNull();
  });
});

describe("parseSiteMap", () => {
  test("keeps sections that have a route and a label", () => {
    const parsed = parseSiteMap({
      sections: { Contact: { label: "Contacts", route: "#Contact" }, Broken: { label: "x" } },
    });
    expect(Object.keys(parsed)).toEqual(["Contact"]);
  });

  test("refuses a file with no sections", () => {
    expect(() => parseSiteMap({})).toThrow("no sections");
    expect(() => parseSiteMap({ sections: {} })).toThrow("empty");
  });
});

describe("sectionForRoute", () => {
  test("a record view belongs to its section", () => {
    expect(sectionForRoute(map, "#Contact")?.key).toBe("Contact");
    expect(sectionForRoute(map, "#Contact/view/fb28")?.key).toBe("Contact");
  });

  test("the root route is the home dashboard", () => {
    expect(sectionForRoute(map, "#")?.key).toBe("Home");
    expect(sectionForRoute(map, "")?.key).toBe("Home");
  });

  test("an unknown route is null, not a guess", () => {
    expect(sectionForRoute(map, "#Payroll")).toBeNull();
  });
});

describe("searchSections", () => {
  const catalogue: SiteMap = {
    Invoice: { label: "Invoices", route: "#Invoice", what: "Lists invoices with grand totals." },
    Opportunity: { label: "Opportunities", route: "#Opportunity", what: "Lists sales deals and stages." },
    Contact: { label: "Contacts", route: "#Contact", what: "People and their email." },
  };

  test("finds a section by its label", () => {
    expect(searchSections(catalogue, "invoices")[0]?.key).toBe("Invoice");
  });

  test("finds a section by words in its description", () => {
    expect(searchSections(catalogue, "sales deals")[0]?.key).toBe("Opportunity");
  });

  test("ranks the closest first and honours the limit", () => {
    const found = searchSections(catalogue, "people email invoices", 2);
    expect(found).toHaveLength(2);
    expect(found.map((entry) => entry.key)).toContain("Contact");
  });

  test("nothing matching is an empty list, not a guess", () => {
    expect(searchSections(catalogue, "payroll")).toEqual([]);
    expect(searchSections(catalogue, "  ")).toEqual([]);
  });
});
