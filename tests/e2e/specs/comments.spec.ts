import { test, expect, type Page } from "@playwright/test";
import { openDemo, openScratch, enterEdit, sleep, PAGE_API, DEV_USER_SHOWN } from "../helpers";

// Page comments, @mention autocomplete scoped to page viewers, and closing the comments panel
// (toggled from the ⋯ menu).
async function openComments(page: Page) {
  await page.click("[data-testid=comments-toggle]");
  // wait for the Radix dropdown to close, or it may swallow the next Escape
  await page.locator("[data-testid=page-overflow]").waitFor({ state: "detached" }).catch(() => {});
}


test("page comments and @mention, with no inline-comment or resolve UI", async ({ page }) => {
  await openDemo(page);
  const pageId = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: "comments page" }),
    });
    return (await r.json()).id as string;
  }, PAGE_API);

  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("The quick brown fox jumps");
  await sleep(400);

  await openComments(page);
  const panel = page.locator("[data-testid=comments-panel]");
  await expect(panel).toBeVisible();

  // page-level comment via the bottom composer
  const pageInput = panel.locator("[data-testid=comment-input]").last();
  await pageInput.fill("a page-level comment");
  await panel.locator("[data-testid=comment-submit]").last().click();
  await expect(panel.locator("[data-testid=comment-thread]")).toContainText("a page-level comment");

  // no inline-comment or resolve UI, checked by rendered text as well as test ids
  await expect(page.getByText("選択範囲にコメント")).toHaveCount(0);
  await expect(page.getByText("Comment on selection")).toHaveCount(0);
  await expect(panel.locator("[data-testid=thread-toggle]")).toHaveCount(0);
  await expect(panel.locator("[data-testid=tab-resolved]")).toHaveCount(0);

  // each comment has a timestamp
  await expect(panel.locator("[data-testid=comment-time]").first()).toBeVisible();

  // reply retargets the single bottom composer
  await expect(panel.locator("[data-testid=comment-input]")).toHaveCount(1); // one composer for all threads
  await panel.locator("[data-testid=comment-reply]").first().click();
  await expect(panel.locator("[data-testid=reply-banner]")).toBeVisible();
  await panel.locator("[data-testid=reply-cancel]").click();
  await expect(panel.locator("[data-testid=reply-banner]")).toHaveCount(0);

  // the composer sits flush with the panel's bottom
  const gap = await page.evaluate(() => {
    const p = document.querySelector("[data-testid=comments-panel]")!.getBoundingClientRect();
    const c = document.querySelector("[data-testid=comment-composer]")!.getBoundingClientRect();
    return Math.round(p.bottom - c.bottom);
  });
  expect(gap, "no gap below the composer").toBeLessThanOrEqual(1);

  // dev-user is the only page viewer
  await pageInput.fill("@dev");
  await expect(panel.locator("[data-testid=mention-suggest]")).toBeVisible({ timeout: 6000 });
  await expect(panel.locator("[data-testid=mention-option]").first()).toContainText(DEV_USER_SHOWN);
});

// The panel closes with × or Esc but not on an outside click. Esc stays with the editor
// while it has focus.
test("the panel closes with × or Esc, not outside clicks or editor Esc", async ({ page }) => {
  await openScratch(page, "comments-close");
  await enterEdit(page);
  await openComments(page);
  const panel = page.getByTestId("comments-panel");
  await expect(panel).toBeVisible();

  await page.click("[data-pane=preview] .cm-content");
  await sleep(100);
  await expect(panel).toBeVisible();

  // Esc in the editor belongs to the editor
  await page.keyboard.press("Escape");
  await sleep(100);
  await expect(panel).toBeVisible();

  await page.getByTestId("comments-close").click();
  await expect(panel).toHaveCount(0);

  // Esc with focus in the panel closes it
  await openComments(page);
  await expect(panel).toBeVisible();
  await page.getByTestId("comments-close").focus();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
});

// The reply banner previews the target, deleting a thread's last comment removes the thread,
// and no resolved/unresolved wording appears.
test("reply preview, no empty thread on delete, no resolve wording", async ({ page }) => {
  await openDemo(page);
  const pageId = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, { method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" }, body: JSON.stringify({ title: "comment reply preview" }) });
    return (await r.json()).id as string;
  }, PAGE_API);
  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await openComments(page);
  const panel = page.locator("[data-testid=comments-panel]");
  await expect(panel).toBeVisible();

  // no resolve wording in the empty state
  const list = panel.locator("[data-testid=comment-list]");
  for (const w of ["未解決", "解決", "resolved", "Resolved", "unresolved"]) {
    await expect(page.getByText(w, { exact: false })).toHaveCount(0);
  }

  await panel.locator("[data-testid=comment-input]").last().fill("parent comment body");
  await panel.locator("[data-testid=comment-submit]").last().click();
  await expect(panel.locator("[data-testid=comment-thread]")).toHaveCount(1);

  // the banner previews the target comment
  await panel.locator("[data-testid=comment-reply]").first().click();
  await expect(panel.locator("[data-testid=reply-preview]")).toContainText("parent comment body");
  await panel.locator("[data-testid=reply-cancel]").click();

  // deleting the only comment removes the thread
  await panel.locator("[data-testid=comment-delete]").first().click();
  await page.getByTestId("comment-delete-confirm").click();
  await expect(panel.locator("[data-testid=comment-thread]")).toHaveCount(0);
  await expect(list).not.toContainText("未解決");
});
