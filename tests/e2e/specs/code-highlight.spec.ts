import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A fence with a known language is syntax-highlighted. The parser is imported on first use,
// so poll for the token spans.
test("fenced code block is syntax-highlighted (token spans appear)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "code");
  await enterEdit(page);

  await page.click("[data-pane=preview] .cm-content");
  for (const line of ["```js", 'const greeting = "hello";', "function add(a, b) { return a + b; }", "```", "below"]) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  await sleep(300);

  await expect.poll(
    () => page.locator("[data-pane=preview] .cm-lp-code-line span").count(),
    { timeout: 4000 },
  ).toBeGreaterThanOrEqual(3);

  // only the two content lines get the code background (the ``` lines stay plain)
  expect(await page.locator("[data-pane=preview] .cm-lp-code-line").count()).toBe(2);
});
