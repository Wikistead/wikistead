import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The mobile ⋯ menu's display-mode submenu lists the modes for direct selection, like the desktop segment.
// The test checks that the editor switched (raw ::: shows in Source) as well as the menu state.

const PHONE = { width: 390, height: 844 };
const content = (p: Page) => p.locator("[data-pane=preview] .cm-content").innerText();

test("the mobile menu lists the display modes and one tap switches directly", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `mobile-mode-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::note\nnoted body line\n:::\n\nplain tail\n");
  await sleep(500);
  expect(await content(page), "live hides the ::: syntax").not.toContain(":::note");

  // Shrink to phone width, where the header folds its buttons into ⋯.
  await page.setViewportSize(PHONE);
  await expect(page.getByTestId("page-header-actions")).toHaveAttribute("data-folded", "true", { timeout: 10000 });

  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("displaymode-menu").click();
  await expect(page.getByTestId("displaymode-menu-submenu"), "the modes are listed, not cycled").toBeVisible({ timeout: 8000 });
  // Two modes, with the current one marked.
  for (const m of ["live", "source"]) {
    await expect(page.getByTestId(`displaymode-item-${m}`)).toBeVisible();
  }
  for (const gone of ["reading", "wysiwyg"]) await expect(page.getByTestId(`displaymode-item-${gone}`)).toHaveCount(0);
  await page.getByTestId("displaymode-item-source").click();
  await sleep(400);

  // The editor switched: Source shows the raw directive fence.
  expect(await content(page), "one tap landed in Source").toContain(":::note");

  // The submenu marks the new mode when reopened.
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("displaymode-menu").click();
  await expect(page.getByTestId("displaymode-menu-submenu")).toBeVisible({ timeout: 8000 });
  await expect(page.getByTestId("displaymode-item-source").locator("svg.lucide-check"), "the check marks the current mode").toBeVisible();
});
