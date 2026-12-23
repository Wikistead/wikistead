import { test, expect } from "@playwright/test";
import { openScratch, createScratchPage, enterEdit, sleep, publishAndWait } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A hand-written link to another page (`[label](/p/<id>)`) previews like a title auto-link: after ~400ms
// of hover a card in the CM tooltip layer shows the target's space, title and excerpt. The caret on the
// link opens the same card, and Esc closes it while the editor keeps the keyboard.
const RUN = Date.now().toString(36);

test("a markdown /p/ link previews on hover and caret focus and Esc closes it", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const target = `Preview Target ${RUN}`;
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const targetId = await createScratchPage(page, target);
  await page.goto(`/p/${targetId}?edit=1`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(600); // let the collab doc sync before typing (see title-links)
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("preview excerpt body");
  await publishAndWait(page, targetId, "preview excerpt body");

  await openScratch(page, "link-hover");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`see [the linked page](/p/${targetId}) here\n\nbot\n`);
  await sleep(600);
  await page.getByText("bot").click(); // caret off the link line so the link renders

  const link = page.locator("[data-pane=preview] .cm-lp-link", { hasText: "the linked page" }).first();
  await expect(link).toBeVisible();
  await link.hover();
  const card = page.getByTestId("title-link-card");
  await expect(card).toBeVisible({ timeout: 5000 });
  await expect(card).toContainText(target);
  await expect(card).toContainText("preview excerpt body");
  await expect(card.getByTestId("link-card-space")).not.toBeEmpty();
  // It is a CM tooltip inside the editor's tooltip layer.
  expect(await page.locator("[data-pane=preview] .cm-tooltip [data-testid=title-link-card]").count()).toBe(1);

  // Moving the pointer away closes the card.
  await page.mouse.move(5, 5);
  await expect(card).toHaveCount(0, { timeout: 3000 });

  // Keyboard: caret onto the link line, then onto the link text.
  await page.getByText("bot").click();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Home");
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
  await expect(card).toBeVisible({ timeout: 5000 });
  await expect(card).toContainText(target);
  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0, { timeout: 3000 });
  // After Esc, typing still goes into the doc.
  await page.keyboard.press("End");
  await page.keyboard.insertText(" after");
  await expect(page.locator("[data-pane=preview] .cm-content")).toContainText("after");
});
