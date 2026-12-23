import { describe, it, expect } from "vitest";
import { parseLayoutItems, tabsMacro, columnsMacro, tabsEnterTarget, setActiveTabIndex } from "./layout-directives";
import { asMacroSource } from "./registry";

describe("parseLayoutItems", () => {
  it("splits the inner items by name and keeps content", () => {
    const items = parseLayoutItems(":::column\nA text\n:::\n:::column\nB text\n:::", "column");
    expect(items).toHaveLength(2);
    expect(items[0]!.content).toBe("A text");
    expect(items[1]!.content).toBe("B text");
  });

  it("does not close an item early at a nested directive", () => {
    const body = ":::column\n:::note\nhi\n:::\nafter\n:::"; // a column containing a callout, then more text
    const items = parseLayoutItems(body, "column");
    expect(items).toHaveLength(1);
    expect(items[0]!.content).toContain(":::note");
    expect(items[0]!.content).toContain("after"); // not cut off by the inner close
  });

  it("captures the optional [label]", () => {
    expect(parseLayoutItems(":::tab[First]\nx\n:::", "tab")[0]!.label).toBe("First");
  });

  it("ignores top-level lines that aren't the named item", () => {
    expect(parseLayoutItems("stray\n:::column\nx\n:::", "column")).toHaveLength(1);
  });
});

// Readers without tab or column widgets (plain HTML, static export) still get all the content.
describe("layout directive htmlRender degradation", () => {
  it("renders each tab as a visible heading followed by its body", () => {
    const out = tabsMacro.htmlRender(":::tab[Setup]\nstep one\n:::\n:::tab[Usage]\nrun it\n:::").toString();
    // Each tab's label becomes an <h3> heading.
    expect(out).toContain("<h3 class=\"tab-label\">Setup</h3>");
    expect(out).toContain("<h3 class=\"tab-label\">Usage</h3>");
    expect(out).toContain("step one"); // body content preserved
    expect(out).toContain("run it");
    expect(out).not.toContain("data-label");
  });

  it("gives an unlabeled tab a numbered heading", () => {
    const out = tabsMacro.htmlRender(":::tab\na\n:::\n:::tab\nb\n:::").toString();
    expect(out).toContain("<h3 class=\"tab-label\">Tab 1</h3>");
    expect(out).toContain("<h3 class=\"tab-label\">Tab 2</h3>");
  });

  it("renders every column's content in order", () => {
    const out = columnsMacro.htmlRender(":::column\nleft\n:::\n:::column\nright\n:::").toString();
    // Columns stack in plain HTML, but every column's content is present and ordered.
    expect(out.indexOf("left")).toBeGreaterThanOrEqual(0);
    expect(out.indexOf("right")).toBeGreaterThan(out.indexOf("left"));
  });

  it("escapes tab labels", () => {
    const out = tabsMacro.htmlRender(":::tab[<img src=x onerror=alert(1)>]\nx\n:::").toString();
    expect(out).not.toContain("<img src=x"); // escaped, so no live markup
    expect(out).toContain("&lt;img"); // present as escaped text
  });
});

// A container declares where Ctrl+Enter lands (the `enter` contract). Offsets are relative to the
// macro's source. These check the ranges are exactly the slot bodies.
describe("container enter targets", () => {
  const COLUMNS = "::::columns\n:::column\nfirst body\n:::\n:::column\nsecond body\n:::\n::::";
  const TABS = "::::tabs\n:::tab[One]\ntab one body\n:::\n:::tab[Two]\ntab two body\n:::\n::::";

  it("enters the first column, with the range covering exactly its body", () => {
    const t = columnsMacro.enter!(asMacroSource(COLUMNS))!;
    expect(t).not.toBeNull();
    expect(COLUMNS.slice(t.from, t.to)).toBe("first body");
  });

  it("enters the first tab when none has been activated", () => {
    const t = tabsMacro.enter!(asMacroSource(TABS))!;
    expect(TABS.slice(t.from, t.to)).toBe("tab one body");
  });

  it("enters the tab the user is on", () => {
    const base = 4242;
    setActiveTabIndex(base, 1);
    const t = tabsEnterTarget(TABS, base)!;
    expect(TABS.slice(t.from, t.to), "the second tab, which is on screen").toBe("tab two body");
  });

  it("clamps an out-of-range remembered tab", () => {
    const base = 4243;
    setActiveTabIndex(base, 99); // e.g. tabs were deleted since
    const t = tabsEnterTarget(TABS, base)!;
    expect(TABS.slice(t.from, t.to)).toBe("tab two body");
  });

  it("has no entry for a container without slots", () => {
    expect(columnsMacro.enter!(asMacroSource("::::columns\n::::"))).toBeNull();
  });
});
