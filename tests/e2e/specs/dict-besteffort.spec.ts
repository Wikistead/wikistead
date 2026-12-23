import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A failing title dictionary is not retried in the foreground, and the /published poll stops after a
// 404. Both are checked by counting requests.

test("a failing title dictionary is fetched once per mount", async ({ browser }) => {
  const page: Page = await (await newContext(browser)).newPage();
  let dictCalls = 0;
  await page.route(/\/title-dictionary(\?|$)/, (r) => {
    dictCalls++;
    return r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"deadline"}' });
  });
  await openScratch(page, "dict-failure");
  await enterEdit(page); // the dictionary hook mounts twice: view surface, then editor
  await sleep(4000); // long enough for a retry to fire
  // One fetch per mount (view and editor), with no retries.
  expect(dictCalls, "one fetch per mount, no retries").toBe(2);
  // The editor stays usable.
  await expect(page.locator("[data-pane=preview] .cm-content")).toBeVisible();
});

test("the /published poll stops after a 404", async ({ browser }) => {
  const page: Page = await (await newContext(browser)).newPage();
  let pubCalls = 0;
  page.on("response", (r) => {
    if (/\/pages\/no-such-page-poll\/published(\?|$)/.test(r.url())) pubCalls++;
  });
  await page.goto("/p/no-such-page-poll");
  await sleep(2500); // initial fetch plus the default retry
  const early = pubCalls;
  expect(early).toBeGreaterThanOrEqual(1);
  await sleep(6000); // several 1.5s poll intervals
  expect(pubCalls, "no further polls after the 404").toBe(early);
});
