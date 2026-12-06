import type { Page } from "playwright";

/**
 * The app's own menu, read once from the live DOM. It yields the sections the
 * visitor can reach plus the headings they sit under: a heading is not a page
 * (`Activities` has no route), so it lives in the map as knowledge, never as a
 * section the demo could open.
 */

export type NavSection = { label: string; route: string };
export type NavGroup = { label: string; sections: string[]; parent?: string };
export type Navigation = { sections: NavSection[]; groups: Record<string, NavGroup> };

export async function readNavigation(page: Page): Promise<Navigation> {
  const read = await page.evaluate(() => {
    const textOf = (element: Element | null | undefined) =>
      (element?.textContent ?? "").replace(/\s+/g, " ").trim();
    const sections: { label: string; route: string }[] = [];
    const groups: Record<string, { sections: string[]; parent?: string }> = {};
    const seen = new Set<string>();
    const keyOf = (route: string) => (route === "#" ? "Home" : route.slice(1));

    const keep = (label: string, route: string, group: string | null, sub: string | null) => {
      // Dropdown parents and the user menu have no "#Scope" page of their own.
      if (!label || !/^#[A-Za-z][A-Za-z0-9]*$/.test(route) || seen.has(route)) return;
      seen.add(route);
      sections.push({ label, route });
      const heading = sub ?? group;
      if (!heading) return;
      const entry = (groups[heading] ??= { sections: [] });
      entry.sections.push(keyOf(route));
      if (sub && group) groups[sub]!.parent = group;
    };

    // A menu list is divider / item / subgroup, in DOM order. Walking it in one
    // pass keeps the titles attached to the items they actually cover.
    const walk = (list: Element, group: string | null, sub: string | null) => {
      for (const item of [...list.children]) {
        const classes = item.getAttribute("class") ?? "";
        if (classes.includes("tab-divider")) {
          // An untitled divider starts an unnamed block: its items belong to no
          // heading, which is the truth about them.
          group = textOf(item.querySelector(".label-text"));
          sub = null;
          continue;
        }
        if (classes.includes("tab-group")) {
          const name = textOf(item.querySelector(":scope > a .full-label"));
          const inner = item.querySelector(":scope > ul");
          if (name && inner) walk(inner, group, name);
          continue;
        }
        const anchor = item.querySelector(":scope > a[href^='#']");
        if (!anchor) continue;
        keep(textOf(anchor.querySelector(".full-label") ?? anchor), anchor.getAttribute("href") ?? "", group, sub);
      }
    };

    const tabs = document.querySelector("#navbar ul.nav.navbar-nav.tabs");
    if (tabs) walk(tabs, null, null);
    // Everything behind "More" is the same kind of list, but its own headings
    // start from scratch: they are not children of the last visible group.
    const more = document.querySelector("#navbar li.dropdown.more > ul");
    if (more) walk(more, null, null);

    return { sections, groups };
  });

  // The dashboard is the map's starting point even when its tab is hidden.
  if (!read.sections.some((section) => section.route === "#")) {
    read.sections.unshift({ label: "Home", route: "#" });
  }
  // The headings carry no label of their own once keyed, so key them by name.
  const groups: Record<string, NavGroup> = {};
  for (const [label, group] of Object.entries(read.groups)) {
    groups[label] = { label, sections: group.sections, ...(group.parent ? { parent: group.parent } : {}) };
  }
  return { sections: read.sections, groups };
}
