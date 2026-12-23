import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Page actions live in a top-right page header, off the body. Breadcrumbs are on
// the left. The facepile, edit-mode writing controls, comments, history, Share, the primary button and ⋯ are
// on the right. This checks placement, folding at narrow widths, and the title clamp.
const lineClamp = (p: Page) =>
  p.getByTestId("page-title").evaluate((el) => getComputedStyle(el).webkitLineClamp);
const header = (p: Page) => p.getByTestId("page-header");

test("the page header carries the actions (view) and the writing controls (edit)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "a very long page title that should wrap to two lines and then ellipsise rather than overflow forever");

  // View: status stays by the title, while Edit, Share, comments and history are in the header.
  await expect(page.getByTestId("page-status")).toBeVisible();
  await expect(page.getByTestId("draft-badge")).toBeVisible();
  for (const id of ["edit-toggle", "share-page", "comments-toggle", "history-toggle", "page-overflow-trigger"]) {
    await expect(header(page).getByTestId(id), `${id} is in the page header`).toBeVisible();
  }
  await expect(header(page).getByTestId("breadcrumbs")).toBeVisible();
  await expect(header(page).getByTestId("breadcrumb-current")).toHaveAttribute("aria-current", "page");
  expect(await lineClamp(page)).toBe("2"); // long title clamps to 2 lines in view

  // The header sits above the body: its bottom edge is at or above the editor's top.
  const hb = (await header(page).boundingBox())!;
  const eb = (await page.locator("[data-pane=preview]").boundingBox())!;
  expect(hb.y + hb.height).toBeLessThanOrEqual(eb.y + 1);

  // Edit: vim, display mode, Done and Publish are all in the header.
  await enterEdit(page);
  for (const id of ["vim-toggle", "displaymode-segment", "view-toggle", "publish-page"]) {
    await expect(header(page).getByTestId(id), `${id} is in the page header`).toBeVisible();
  }
  // The static title clamps to 2 lines in view and edit mode.
  expect(await lineClamp(page)).toBe("2");
});

// The primary button keeps one position: Edit (view) and Publish (edit) share a slot, so the pointer is
// already where the next primary action appears.
test("the primary slot does not move between view and edit", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "primary-slot");
  const right = async (id: string) => { const b = (await page.getByTestId(id).boundingBox())!; return b.x + b.width; };
  const editRight = await right("edit-toggle");
  await page.getByTestId("edit-toggle").hover();
  await page.waitForTimeout(300);
  expect(Math.abs((await right("edit-toggle")) - editRight)).toBeLessThan(1); // nothing expands on hover
  await enterEdit(page);
  expect(Math.abs((await right("publish-page")) - editRight), "Publish takes Edit's slot").toBeLessThan(2);

  // Watch is in the ⋯ menu (view mode). Share and Permissions are absent (Share is a header button and its
  // dialog covers access).
  await page.getByTestId("view-toggle").click();
  await page.getByTestId("page-overflow-trigger").click();
  await expect(page.getByTestId("watch-toggle")).toBeVisible();
  await expect(page.getByTestId("page-overflow").getByTestId("share-page")).toHaveCount(0);
  await expect(page.getByTestId("permissions-open")).toHaveCount(0);
});

test("a narrow viewport keeps the same header with the buttons folded into ⋯", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 600, height: 800 } })).newPage();
  await openScratch(page, "narrow");
  await expect(header(page)).toBeVisible();
  await expect(page.getByTestId("page-header-actions")).toHaveAttribute("data-folded", "true");
  // The primary action stays out and the rest fold into ⋯.
  await expect(header(page).getByTestId("edit-toggle")).toBeVisible();
  await expect(header(page).getByTestId("share-page")).toHaveCount(0);
  await page.getByTestId("page-overflow-trigger").click();
  for (const id of ["comments-toggle", "history-toggle", "share-page"]) {
    await expect(page.getByTestId("page-overflow").getByTestId(id), `${id} is in the folded ⋯`).toBeVisible();
  }
});
