import { test, expect } from "@playwright/test";
import { openDemo, createScratchPage, PAGE_API, openShareDialog, choosePageMenuItem } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The share dialog never outgrows the viewport: header and footer fixed, one scrolling body. Tested with
// a dozen grants.
test("the dialog with 12 grants fits the viewport with Close reachable and a scrolling body", async ({ page }) => {
  await openDemo(page);
  const pageId = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: "perms layout page" }),
    });
    const id = (await r.json()).id as string;
    // Twelve grants through the API. These are groups, because `assertGranteeIsMember`
    // rejects a sub that belongs to no member.
    for (let i = 0; i < 12; i++) {
      const res = await fetch(`${api}/pages/${id}/access`, {
        method: "POST",
        headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify({ grantee: `group:layout-grantee-${i}#member`, relation: "view" }),
      });
      // Fail here if seeding is refused, so the cause is not mistaken for a dialog height problem.
      if (!res.ok) throw new Error(`seed grant ${i} failed: ${res.status} ${await res.text()}`);
    }
    return id;
  }, PAGE_API);

  await page.setViewportSize({ width: 1000, height: 640 }); // short viewport forces overflow
  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await openShareDialog(page); // the header's Share button
  const dialog = page.locator("[data-testid=share-dialog]");
  await expect(dialog).toBeVisible();
  await expect(page.locator("[data-testid=grant-item]").nth(10)).toHaveCount(1); // grants loaded

  const box = (await dialog.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.y, "dialog top inside the viewport").toBeGreaterThanOrEqual(0);
  expect(box.y + box.height, "dialog bottom inside the viewport").toBeLessThanOrEqual(viewport.height + 1);
  expect(box.x + box.width, "no horizontal overflow").toBeLessThanOrEqual(viewport.width + 1);

  // One scroller: the body between the fixed header and footer.
  const body = page.locator("[data-testid=share-dialog-body]");
  const scroll = await body.evaluate((el) => ({ scrollH: el.scrollHeight, clientH: el.clientHeight }));
  expect(scroll.scrollH, "the body overflows into its own scroller").toBeGreaterThan(scroll.clientH);
  const root = await dialog.evaluate((el) => ({ s: el.scrollHeight, c: el.clientHeight }));
  expect(root.s, `the dialog root is not a second scroller (scrollH ${root.s} clientH ${root.c})`).toBeLessThanOrEqual(root.c + 1);
  // The title stays put while the body scrolls.
  const title = dialog.locator("[data-slot=dialog-title]").first();
  const titleBefore = (await title.boundingBox())!;
  await body.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(150);
  const titleAfter = (await title.boundingBox())!;
  expect(Math.abs(titleAfter.y - titleBefore.y), "the header does not scroll away with the body").toBeLessThanOrEqual(4);
  // The scroller is padded so a focus ring on a flush control is not clipped.
  const padLeft = await body.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
  expect(padLeft, "body has left padding for the focus ring").toBeGreaterThanOrEqual(3);
  // The footer Done button is visible and clickable without scrolling the page.
  const done = page.getByTestId("share-done");
  await expect(done).toBeVisible();
  await done.click();
  await expect(dialog).toBeHidden();
});

// The share dialog shows the restriction count on the collapsed "Advanced settings" before it is
// opened, since acting on a "0" that is really "not loaded yet" is irreversible.
test("the share dialog reports the restriction count, and the list is in its own dialog", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await createScratchPage(page, "perm-tabs");
  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  // Restrict a group through the API (`assertGranteeIsMember` guards this route, and restricting dev-user
  // would lock the test out).
  const status = await page.evaluate(async (id) => {
    const r = await fetch(`/api/pages/${id}/restrict`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ principal: "group:restricted-e2e#member" }),
    });
    return r.status;
  }, pageId);
  expect(status, "seeding a restriction").toBeLessThan(300);

  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await openShareDialog(page); // the header's Share button
  await expect(page.locator("[data-testid=share-dialog]")).toBeVisible();

  // Restrictions are managed from the page's ⋯ menu. The share dialog only states the count.
  await expect(page.locator("[data-testid=share-dialog] [data-testid=restrict-item]"), "no restriction list in the share dialog").toHaveCount(0);
  await expect(page.locator("[data-testid=people-restricted-note]")).toContainText("1");
  await expect(page.getByTestId("share-done")).toBeInViewport();
  await page.click("[data-testid=people-restricted-open]");
  await expect(page.locator("[data-testid=page-restrictions-dialog]")).toBeVisible();
  await expect(page.locator("[data-testid=page-restrictions-dialog] [data-testid=restrict-item]")).toHaveCount(1);
});

// Freeze lives in the page's ⋯ menu and the comment audience in the share dialog. Both still apply.
test("freeze is in the page menu, the comment audience in the share dialog, and both still apply", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await createScratchPage(page, "perm-advanced");
  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await openShareDialog(page);
  await expect(page.locator("[data-testid=share-dialog]")).toBeVisible();
  await expect(page.locator("[data-testid=freeze-row]"), "no freeze in the share dialog").toHaveCount(0);
  await expect(page.locator("[data-testid=page-comment-audience]")).toHaveCount(0);
  await page.click("[data-testid=share-comments-toggle]");
  await expect(page.locator("[data-testid=page-comment-audience]")).toBeVisible();
  await page.getByTestId("share-done").click();

  await choosePageMenuItem(page, "freeze-page");
  await expect(page.locator("[data-testid=page-freeze-dialog]")).toBeVisible();
  await page.click("[data-testid=freeze-guests]");
  await expect.poll(async () => page.evaluate(async (id) => {
    const r = await fetch(`/api/pages/${id}`, { headers: { Authorization: "Bearer dev-token" } });
    return ((await r.json()) as { frozen?: string | null }).frozen ?? null;
  }, pageId), { timeout: 8000, message: "the freeze reached the server from the freeze dialog" }).toBe("guests");
  await page.getByTestId("page-freeze-done").click();
  // General access mentions the freeze.
  await openShareDialog(page);
  await expect(page.locator("[data-testid=general-access-frozen]")).toBeVisible();
});

// Radix auto-focuses the first tabbable on open, which would show a focus ring after a mouse open. The
// auto-focus is prevented. Keyboard users still Tab into the dialog.
test("a mouse open paints no focus ring and keyboard tabbing still enters the dialog", async ({ page }) => {
  await openDemo(page);
  await openShareDialog(page); // the header's Share button
  const dialog = page.locator("[data-testid=share-dialog]");
  await expect(dialog).toBeVisible();
  await expect(page.locator("[data-testid=grant-sub]")).toBeVisible(); // one invite box

  const ringed = await page.evaluate(() => !!document.querySelector("[data-testid=share-dialog] :focus-visible"));
  expect(ringed, "no ring on a mouse open").toBe(false);

  // Tabbing still reaches a control inside the dialog.
  let focusInside = false;
  for (let i = 0; i < 4 && !focusInside; i++) {
    await page.keyboard.press("Tab");
    focusInside = await page.evaluate(() => {
      const a = document.activeElement;
      return !!a && a !== document.querySelector("[data-testid=share-dialog]") && !!a.closest("[data-testid=share-dialog]");
    });
  }
  expect(focusInside, "tabbing reaches a control in the dialog").toBe(true);
});
