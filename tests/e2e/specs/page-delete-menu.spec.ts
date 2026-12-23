import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);
// A user who can manage the page (dev-user created it) gets Share as a header button and "Move to trash"
// as the last item of the header's ⋯ menu, in both modes. The server re-checks (spaces-pages.test.ts).
// Moving to trash has no confirm. The toast offers Undo.

test("in edit mode Share is a header button and the ⋯ offers Move to trash", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "menu-edit");
  await enterEdit(page);
  await expect(page.getByTestId("page-header").getByTestId("share-page")).toBeVisible();
  await page.click("[data-testid=page-overflow-trigger]");
  await expect(page.getByTestId("delete-page")).toBeVisible();
  // Permanent deletion is in the trash screen.
  await expect(page.getByTestId("delete-page-forever")).toHaveCount(0);
});

test("the ⋯ menu offers Move to trash in view mode", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "menu-view");
  await page.click("[data-testid=page-overflow-trigger]");
  await expect(page.getByTestId("delete-page")).toBeVisible();
});

test("Move to trash leaves the page without a confirm and Undo brings it back", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const id = await openScratch(page, "menu-delete");

  await page.click("[data-testid=page-overflow-trigger]");
  await page.getByTestId("delete-page").click();
  await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);

  // Navigated off the trashed page (to its parent or the space).
  await expect.poll(() => new URL(page.url()).pathname, { timeout: 5000 }).not.toBe(`/p/${id}`);

  // The server no longer returns it. Asked via page.request: an in-page fetch races the app's navigation
  // and needs a CORS preflight on the API origin.
  const statusOf = async () => (await page.request.get(`${API}/pages/${id}`, { headers: { authorization: "Bearer dev-token" } })).status();
  expect([403, 404]).toContain(await statusOf());

  // Undo restores it and returns to it.
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: /trash/i }).first();
  await expect(toast).toBeVisible({ timeout: 5000 });
  await toast.locator("[data-button]").click();
  await expect(page).toHaveURL(new RegExp(`/p/${id}$`), { timeout: 8000 });
  await expect.poll(statusOf, { timeout: 5000 }).toBe(200);
});
