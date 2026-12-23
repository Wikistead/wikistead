import { test, expect } from "@playwright/test";
import { openDemo, publishAndWait, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);
// Recent Changes, the cross-space feed: member-only, with every event view-filtered on the server. Patrol
// controls are in the review queue, and a member's own publish has no "unreviewed" mark.
test("Recent Changes lists published events, with no patrol controls on the page", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  const title = `RC-${Date.now().toString(36)}`;
  const id = await page.evaluate(async ({ api, title }) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
    return ((await r.json()) as { id: string }).id;
  }, { api: PAGE_API, title });
  // Write and publish to create a page.published event.
  await page.goto(`/p/${id}?edit=1`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("recent changes body");
  await publishAndWait(page, id, "recent changes body");

  await page.goto("/changes");
  await expect(page.getByTestId("recent-changes-page")).toBeVisible();
  // The published page appears in the feed.
  const list = page.getByTestId("recent-changes-list");
  await expect(list).toContainText(title, { timeout: 8000 });

  const item = page.getByTestId("recent-changes-item").filter({ hasText: title }).first();
  await expect(item).toBeVisible();
  // No patrol button, no filter, and no "unreviewed" mark.
  await expect(item.getByRole("button", { name: /review/i })).toHaveCount(0);
  await expect(page.getByTestId("recent-changes-unpatrolled")).toHaveCount(0);
  await expect(item.locator('[data-testid^="recent-changes-unreviewed-"]')).toHaveCount(0);
});
