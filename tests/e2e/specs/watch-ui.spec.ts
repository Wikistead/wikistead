import { test, expect } from "@playwright/test";
import { openScratch, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Watch management UI: the watch item in the page menu, the bell and /watches list (mute, unwatch),
// and the notification settings tab.

test("watching from the page menu, then muting and unwatching from the list", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const title = `watch-ui-${Date.now()}`;
  await openScratch(page, title);

  await page.getByTestId("page-overflow-trigger").click();
  await expect(page.getByTestId("watch-toggle")).toBeVisible();
  await page.getByTestId("watch-toggle").click();
  await sleep(400);

  await page.getByTestId("notification-bell").click();
  await expect(page.getByTestId("notification-watching")).toBeVisible();
  await expect(page.getByTestId("notification-read-all")).toBeVisible(); // may be disabled at 0 unread
  await page.getByTestId("notification-watching").click();
  await expect(page).toHaveURL(/\/watches$/);
  const row = page.locator("[data-testid=watch-row]", { hasText: title }).first();
  await expect(row, "the watched page appears with its resolved title").toBeVisible();

  await row.getByTestId("watch-mask-toggle").click();
  await expect(page.getByTestId("watch-mask-editor")).toBeVisible();
  await expect(page.getByTestId("watch-mask-page.published")).toBeChecked(); // an empty mask means all types
  await row.getByTestId("watch-mute-toggle").click();
  await expect(row.getByTestId("watch-mute-toggle")).toHaveAttribute("aria-pressed", "true", { timeout: 5000 });
  await row.getByTestId("watch-unwatch").click();
  await expect(page.locator("[data-testid=watch-row]", { hasText: title })).toHaveCount(0, { timeout: 5000 });
});

// The menu no longer offers subtree or space watches, but existing ones stay listed and removable.
// Create them through the API and manage them in the UI.
test("pre-existing subtree + space watches stay listed and manageable", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const title = `watch-scope-${Date.now()}`;
  const pageId = await openScratch(page, title);
  const spaceId = await page.evaluate(async ({ id, api }) => {
    const r = await fetch(`${api}/pages/${id}`, { headers: { Authorization: "Bearer dev-token" } });
    return (await r.json()).spaceId as string;
  }, { id: pageId, api: PAGE_API });
  await page.evaluate(async ({ pageId, spaceId, api }) => {
    const post = (body: unknown) =>
      fetch(`${api}/watches`, {
        method: "POST",
        headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    await post({ resourceType: "subtree", resourceId: pageId });
    await post({ resourceType: "space", resourceId: spaceId });
  }, { pageId, spaceId, api: PAGE_API });

  await page.goto("/watches");
  const sub = page.locator("[data-testid=watch-row]", { hasText: title }).first();
  await expect(sub, "the subtree watch resolves the anchor page's title").toBeVisible();
  await expect(sub).toContainText(/Page \+ subpages|ページ＋配下/);
  const rows = page.locator("[data-testid=watch-row]");
  await expect(rows.filter({ hasText: /Space|スペース/ }).first(), "the space watch is listed").toBeVisible();
  // They can also be removed here.
  for (let i = 0; i < 6; i++) {
    const target = rows.filter({ hasText: new RegExp(`${title}|Space|スペース`) }).first();
    if ((await target.count()) === 0) break;
    await target.getByTestId("watch-unwatch").click();
    await sleep(300);
  }
  await expect(rows.filter({ hasText: title })).toHaveCount(0);
});

test("the account notifications tab persists the enable switch + default mask", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await page.goto("/settings/account/notifications");
  await expect(page.getByTestId("notifications-enabled")).toBeVisible();
  await expect(page.getByTestId("notifications-enabled")).toBeChecked(); // permissive default

  // Uncheck one type, check it persists, then restore.
  await page.getByTestId("default-mask-comment.created").click();
  await sleep(500);
  await page.reload();
  await expect(page.getByTestId("default-mask-comment.created")).not.toBeChecked();
  await expect(page.getByTestId("default-mask-page.published")).toBeChecked(); // others stay on
  await page.getByTestId("default-mask-comment.created").click(); // restore all-on
  await sleep(500);
  await page.reload();
  await expect(page.getByTestId("default-mask-comment.created")).toBeChecked();
});
