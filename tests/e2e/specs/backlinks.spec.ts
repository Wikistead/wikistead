import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The Backlinks section lists pages linking here through a persisted /p/<id> link (FGA view-gated).
test("a page shows a backlink from another page that links to it", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const target = await openScratch(page, "bl-target");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("I am the target page.\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);

  // a second page links to the target via /p/<id>
  const linker = await openScratch(page, "bl-linker");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`see [the target](/p/${target}) here\n`);
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(800);

  // open the Related panel from the ⋯ menu, where backlinks are the first section
  await page.goto(`/p/${target}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("related-toggle").click();
  await expect(page.getByTestId("related-panel")).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId("related-panel")).toContainText("Backlinks"); // section header
  const link = page.getByTestId(`backlink-${linker}`);
  await expect(link).toBeVisible();
  await expect(link).toHaveText("bl-linker");
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/p/${linker}$`));
});

// Trashing a referenced page shows a toast saying other pages link to it. The move is not blocked.
test("moving a referenced page to the trash says how many pages link to it", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const target = await openScratch(page, "del-target");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("target to be deleted.\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);

  const linker = await openScratch(page, "del-linker");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`ref [target](/p/${target}) here\n`);
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(800);

  // trash the page from the overflow menu
  await page.goto(`/p/${target}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(500);
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("delete-page").click();
  // no confirm dialog: the toast reports the move, the link count and offers Undo
  await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: /trash/i }).first();
  await expect(toast).toBeVisible({ timeout: 8000 });
  await expect(toast.locator("[data-description]")).toContainText(/One other page links here/i);
  // Undo restores it and returns to it
  await toast.locator("[data-button]").click();
  await expect(page).toHaveURL(new RegExp(`/p/${target}$`), { timeout: 8000 });
});

test("no backlink warning when the page has no references", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const lonely = await openScratch(page, "del-lonely");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("nobody references me\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);
  await page.goto(`/p/${lonely}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(500);
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("delete-page").click();
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: /trash/i }).first();
  await expect(toast).toBeVisible({ timeout: 8000 });
  expect(await toast.locator("[data-description]").count(), "no backlink advisory for an unreferenced page").toBe(0);
});

test("the backlinks panel shows an empty state and also opens in edit mode", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const lonely = await openScratch(page, "bl-lonely");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("nobody links to me\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);
  await page.goto(`/p/${lonely}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  // read mode shows the empty state
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("related-toggle").click();
  await expect(page.getByTestId("related-panel")).toBeVisible();
  await expect(page.getByTestId("backlinks-empty")).toBeVisible();
  // the panel also carries the Related pages section
  await expect(page.getByTestId("related-panel")).toContainText("Related pages");
  await expect(page.getByTestId("related-empty")).toBeVisible();
  // it opens in edit mode too
  await page.getByTestId("related-close").click();
  await enterEdit(page);
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("related-toggle").click();
  await expect(page.getByTestId("related-panel")).toBeVisible();
});
