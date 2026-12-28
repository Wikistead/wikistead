import { test, expect, type Page } from "@playwright/test";
import { openScratch } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The dialog's close button sits in the top right corner and stays clear of the title. Only layout can
// show this. The share dialog and the history comparison are flex columns, where the grid alignment
// that used to place the button does nothing and it landed on the title's first letter.
async function expectCloseInCorner(page: Page, testId: string) {
  const dialog = page.getByTestId(testId);
  await expect(dialog).toBeVisible();
  const measure = () =>
    dialog.evaluate((el) => {
      const close = el.querySelector("[data-slot=dialog-close]")!.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el.querySelector("[data-slot=dialog-title]")!);
      const overlaps = [...range.getClientRects()].some(
        (t) => t.left < close.right && t.right > close.left && t.top < close.bottom && t.bottom > close.top,
      );
      const box = el.getBoundingClientRect();
      return { fromRight: box.right - close.right, fromTop: close.top - box.top, overlaps };
    });
  // Polled: the dialog scales in, and a rectangle read mid-animation is not the resting one.
  await expect.poll(async () => (await measure()).fromRight).toBeLessThan(24);
  const m = await measure();
  expect(m.fromTop).toBeLessThan(24);
  expect(m.overlaps).toBe(false);
}

// A narrow header folds its actions into the overflow menu.
async function headerAction(page: Page, testId: string) {
  await expect(page.locator("[role=menu]")).toHaveCount(0); // by attribute: an open dialog hides the fading menu from getByRole
  const action = page.getByTestId(testId);
  if (!(await action.isVisible())) await page.getByRole("button", { name: "More actions" }).click();
  await action.click();
}

for (const [name, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 390, height: 844 }]] as const) {
  test(`the close button is in the corner of the share and history dialogs (${name})`, async ({ browser }) => {
    const page = await (await newContext(browser, { viewport })).newPage();
    // A title long enough to reach the button if the header does not leave room for it.
    const id = await openScratch(page, "A page with a title long enough to run the whole width of a dialog");
    await headerAction(page, "share-page");
    await expectCloseInCorner(page, "share-dialog");
    await page.keyboard.press("Escape");

    await page.evaluate(async (pageId) => {
      await fetch(`/api/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
    }, id);
    await headerAction(page, "history-toggle");
    await page.getByTestId("revision-diff").first().click();
    await expectCloseInCorner(page, "diff-modal");
  });
}
