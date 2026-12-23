import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Every row of the page tree can be reached. The rail's ancestors are `overflow-hidden`, so a tall tree
// needs its own scroll container. react-arborist virtualises, so this checks reachability, with no
// row count, with a stubbed tall tree (the demo space has one page).
const PAGES = Array.from({ length: 300 }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  title: `Tree page ${i}`, parentId: null, position: i,
  spaceId: "demo_space", tenantId: "tenant_dev", private: false, frozen: null, published: true,
}));

test("no row of the page tree is cut off below the fold", async ({ page }) => {
  test.setTimeout(180_000);
  // The tree reads the first-paint route, so the tall fixture is served there.
  await page.route((u) => u.pathname.endsWith("/pages/paint"), (r) =>
    r.request().method() === "GET"
      ? r.fulfill({ json: { branches: [{ parentId: null, pages: PAGES, nextCursor: null }] } })
      : r.fallback());
  await openDemo(page);
  await sleep(1500);

  const m = await page.evaluate(() => {
    const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="tree-page"]')];
    if (rows.length === 0) return null;
    const tree = document.querySelector<HTMLElement>('[data-testid="page-tree"]')!;
    // The nearest ancestor that can scroll, tree included.
    let scroller: HTMLElement | null = tree;
    while (scroller) {
      const oy = getComputedStyle(scroller).overflowY;
      if ((oy === "auto" || oy === "scroll") && scroller.scrollHeight > scroller.clientHeight + 1) break;
      if (oy === "auto" || oy === "scroll") break;
      scroller = scroller.parentElement;
    }
    const last = rows[rows.length - 1]!;
    return {
      rows: rows.length,
      lastBottom: Math.round(last.getBoundingClientRect().bottom),
      viewport: window.innerHeight,
      // How far the content overflows its container, and whether that container scrolls.
      overflowBy: tree.scrollHeight - tree.clientHeight,
      scroller: scroller ? `${scroller.tagName}.${scroller.className.toString().slice(0, 30)}` : null,
    };
  });

  expect(m, "the tree drew rows (else this measures an empty rail)").not.toBeNull();
  expect(m!.rows, "…and more than one").toBeGreaterThan(1);
  // Either the last row is on screen, or an ancestor can scroll to it.
  const reachable = m!.lastBottom <= m!.viewport || m!.scroller !== null;
  expect(reachable,
    `the last of ${m!.rows} rows ends at ${m!.lastBottom}px in a ${m!.viewport}px window, and nothing between it and the document scrolls (overflowing by ${m!.overflowBy}px)`)
    .toBe(true);
});
