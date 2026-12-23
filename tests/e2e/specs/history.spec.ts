import { test, expect } from "@playwright/test";
import { openDemo, openScratch, enterEdit, paneText, sleep, PAGE_API } from "../helpers";

// Page history and restore. A revision is created by publishing: publish "ALPHA", then add "BETA" to the
// draft. Restoring the revision reverts the open editor live (via Valkey) without a reload.
test("a revision is listed in history and restoring it reverts the live editor", async ({ page }) => {
  await openDemo(page);
  const pageId = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: "history page" }),
    });
    return (await r.json()).id as string;
  }, PAGE_API);

  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");

  // (1) Author "ALPHA", let the draft persist, then publish via the API to create the revision.
  await page.keyboard.type("ALPHA");
  await sleep(3500);
  await page.evaluate(async ({ api, pageId }) => {
    await fetch(`${api}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, pageId });
  await expect
    .poll(
      async () =>
        page.evaluate(async ({ api, pageId }) => {
          const r = await fetch(`${api}/pages/${pageId}/revisions`, { headers: { Authorization: "Bearer dev-token" } });
          // The history is paged, and the first page (100 by default) is enough here.
          return ((await r.json()) as { revisions: unknown[] }).revisions.length;
        }, { api: PAGE_API, pageId }),
      { timeout: 15_000 },
    )
    .toBeGreaterThanOrEqual(1);

  // (2) Add " BETA" to the draft. Wait past the 2s store debounce so the restore sees "ALPHA BETA".
  await page.keyboard.type(" BETA");
  await sleep(3500);
  expect(await paneText(page, "preview")).toContain("BETA");

  // (3) Open History from the ⋯ menu and restore the published revision.
  await page.click("[data-testid=history-toggle]");
  await expect(page.locator("[data-testid=history-panel]")).toBeVisible();
  await expect(page.locator("[data-testid=revision-item]").first()).toBeVisible();
  await page.locator("[data-testid=revision-restore]").first().click();
  await page.locator("[data-testid=confirm-dialog] [data-testid=confirm-restore]").click();

  // The open editor reverts live without a reload, so poll for BETA to disappear.
  await expect.poll(async () => paneText(page, "preview"), { timeout: 10_000 }).not.toContain("BETA");
  expect(await paneText(page, "preview")).toContain("ALPHA");
});

// The history panel closes via × or Esc, but not on an outside click.
test("the history panel closes on × or Esc but stays open on an outside click", async ({ page }) => {
  await openScratch(page, "history-close");
  await enterEdit(page);
  // History is in the ⋯ overflow menu.
  await page.click("[data-testid=history-toggle]");
  const panel = page.getByTestId("history-panel");
  await expect(panel).toBeVisible();

  // An outside click in the editor does not close it.
  await page.click("[data-pane=preview] .cm-content");
  await sleep(100);
  await expect(panel).toBeVisible();

  // × closes it.
  await page.getByTestId("history-close").click();
  await expect(panel).toHaveCount(0);

  // Reopen, and Esc with focus in the panel closes it. Let the overflow menu dismiss first, since its
  // closing layer briefly owns Escape.
  await page.click("[data-testid=history-toggle]");
  await expect(panel).toBeVisible();
  await sleep(300);
  await page.getByTestId("history-close").focus();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
});
