import { test, expect } from "@playwright/test";
import { openScratch, sleep } from "../helpers";

// Deleting the open page from the sidebar ⋯ menu shows a toast and navigates home, like the page ⋯ menu,
// instead of leaving the deleted page's body on screen. Moving to trash takes no confirm and the toast offers
// Undo.
test("deleting the open page from the sidebar toasts and navigates away", async ({ page }) => {
  const title = `del-${Date.now().toString(36)}`;
  const id = await openScratch(page, title);
  await expect(page).toHaveURL(new RegExp(`/p/${id}`));

  // Open this page's row menu by title. The tree can hold other pages from earlier runs, so .first() is unsafe.
  const rowWrap = page.locator("[data-testid=sidebar] [data-testid=tree-page]", { hasText: title }).first();
  await rowWrap.hover();
  await rowWrap.locator("[data-testid=page-actions]").click();
  await page.locator("[data-testid=page-menu] [data-testid=tree-trash]").click();

  // Moving to trash is reversible: no confirm dialog, an Undo on the toast instead.
  await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);
  await sleep(800);

  // The row is gone from the tree,
  await expect(page.locator("[data-testid=sidebar] [data-testid=tree-page]", { hasText: title })).toHaveCount(0);
  // a success toast appeared,
  const toast = page.locator("[data-sonner-toast]").first();
  await expect(toast).toBeVisible({ timeout: 5000 });
  await expect(toast.getByRole("button", { name: /undo|元に戻す/i })).toBeVisible();
  // and the URL left the deleted page.
  await expect(page).not.toHaveURL(new RegExp(`/p/${id}(\\?|$)`));
});
