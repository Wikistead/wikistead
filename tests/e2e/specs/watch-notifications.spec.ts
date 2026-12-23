import { test, expect } from "@playwright/test";
import { openDemo, createScratchPage, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The watch toggle and notification bell in the browser. Notification delivery and authz are covered by
// server tests.

test("the page watch toggle persists a subscription (POST then DELETE /watches)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  const id = await createScratchPage(page, "Watch Me");
  await page.goto(`/p/${id}`);
  await page.waitForSelector("[data-testid=sidebar]");

  // The watch control is an item in the ⋯ menu, which closes on select.
  const openMenu = () => page.getByTestId("page-overflow-trigger").click();
  const watchItem = () => page.getByTestId("watch-toggle");
  const reopenAfterReload = async () => { await page.reload(); await page.waitForSelector("[data-testid=sidebar]"); await openMenu(); };
  // Wait for the /watches response before reloading, or the request is aborted. Reload instead of
  // Escape and reopen, because Radix swallows an immediate re-open click.
  const clickWatch = (method: "POST" | "DELETE") => Promise.all([
    page.waitForResponse((r) => r.url().includes("/watches") && r.request().method() === method && r.ok(), { timeout: 8000 }),
    watchItem().click(),
  ]);

  await openMenu();
  await expect(watchItem()).toBeVisible();
  await expect(watchItem()).toHaveAttribute("aria-checked", "false");

  // watching survives a reload
  await clickWatch("POST");
  await reopenAfterReload();
  await expect(watchItem()).toHaveAttribute("aria-checked", "true", { timeout: 8000 });

  // and so does unwatching
  await clickWatch("DELETE");
  await reopenAfterReload();
  await expect(watchItem()).toHaveAttribute("aria-checked", "false", { timeout: 8000 });
});

test("the header notification bell opens its inbox (empty state for a fresh member)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  const bell = page.getByTestId("notification-bell");
  await expect(bell).toBeVisible();
  await bell.click();
  await expect(page.getByTestId("notification-list")).toBeVisible();
  // The list shows a loading state first, so wait for either outcome.
  await expect(
    page.getByTestId("notification-empty").or(page.getByTestId("notification-item")).first(),
    "the inbox shows items or the empty state",
  ).toBeVisible({ timeout: 10_000 });
});
