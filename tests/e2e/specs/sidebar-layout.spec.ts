import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";

// The sidebar page row, at any width (drag-resizable 180–480px): the name truncates with an ellipsis,
// the unpublished dot stays fully visible, and the row never overflows horizontally. The sidebar
// background must not leak in edit mode.

const LONG = "Abcdefghijklmnop Qrstuvwxyz 0123456789 the quick brown fox jumps over";

async function setSidebarWidth(page: Page, px: number) {
  await page.evaluate((w) => document.documentElement.style.setProperty("--sidebar-w", `${w}px`), px);
  await sleep(400); // ResizeObserver, Tree width prop, row re-layout
}

// Geometry of the open page's own sidebar row (it is selected, always rendered).
async function rowGeom(page: Page) {
  const row = page.locator("[data-testid=tree-page][data-selected]").first();
  const name = row.locator("[data-testid=tree-page-name]");
  const aside = page.locator("aside").first();
  return {
    name: await name.evaluate((el) => ({
      scrollW: el.scrollWidth,
      clientW: el.clientWidth,
      ellipsis: getComputedStyle(el).textOverflow,
      right: el.getBoundingClientRect().right,
    })),
    // The unpublished dot, if any (draft is shown by the file icon, so it cannot clip on the right).
    badge: await row.evaluate((el) => {
      const b = el.querySelector("[data-testid=unpublished-dot]") as HTMLElement | null;
      return b ? { right: b.getBoundingClientRect().right, width: b.getBoundingClientRect().width } : null;
    }),
    rowOverflow: await row.evaluate((el) => {
      const inner = el.firstElementChild as HTMLElement; // inner flex row
      return inner.scrollWidth - inner.clientWidth; // >0 ⇒ horizontal overflow
    }),
    asideRight: await aside.evaluate((el) => el.getBoundingClientRect().right),
    asideNoScroll: await aside.evaluate((el) => el.scrollWidth <= el.clientWidth),
  };
}

test("a long sidebar row name truncates and the badge stays visible across 180–480px", async ({ page }) => {
  await openScratch(page, LONG); // a fresh draft page with a very long title

  for (const w of [180, 300, 480, 180]) {
    await setSidebarWidth(page, w);
    const g = await rowGeom(page);
    // (3) The row never overflows horizontally.
    expect(g.rowOverflow, `row overflow at ${w}px`).toBeLessThanOrEqual(1);
    expect(g.asideNoScroll, `aside no h-scroll at ${w}px`).toBe(true);
    // (2) The badge is fully inside the sidebar.
    if (g.badge) expect(g.badge.right, `badge clipped at ${w}px`).toBeLessThanOrEqual(g.asideRight + 1);
    // (1) The name declares an ellipsis and is truncated at narrow widths.
    expect(g.name.ellipsis, `ellipsis decl at ${w}px`).toBe("ellipsis");
    if (w <= 300) expect(g.name.scrollW, `name truncated at ${w}px`).toBeGreaterThan(g.name.clientW);
    // The name never spills past the sidebar edge.
    expect(g.name.right, `name past edge at ${w}px`).toBeLessThanOrEqual(g.asideRight + 1);
  }
});

// The topmost element at a point inside the sidebar belongs to the <aside>. An overhanging
// editor element must not cover it.
async function topElementOverSidebarIsInAside(page: Page) {
  const box = await page.locator("aside").first().boundingBox();
  if (!box) return false;
  const x = box.x + box.width / 2;
  const y = box.y + 40; // near the top of the tree
  return page.evaluate(({ x, y }) => {
    let el = document.elementFromPoint(x, y) as HTMLElement | null;
    while (el) { if (el.tagName.toLowerCase() === "aside") return true; el = el.parentElement; }
    return false;
  }, { x, y });
}

test("sidebar background does not leak in edit mode", async ({ page }) => {
  await openScratch(page, "Bg Leak Probe");
  const aside = page.locator("aside").first();
  const viewBg = await aside.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(await topElementOverSidebarIsInAside(page), "view: non-sidebar element over sidebar").toBe(true);
  await enterEdit(page);
  // The <aside> keeps its background in edit mode and nothing overhangs it.
  const editBg = await aside.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(editBg, "aside background differs edit vs view").toBe(viewBg);
  expect(await topElementOverSidebarIsInAside(page), "edit: non-sidebar element over sidebar (leak)").toBe(true);
});
