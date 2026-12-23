import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Dead-link marking queries only visible links, so a link far below the fold must still be struck
// once scrolled into view. Real browser, because the viewport has to change.
test("a dead link below the fold is struck once scrolled into view", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");

  await openScratch(page, "dead-link-viewport");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // 300 filler lines keep the far link outside the initial viewport.
  const filler = Array.from({ length: 300 }, (_, i) => `filler line ${i}`).join("\n");
  await page.keyboard.insertText(
    `[near](/p/does-not-exist-near)\n\n${filler}\n\n[far](/p/does-not-exist-far)\n\nend\n`,
  );
  await sleep(400);

  const dead = page.locator("[data-pane=preview] .cm-lp-link-dead");
  // Scroll back to the near link and wait for the first batch.
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("ArrowDown");
  await sleep(200);
  await expect.poll(async () => await dead.allInnerTexts(), { timeout: 8000 }).toContain("near");

  // Scrolling to the far link must be enough to mark it.
  await page.keyboard.press("Control+End");
  await sleep(300);
  await expect
    .poll(async () => await dead.allInnerTexts(), { timeout: 8000 })
    .toContain("far");
});
