import { describe, it, expect } from "vitest";
import { filterSpaceOptions, type SpaceOption } from "./space-filter";

// Filtering the target spaces on the API key form, and what the form submits afterwards.
const SPACES: SpaceOption[] = [
  { id: "eng", name: "Engineering" },
  { id: "mkt", name: "Marketing" },
  { id: "ops", name: "Operations" },
  { id: "hr", name: "人事" },
];

describe("the filter narrows what is shown, never what is chosen", () => {
  it("a ticked space stays visible even when it stops matching", () => {
    // Filtering to "mark" must not hide the ticked Engineering while it is still submitted.
    const shown = filterSpaceOptions(SPACES, "mark", [{ id: "eng", name: "Engineering" }]);
    expect(shown.map((s) => s.id), "the ticked space was filtered out of its own form").toContain("eng");
    expect(shown.map((s) => s.id)).toContain("mkt");
    expect(shown.map((s) => s.id), "…without dragging in everything else").not.toContain("ops");
  });

  it("nothing chosen means the filter is free to hide anything", () => {
    expect(filterSpaceOptions(SPACES, "mark", []).map((s) => s.id)).toEqual(["mkt"]);
  });

  it("matches the name case-insensitively", () => {
    // The id is a slug the user never sees, so it is not matched.
    expect(filterSpaceOptions(SPACES, "ENGIN", []).map((s) => s.id)).toEqual(["eng"]);
    expect(filterSpaceOptions(SPACES, "人事", []).map((s) => s.id)).toEqual(["hr"]);
    expect(filterSpaceOptions(SPACES, "eng", []).map((s) => s.id), "matched the slug, not the name")
      .toEqual(["eng"]); // "Engineering" contains "eng", the name match
  });

  it("an empty or whitespace query is no filter, not a filter that matches nothing", () => {
    expect(filterSpaceOptions(SPACES, "", [])).toHaveLength(SPACES.length);
    expect(filterSpaceOptions(SPACES, "   ", []), "a stray space emptied the list").toHaveLength(SPACES.length);
  });

  it("a query that matches nothing yields nothing", () => {
    // No numeric hidden count. The "more" line is driven by the server's hasMore.
    expect(filterSpaceOptions(SPACES, "zzz", [])).toEqual([]);
  });

  it("filters large lists and keeps picks", () => {
    // The box (`ListBox`) scrolls without growing, which is checked on screen. Here: filtering is
    // O(n) and picks survive it.
    const many: SpaceOption[] = Array.from({ length: 400 }, (_, i) => ({ id: `s${i}`, name: `Space ${i}` }));
    const picked = [{ id: "s399", name: "Space 399" }];
    const shown = filterSpaceOptions(many, "Space 1", picked);
    expect(shown.map((s) => s.id), "the pick survived a 400-space list").toContain("s399");
    expect(shown.length, "…and the filter still did its job").toBeLessThan(many.length);
  });
});

describe("picked options survive a server-filtered page that lacks them", () => {
  it("prepends a picked space missing from the list, with its name", () => {

    const serverPage: SpaceOption[] = [{ id: "mkt", name: "Marketing" }];
    const shown = filterSpaceOptions(serverPage, "mark", [{ id: "eng", name: "Engineering" }]);
    expect(shown.map((s) => s.id)).toEqual(["eng", "mkt"]);
    expect(shown[0]!.name, "the missing pick kept its own name: the pick carries the option").toBe("Engineering");
  });

  it("a picked space already present is not duplicated", () => {
    const shown = filterSpaceOptions(SPACES, "", [{ id: "eng", name: "Engineering" }]);
    expect(shown.filter((s) => s.id === "eng")).toHaveLength(1);
  });
});
