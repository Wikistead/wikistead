// resolveSidebarSpace: one case per branch of the decision table.
import { describe, it, expect } from "vitest";
import { resolveSidebarSpace, type SidebarSpaceInput } from "./resolve-sidebar-space";

const base: SidebarSpaceInput = {
  activeSpaceId: null,
  pageId: null,
  pageQuery: { status: "pending" },
  spaces: [],
  resolvedActive: undefined,
};

describe("resolves the sidebar space with a page open and no stored preference", () => {
  it("is pending while the page's own space has not resolved", () => {
    expect(
      resolveSidebarSpace({ ...base, pageId: "p1", pageQuery: { status: "pending" } }),
    ).toEqual({ kind: "pending" });
  });

  it("derives the page's own space on success, never spaces[0]", () => {
    expect(
      resolveSidebarSpace({
        ...base,
        pageId: "p1",
        pageQuery: { status: "success", spaceId: "space-page" },
        spaces: [{ id: "space-other" }],
      }),
    ).toEqual({ kind: "space", id: "space-page" });
  });

  it("falls back to the ordinary spaces[0] guess when not found or not viewable", () => {
    expect(
      resolveSidebarSpace({ ...base, pageId: "p1", pageQuery: { status: "error" }, spaces: [{ id: "space-a" }] }),
    ).toEqual({ kind: "space", id: "space-a" });
  });

  // `PageMeta.spaceId` is required, so this should not happen, but it must not stay pending forever.
  it("success with no spaceId falls back like an error instead of staying pending", () => {
    expect(
      resolveSidebarSpace({
        ...base,
        pageId: "p1",
        pageQuery: { status: "success", spaceId: undefined },
        spaces: [{ id: "space-a" }],
      }),
    ).toEqual({ kind: "space", id: "space-a" });
  });

  it("resolves to none on an error with no spaces at all", () => {
    expect(resolveSidebarSpace({ ...base, pageId: "p1", pageQuery: { status: "error" }, spaces: [] }))
      .toEqual({ kind: "none" });
  });
});

describe("resolves the sidebar space through the stored-preference paths", () => {
  // Without a page, or with a stored preference, the stored-preference rules apply.
  const oldCurrent = (input: {
    activeSpaceId: string | null | undefined;
    spaces: { id: string }[];
    resolvedActive: Record<string, unknown | null> | undefined;
  }): string | undefined => {
    if (!input.activeSpaceId) return input.spaces[0]?.id;
    if (input.resolvedActive === undefined) return input.activeSpaceId;
    return input.resolvedActive[input.activeSpaceId] != null ? input.activeSpaceId : input.spaces[0]?.id;
  };

  const cases: Array<{
    name: string;
    activeSpaceId: string | null;
    pageId: string | null;
    spaces: { id: string }[];
    resolvedActive: Record<string, unknown | null> | undefined;
  }> = [
    { name: "no stored id, no pageId, no spaces", activeSpaceId: null, pageId: null, spaces: [], resolvedActive: undefined },
    { name: "no stored id, no pageId, one space", activeSpaceId: null, pageId: null, spaces: [{ id: "s1" }], resolvedActive: undefined },
    { name: "stored id, resolver still in flight (trusted while booting)", activeSpaceId: "s1", pageId: null, spaces: [], resolvedActive: undefined },
    { name: "stored id, resolver confirms it exists", activeSpaceId: "s1", pageId: null, spaces: [{ id: "s1" }, { id: "s2" }], resolvedActive: { s1: { id: "s1" } } },
    { name: "stored id, resolver definitively invalidates it", activeSpaceId: "s1", pageId: null, spaces: [{ id: "s2" }], resolvedActive: { s1: null } },
    { name: "stored id and pageId: the stored id wins", activeSpaceId: "s1", pageId: "p1", spaces: [{ id: "s1" }, { id: "s2" }], resolvedActive: { s1: { id: "s1" } } },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const expected = oldCurrent(c);
      const got = resolveSidebarSpace({
        activeSpaceId: c.activeSpaceId,
        pageId: c.pageId,
        pageQuery: { status: "success", spaceId: "irrelevant-when-a-stored-preference-exists" },
        spaces: c.spaces,
        resolvedActive: c.resolvedActive,
      });
      if (expected === undefined) expect(got).toEqual({ kind: "none" });
      else expect(got).toEqual({ kind: "space", id: expected });
    });
  }
});

describe("/spaces/:id (space-root) and pageIdOverride: pageId is null, stored-preference rules apply", () => {
  it("never applies the page-derived branch on a space-root route, where pageId is null", () => {
    expect(
      resolveSidebarSpace({
        activeSpaceId: null,
        pageId: null,
        pageQuery: { status: "success", spaceId: "would-never-be-read" },
        spaces: [{ id: "s1" }],
        resolvedActive: undefined,
      }),
    ).toEqual({ kind: "space", id: "s1" });
  });

  it("passes pageId null from space home, as for space-root", () => {
    expect(
      resolveSidebarSpace({
        activeSpaceId: "s1",
        pageId: null,
        pageQuery: { status: "pending" },
        spaces: [{ id: "s1" }],
        resolvedActive: { s1: { id: "s1" } },
      }),
    ).toEqual({ kind: "space", id: "s1" });
  });
});

// The page's space and spaces[0] differ in the fixtures, so a spaces[0] guess cannot pass the
// "derives the page's own space" case by accident.
describe("checks the resolveSidebarSpace fixtures", () => {
  it("the page's own space differs from spaces[0]", () => {

    const got = resolveSidebarSpace({
      activeSpaceId: null,
      pageId: "p1",
      pageQuery: { status: "success", spaceId: "space-page" },
      spaces: [{ id: "space-zero" }, { id: "space-page" }],
      resolvedActive: undefined,
    });
    expect(got, "resolveSidebarSpace must derive from the page, not guess spaces[0]").toEqual({ kind: "space", id: "space-page" });
    expect((got as { id?: string }).id).not.toBe("space-zero");
  });
});
