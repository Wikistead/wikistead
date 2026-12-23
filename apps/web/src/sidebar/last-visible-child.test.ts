// lastVisibleChildId: walks branch windows to the end, never anchors on the moved page, stops at the
// bound, and throws on unreadable windows.

import { describe, it, expect, vi } from "vitest";

vi.mock("../data/apiClient", () => ({ apiFetch: vi.fn() }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok" }) }));

const { lastVisibleChildId, LAST_CHILD_MAX_WINDOWS } = await import("./lazy-tree");

const pg = (id: string) => ({ id, spaceId: "s1", parentId: "par", title: id, position: 0 });

describe("lastVisibleChildId", () => {
  it("follows the branch cursor to the last window and returns its last page", async () => {
    const windows: Record<string, { pages: ReturnType<typeof pg>[]; nextCursor: string | null }> = {
      "": { pages: [pg("a"), pg("b")], nextCursor: "c1" },
      c1: { pages: [pg("c"), pg("d")], nextCursor: "c2" },
      c2: { pages: [pg("e")], nextCursor: null },
    };
    const paths: string[] = [];
    const fetchBranch = vi.fn(async (path: string) => {
      paths.push(path);
      return windows[new URL(path, "http://x").searchParams.get("cursor") ?? ""]!;
    });
    expect(await lastVisibleChildId({ token: "t", spaceId: "s1", parentId: "par", excludeId: "zz", fetchBranch })).toBe("e");
    expect(fetchBranch).toHaveBeenCalledTimes(3);
    expect(paths[0]).toBe("/spaces/s1/pages/branch?limit=500&parent=par");
  });

  it("the root branch is asked for without a parent", async () => {
    const fetchBranch = vi.fn(async () => ({ pages: [pg("r1")], nextCursor: null }));
    await lastVisibleChildId({ token: "t", spaceId: "s1", parentId: null, excludeId: "zz", fetchBranch });
    expect(fetchBranch).toHaveBeenCalledWith("/spaces/s1/pages/branch?limit=500", "t");
  });

  it("never anchors on the page being moved (moving within its own parent)", async () => {
    const fetchBranch = vi.fn(async () => ({ pages: [pg("a"), pg("moved")], nextCursor: null }));
    expect(await lastVisibleChildId({ token: "t", spaceId: "s1", parentId: "par", excludeId: "moved", fetchBranch })).toBe("a");
  });

  it("null for a destination with no other visible child", async () => {
    const fetchBranch = vi.fn(async () => ({ pages: [], nextCursor: null }));
    expect(await lastVisibleChildId({ token: "t", spaceId: "s1", parentId: "par", excludeId: "zz", fetchBranch })).toBeNull();
  });

  it("stops after a bounded number of windows", async () => {
    let n = 0;
    const fetchBranch = vi.fn(async () => ({ pages: [pg(`p${n++}`)], nextCursor: "more" }));
    await lastVisibleChildId({ token: "t", spaceId: "s1", parentId: "par", excludeId: "zz", fetchBranch });
    expect(fetchBranch).toHaveBeenCalledTimes(LAST_CHILD_MAX_WINDOWS);
  });

  it("an unreadable window throws instead of answering 'no children'", async () => {
    const fetchBranch = vi.fn(async () => undefined);
    await expect(lastVisibleChildId({ token: "t", spaceId: "s1", parentId: "par", excludeId: "zz", fetchBranch })).rejects.toThrow();
  });
});
