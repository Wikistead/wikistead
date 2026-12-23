import { describe, it, expect } from "vitest";
import { walkRevisions, walkPages, type RevisionsPage, type ShareLinksPage } from "./queries";
import type { Revision } from "./queries";

// The history panel walks every page of the revision list because `latestRun` needs the full list.

const rev = (id: string): Revision => ({
  id, pageId: "p", title: id, createdBy: "user:x", createdAt: "2026-01-01T00:00:00.000Z",
} as Revision);

/** A server that hands out `pages` in order and records what it was asked for. */
function paged(pages: RevisionsPage[]) {
  const asked: (string | null)[] = [];
  let i = 0;
  return {
    asked,
    fetchPage: async (cursor: string | null) => {
      asked.push(cursor);
      return pages[i++] ?? null;
    },
  };
}

describe("the history walk", () => {
  it("returns every page's rows, in order", async () => {
    const { fetchPage } = paged([
      { revisions: [rev("a"), rev("b")], nextCursor: "c1" },
      { revisions: [rev("c")], nextCursor: "c2" },
      { revisions: [rev("d")], nextCursor: null },
    ]);
    expect((await walkRevisions(fetchPage)).map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("carries each page's cursor into the next request", async () => {
    const { asked, fetchPage } = paged([
      { revisions: [rev("a")], nextCursor: "c1" },
      { revisions: [rev("b")], nextCursor: null },
    ]);
    await walkRevisions(fetchPage);
    expect(asked).toEqual([null, "c1"]);
  });

  it("keeps going past an empty page that still has a cursor", async () => {
    // Authorization filtering runs after the query, so a page can be empty with more rows after it.
    const { fetchPage } = paged([
      { revisions: [rev("a")], nextCursor: "c1" },
      { revisions: [], nextCursor: "c2" },
      { revisions: [rev("b")], nextCursor: null },
    ]);
    expect((await walkRevisions(fetchPage)).map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("stops when the cursor is null, not when the rows run out", async () => {
    const { asked, fetchPage } = paged([{ revisions: [rev("a")], nextCursor: null }]);
    await walkRevisions(fetchPage);
    expect(asked).toEqual([null]);
  });

  it("ends the walk when a request returns nothing", async () => {
    const { fetchPage } = paged([{ revisions: [rev("a")], nextCursor: "c1" }]);
    expect((await walkRevisions(fetchPage)).map((r) => r.id)).toEqual(["a"]);
  });

  it("is shared with the share-link dialog", async () => {
    // A truncated share-link list would hide links that need revoking.
    const pages: ShareLinksPage[] = [
      { links: [{ id: "l1" }, { id: "l2" }] as ShareLinksPage["links"], nextCursor: "c1" },
      { links: [] as ShareLinksPage["links"], nextCursor: "c2" },
      { links: [{ id: "l3" }] as ShareLinksPage["links"], nextCursor: null },
    ];
    let i = 0;
    const got = await walkPages(async () => pages[i++] ?? null, (p: ShareLinksPage) => p.links);
    expect(got.map((l) => l.id)).toEqual(["l1", "l2", "l3"]);
  });
});
