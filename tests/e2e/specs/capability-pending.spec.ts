import { test, expect } from "@playwright/test";
import { openScratch, createScratchPage, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// While page capability is loading, the edit slot holds an inert placeholder instead of
// collapsing to view-only.
test("the edit affordance does not vanish while an editable page's capability is loading", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const id = await createScratchPage(page, `cap-pending-${Date.now().toString(36)}`);

  // hold the page fetch open so the pending state is observable
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  let handled = false;
  await page.route(`**/api/pages/${id}`, async (route) => {
    if (handled) return route.continue(); // later polls pass through
    handled = true;
    await gate;
    await route.continue();
  });

  await page.goto(`/p/${id}`);
  await expect(page.locator("[data-testid=edit-toggle-pending]"), "the edit slot is reserved while capability loads")
    .toBeVisible({ timeout: 8000 });
  await expect(page.locator("[data-testid=edit-toggle]"), "the real button is not shown yet")
    .toHaveCount(0);

  release();
  await expect(page.locator("[data-testid=edit-toggle]"), "an editable page resolves to a real edit button")
    .toBeVisible({ timeout: 8000 });
  await expect(page.locator("[data-testid=edit-toggle-pending]"), "the placeholder is gone").toHaveCount(0);
});

test("the placeholder does not linger once capability resolves", async ({ browser }) => {
  // a second context is still the dev user, so this only checks the placeholder goes away
  const owner = await (await newContext(browser)).newPage();
  await openScratch(owner, `cap-view-${Date.now().toString(36)}`);
  const viewer = await (await newContext(browser)).newPage();
  const vid = await createScratchPage(viewer, `cap-resolve-${Date.now().toString(36)}`);
  await viewer.goto(`/p/${vid}`);
  await viewer.waitForSelector("[data-pane=preview] .cm-content, [data-testid=page-empty]", { timeout: 10000 });
  await sleep(500);
  await expect(viewer.locator("[data-testid=edit-toggle-pending]"), "the placeholder does not linger after resolve")
    .toHaveCount(0);
});
