import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A checkbox ticked while the collaboration socket is down must be reverted with an error. Leaving it
// looking saved would lose the change silently. Only the socket is refused, so HTTP keeps working.
type P = import("@playwright/test").Page;
const publishedMd = (p: P, id: string) =>
  p.evaluate(async ({ api, id }) => {
    const r = await fetch(`${api}/pages/${id}/published`, { headers: { Authorization: "Bearer dev-token" } });
    return ((await r.json()) as { publishedMd: string | null }).publishedMd;
  }, { api: PAGE_API, id });
const publish = (p: P, id: string) =>
  p.evaluate(async ({ api, id }) => {
    await fetch(`${api}/pages/${id}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, id });

test("a tick that never reached the server is reverted", async ({ browser }) => {
  test.setTimeout(180_000);
  const ctx = await newContext(browser);
  const page = await ctx.newPage();

  // publish one unchecked box with a live socket
  const pageId = await openScratch(page, "task-toggle-offline");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("- [ ] ship it");
  await sleep(600);
  await publish(page, pageId);
  expect(await publishedMd(page, pageId)).toContain("- [ ] ship it");

  // refuse the collaboration socket from here on
  await page.routeWebSocket("**/collab**", () => { /* never connected upstream */ });
  await page.reload();
  await sleep(3000);

  const box = page.getByTestId("task-checkbox").first();
  await expect(box, "the published surface still renders without a live document").toBeVisible();
  await expect(box, "the box starts unchecked").not.toBeChecked();
  await expect(box, "the box is enabled").toBeEnabled();

  await box.click();
  await expect(box, "the unsaved tick is reverted").not.toBeChecked({ timeout: 15_000 });
  // the revert needs a message, or it looks like a missed click
  await expect(page.locator('[data-sonner-toast][data-type="error"]'), "an error is shown").toBeVisible();

  expect(await publishedMd(page, pageId), "nothing was stored")
    .toContain("- [ ] ship it");
  await ctx.close();
});
