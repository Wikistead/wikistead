import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A failed page-tree fetch shows a retry control. Showing "No pages yet" would be the trap, since
// `pagesQ.data ?? []` mixes up error and empty. The pattern matches the first-paint route (`/pages/paint`) and branch
// reads.
const pagesTree = /\/spaces\/[^/]+\/pages(\/paint|\/branch)?(\?|$)/;

test("a failed page-tree fetch shows a retry affordance, not the empty state", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page); // signed in with the demo space, so the page tree renders

  // Make every page-tree fetch, including retries, fail.
  await page.route(pagesTree, (r) => r.fulfill({ status: 503, contentType: "application/json", body: '{"error":"down"}' }));
  await page.reload();
  await page.waitForSelector("[data-testid=sidebar], [data-testid=sidebar-toggle]");

  // The sidebar shows a Retry control (retry:3 backoff can take a few seconds).
  await expect(page.getByTestId("sidebar-pages-error")).toBeVisible({ timeout: 25000 });
  // It does not show the "No pages yet" empty state.
  await expect(page.getByText("No pages yet", { exact: false })).toHaveCount(0);
});

test("once the fetch recovers, Retry loads the tree (no manual reload needed)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);

  let fail = true;
  await page.route(pagesTree, (r) => {
    if (fail) return r.fulfill({ status: 503, contentType: "application/json", body: '{"error":"down"}' });
    return r.continue();
  });
  await page.reload();
  await page.waitForSelector("[data-testid=sidebar], [data-testid=sidebar-toggle]");
  const retry = page.getByTestId("sidebar-pages-error").getByRole("button");
  await expect(retry).toBeVisible({ timeout: 25000 });

  // Restore the endpoint and click Retry. The tree loads.
  fail = false;
  await retry.click();
  await expect(page.getByTestId("sidebar-pages-error")).toHaveCount(0, { timeout: 15000 });
});

// A placeholder-walk failure (e.g. `PlaceholderCursorTooLargeError`) shows the same retry control rather
// than falling back silently to the branch data.
test("a failed tree-placeholders fetch shows the same retry affordance", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);

  await page.route(/\/spaces\/[^/]+\/pages\/tree-placeholders(\?|$)/, (r) =>
    r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"boom"}' }));
  await page.reload();
  await page.waitForSelector("[data-testid=sidebar], [data-testid=sidebar-toggle]");

  await expect(page.getByTestId("sidebar-pages-error")).toBeVisible({ timeout: 25000 });
});
