import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Tag autocomplete in the frontmatter chip input, and the `/tagged` picker that inserts a
// `:::tagged` block.

test("tags are suggested in the chip input and the /tagged picker", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  // publish a page with a distinctive tag to suggest
  await openScratch(page, "sug-seed");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("---\ntags: [sugE2Etag]\n---\n\nseed body\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(800);

  // the chip input on a second page
  await openScratch(page, "sug-editor");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("---\ntags: []\n---\n\nbody\n");
  await page.keyboard.press("Control+End");
  await sleep(500);
  const input = page.getByTestId("fm-tag-input");
  await expect(input).toBeVisible();
  // focus alone opens the full list
  await input.click();
  await expect
    .poll(async () => page.locator('[data-testid="fm-tag-suggest-item"]').count(), { timeout: 5000 })
    .toBeGreaterThan(0);
  // typing narrows and the seeded tag stays visible
  await page.keyboard.type("sugE");
  await expect(page.locator('[data-testid="fm-tag-suggest-item"]', { hasText: "sugE2Etag" }).first()).toBeVisible({ timeout: 5000 });
  // keyboard: ArrowDown + Enter picks the highlighted suggestion → it becomes a chip
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("fm-tag-suge2etag")).toBeVisible({ timeout: 5000 });
  // the popup has the app's trigger icon (the native datalist glyph is gone)
  await expect(page.getByTestId("fm-tag-suggest-open")).toBeVisible();

  // /tagged opens the picker and a suggestion inserts the block
  await page.keyboard.press("Escape"); // leave the chip input
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("/tagged");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.click('[data-testid="slash-item-macro:tagged"]');
  await expect(page.getByTestId("tag-picker-input")).toBeVisible();
  await page.getByTestId("tag-picker-input").fill("sugE2Etag".toLowerCase().slice(0, 4));
  await expect(page.getByTestId("tag-suggestion-suge2etag")).toBeVisible({ timeout: 5000 });
  await page.getByTestId("tag-suggestion-suge2etag").click();
  await sleep(500);
  // the inserted block lists the seed page
  await expect(page.locator('[data-testid^="macro-tagged-item-"]').first()).toBeVisible({ timeout: 10000 });
});
