import { test, expect } from "@playwright/test";
import { PAGE_API, openDemo, sleep } from "../helpers";

// Enter posts a comment and Shift+Enter breaks the line, with no double post. The IME case
// is covered in mention-nav.test.ts, since a test cannot drive a real IME.

async function composer(page: import("@playwright/test").Page) {
  await openDemo(page);
  const stamp = Date.now().toString(36);
  const pageId = await page.evaluate(async ({ api, stamp }) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: `enter to send ${stamp}` }),
    });
    return ((await r.json()) as { id: string }).id;
  }, { api: PAGE_API, stamp });
  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await page.click("[data-testid=comments-toggle]");
  await page.locator("[data-testid=page-overflow]").waitFor({ state: "detached" }).catch(() => {});
  const input = page.locator("[data-testid=comment-input]").last();
  await expect(input).toBeVisible({ timeout: 10_000 });
  await input.click();
  return input;
}

test("Enter posts the comment", async ({ page }) => {
  const input = await composer(page);
  const body = `posted with the keyboard ${Date.now().toString(36)}`;
  await input.fill(body);
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-testid=comment-item]").filter({ hasText: body }), "the comment landed").toHaveCount(1, { timeout: 8000 });
  await expect(input, "and the composer is empty again").toHaveValue("");
});

test("Shift-Enter writes a second line and posts nothing", async ({ page }) => {
  const input = await composer(page);
  await input.fill("first line");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("second line");
  await sleep(200);
  await expect(input, "a newline went in, not a post").toHaveValue(/first line\nsecond line/);
  await expect(page.locator("[data-testid=comment-item]"), "nothing was posted").toHaveCount(0);

  // Enter then posts both lines as one comment
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-testid=comment-item]").filter({ hasText: "second line" })).toHaveCount(1, { timeout: 8000 });
});

test("an empty composer posts nothing, and Enter does not double-post", async ({ page }) => {
  const input = await composer(page);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await sleep(300);
  await expect(page.locator("[data-testid=comment-item]"), "whitespace is not a comment").toHaveCount(0);

  const body = `once only ${Date.now().toString(36)}`;
  await input.fill(body);
  await page.keyboard.press("Enter");
  // count comment items, since the textarea's own value would match a text locator
  await expect(page.locator("[data-testid=comment-item]").filter({ hasText: body })).toHaveCount(1, { timeout: 8000 });
  await page.keyboard.press("Enter"); // empty composer, so nothing is added
  await sleep(400);
  await expect(page.locator("[data-testid=comment-item]").filter({ hasText: body }), "exactly one copy").toHaveCount(1);
});
