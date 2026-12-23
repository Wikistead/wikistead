import { test, expect } from "@playwright/test";
import { openDemo, sleep, PAGE_API } from "../helpers";
// Publishing right after typing (within the collab persist debounce) must not leave those edits as
// unpublished changes: the publish route flushes the live draft before the snapshot.
test("publish flushes the live draft so no unpublished changes remain", async ({ page }) => {
  await openDemo(page);

  // Fresh page opens in edit mode with an empty draft.
  await page.getByTestId("new-page").click();
  await page.waitForURL(/\/p\/.+edit=1/);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(300); // let the editable surface settle before typing
  const pageId = new URL(page.url()).pathname.split("/p/")[1];

  // Type, then publish immediately, inside the 800ms persist debounce. (Button enable timing is in
  // publish-dirty.spec.)
  await page.click("[data-pane=preview] .cm-content");
  const text = "flush me 123";
  await page.keyboard.type(text);
  await expect(page.getByTestId("publish-page")).toBeEnabled();
  await page.getByTestId("publish-page").click();

  // After publishing, the editor returns to the rendered view and the publish control disappears. Then
  // wait past the persist debounce (800ms) and a poll cycle (1500ms), so a late debounced store would show
  // up in the server check below.
  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 6000 });
  await sleep(2500);

  // The server has no unpublished changes and the published content has everything typed.
  const state = await page.evaluate(async ({ api, id }) => {
    const r = await fetch(`${api}/pages/${id}/published`, { headers: { Authorization: "Bearer dev-token" } });
    return (await r.json()) as { publishedMd: string | null; hasUnpublishedChanges: boolean };
  }, { api: PAGE_API, id: pageId });
  expect(state.hasUnpublishedChanges).toBe(false);
  expect(state.publishedMd ?? "").toContain(text);
});
