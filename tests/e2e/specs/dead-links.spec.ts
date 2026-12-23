import { test, expect } from "@playwright/test";
import { openScratch, createScratchPage, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// An internal link to a page the viewer cannot see (deleted, private or nonexistent) is struck
// through. Display-only: the source is unchanged.
test("only a dead internal link is struck through and the source stays unchanged", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const alive = await createScratchPage(page, "Alive Target"); // created by dev-user, so viewable

  await openScratch(page, "dead-link-host");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // A trailing line keeps the caret off the link lines, which would otherwise show raw Markdown.
  await page.keyboard.insertText(`[alive](/p/${alive})\n\n[dead](/p/does-not-exist-00000000)\n\nend\n`);
  await sleep(400);
  await page.keyboard.press("Control+End");
  await sleep(200);

  const deadMark = page.locator("[data-pane=preview] .cm-lp-link-dead");
  // The lookup is asynchronous, so poll.
  await expect.poll(async () => (await deadMark.count()) > 0, { timeout: 6000 }).toBe(true);
  await expect(deadMark).toHaveText("dead");
  expect(await deadMark.allInnerTexts()).not.toContain("alive");

  // Revealing the line shows the unchanged source.
  await page.locator("[data-pane=preview] .cm-content").getByText("dead", { exact: false }).first().click();
  await sleep(200);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("/p/does-not-exist-00000000");
});
