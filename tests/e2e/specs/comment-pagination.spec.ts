import { test, expect, type Page } from "@playwright/test";
import { sleep, PAGE_API } from "../helpers";

// Comment threads are ordered by latest activity, long threads collapse, and loading older
// pages keeps the viewport anchored.
async function openComments(page: Page) {
  await page.click("[data-testid=comments-toggle]");
  await page.locator("[data-testid=page-overflow]").waitFor({ state: "detached" }).catch(() => {});
}

test("latest-activity order, collapse, cursor pagination + scroll anchoring", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  // about:blank is an opaque origin that cannot make cross-origin requests
  await page.goto("/");
  // 35 one-comment threads (T34 newest) plus one 7-comment thread
  const pageId = await page.evaluate(async (api) => {
    const h = { Authorization: "Bearer dev-token", "content-type": "application/json" };
    const pg = await (await fetch(`${api}/spaces/demo_space/pages`, { method: "POST", headers: h, body: JSON.stringify({ title: "pagination page" }) })).json();
    for (let i = 0; i < 35; i++) {
      await fetch(`${api}/pages/${pg.id}/comments`, { method: "POST", headers: h, body: JSON.stringify({ body: `T${i}`, kind: "page" }) });
    }
    const lt = await (await fetch(`${api}/pages/${pg.id}/comments`, { method: "POST", headers: h, body: JSON.stringify({ body: "LONG parent", kind: "page" }) })).json();
    for (let r = 0; r < 6; r++) await fetch(`${api}/comments/threads/${lt.threadId}/comments`, { method: "POST", headers: h, body: JSON.stringify({ body: `reply ${r}` }) });
    return pg.id as string;
  }, PAGE_API);

  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await openComments(page);
  const panel = page.locator("[data-testid=comments-panel]");
  await expect(panel).toBeVisible();
  const list = panel.locator("[data-testid=comment-list]");
  await sleep(500);

  // the first page holds 30 threads with the long one at the bottom, and older ones can load
  const threadsNow = () => panel.locator("[data-testid=comment-thread]").count();
  expect(await threadsNow()).toBe(30);
  await expect(panel.locator("[data-testid=comment-load-older]")).toBeVisible();
  // bottom is newest
  await expect(panel.locator("[data-testid=comment-thread]").last()).toContainText("LONG parent");

  // the long thread shows the parent, the latest 3 and a show-replies button
  const longThread = panel.locator("[data-testid=comment-thread]").last();
  await expect(longThread.locator("[data-testid=show-replies]")).toBeVisible();
  await expect(longThread.locator("[data-testid=comment-item]")).toHaveCount(4);
  await longThread.locator("[data-testid=show-replies]").click();
  await sleep(150);
  await expect(longThread.locator("[data-testid=comment-item]")).toHaveCount(7);
  await expect(longThread.locator("[data-testid=show-replies]")).toHaveCount(0);

  // The first page is LONG and T34..T6. Scrolling to the top prepends T5..T0, and anchoring
  // must push scrollTop down so the viewport stays on T6.
  await expect(panel.locator("[data-testid=comment-thread]").first()).toContainText("T6");
  await list.evaluate((el) => { el.scrollTop = 0; }); // onScroll loads older threads
  await sleep(700);
  expect(await threadsNow()).toBeGreaterThan(30); // older page prepended
  const scrollTop = await list.evaluate((el) => el.scrollTop);
  expect(scrollTop, "scrollTop moved down from 0").toBeGreaterThan(20);
  // T0 is now first in the DOM, above the viewport
  await expect(panel.locator("[data-testid=comment-thread]").first()).toContainText("T0");

  // everything is loaded, so load-older disappears
  await expect(panel.locator("[data-testid=comment-load-older]")).toHaveCount(0);
  expect(await threadsNow()).toBe(36);

  // replying to an old thread moves it to the bottom
  const t6 = panel.locator("[data-testid=comment-thread]", { hasText: "T6" }).first();
  await t6.locator("[data-testid=comment-reply]").click();
  await panel.locator("[data-testid=comment-input]").last().fill("bump T6");
  await panel.locator("[data-testid=comment-submit]").last().click();
  await sleep(700);
  await expect(panel.locator("[data-testid=comment-thread]").last(), "the replied-to thread moved to the bottom").toContainText("bump T6");

  expect(errors, errors.join(" | ")).toHaveLength(0);
});
