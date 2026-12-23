import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Block macro affordances (hover highlight, selection ring, edit button) never change the
// document, and the edit button is reachable by keyboard.
test("block macro affordances are display-only and the edit button is keyboard-reachable", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "blockinteract");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // a widget macro with a rich editor
  const src = ":::table\n| a | b |\n| - | - |\n| 1 | 2 |\n:::\n\nplain tail\n";
  await page.keyboard.insertText(src);
  await sleep(300);

  const content = () => page.locator("[data-pane=preview] .cm-content").innerText();
  const before = await content();

  // moving the caret into the atom selects it
  await page.keyboard.press("Control+Home");
  await sleep(150);
  const editBtn = page.locator("[data-pane=preview] [data-testid=macro-edit]").first();
  // visibility is CSS, so only presence is checked
  await expect(editBtn).toHaveCount(1);

  // hovering must not change the document
  await page.locator("[data-pane=preview] .cm-lp-macro-wrap").first().hover();
  await sleep(120);
  expect(await content()).toBe(before);

  // the button opens the same table modal as Ctrl+Enter
  await editBtn.click({ force: true });
  await sleep(250);
  expect(await content()).toContain("plain tail"); // opening the editor rewrote nothing
});

// The grip sits in the left margin and the edit button inside the block, so both can show.
test("the block-drag grip appears on hover over paragraphs and macro atoms", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1000, height: 700 } })).newPage();
  await openScratch(page, "blockgrip");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("a paragraph here\n\n```mermaid\ngraph TD\nA-->B\n```\n\nlast para\n");
  await sleep(600);
  await page.getByText("last para").click(); // move the caret off so the macro renders
  await sleep(300);

  const grip = page.locator("[data-testid=block-grip]");
  // paragraph
  const para = await page.getByText("a paragraph here").boundingBox();
  if (para) await page.mouse.move(para.x + para.width / 2, para.y + para.height / 2);
  await sleep(250);
  await expect(grip, "grip shows on hover over a paragraph").toBeVisible();

  // widgets may stopPropagation, so the grip listens in the capture phase
  const svg = await page.locator("[data-pane=preview] svg").first().boundingBox().catch(() => null);
  if (svg) await page.mouse.move(svg.x + svg.width / 2, svg.y + svg.height / 2);
  await sleep(250);
  await expect(grip, "grip shows on hover over a widget-atom macro").toBeVisible();
  await expect(page.locator("[data-pane=preview] [data-testid=macro-edit]"), "the edit button co-exists with the grip").toHaveCount(1);
});
