import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep, PAGE_API } from "../helpers";

// Sidebar tree states: a never-published page has the FilePen icon and a dimmed title, a published page
// with unpublished edits has an accent dot, and a clean published page has neither.
const publish = (p: Page, pageId: string) =>
  p.evaluate(async ({ api, id }) => {
    await fetch(`${api}/pages/${id}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, id: pageId });

const selectedRow = (page: Page) => page.locator("[data-testid=tree-page][data-selected]").first();

test("a draft row has a FilePen icon, tooltip and dimmed title with no text pill or dot", async ({ page }) => {
  await openScratch(page, "Draft Icon Probe"); // never published
  const row = selectedRow(page);

  const draftIcon = row.locator("[data-testid=tree-draft-icon]");
  await expect(draftIcon).toBeVisible();
  await expect(draftIcon).toHaveAttribute("data-tip", /.+/);
  await expect(row.locator("[data-testid=tree-draft-badge]")).toHaveCount(0);
  await expect(row.locator("[data-testid=unpublished-dot]")).toHaveCount(0);

  // the title is dimmed to the same colour as the draft icon
  const nameColor = await row.locator("[data-testid=tree-page-name]").evaluate((el) => getComputedStyle(el).color);
  const iconColor = await draftIcon.locator("svg").evaluate((el) => getComputedStyle(el).color);
  expect(nameColor).toBe(iconColor);
});

test("a published row has a FileText icon, an undimmed title and a dot only after a dirty edit", async ({ page }) => {
  const pageId = await openScratch(page, "Publish Icon Probe");
  const row = selectedRow(page);

  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("published body");
  await sleep(2800); // collab persist debounce
  await publish(page, pageId);
  await page.reload(); // the tree refetches published/dirty flags
  await page.waitForSelector("[data-pane=preview] .cm-content");

  await expect(row.locator("[data-testid=tree-draft-icon]")).toHaveCount(0);
  await expect(row.locator("[data-testid=unpublished-dot]")).toHaveCount(0);

  // a published title is not dimmed
  const nameColor = await row.locator("[data-testid=tree-page-name]").evaluate((el) => getComputedStyle(el).color);
  // every row also has a chevron, so take the last svg (the file icon)
  const iconColor = await row.locator("svg").last().evaluate((el) => getComputedStyle(el).color);
  expect(nameColor).not.toBe(iconColor);

  // a later edit adds the dot without bringing back the draft icon
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type(" MORE");
  await sleep(2800);
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await expect(row.locator("[data-testid=unpublished-dot]")).toBeVisible();
  await expect(row.locator("[data-testid=tree-draft-icon]")).toHaveCount(0);
});
