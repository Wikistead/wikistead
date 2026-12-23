import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep, enterReading } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The mermaid/plantuml editUI source pane fits a short source: the host clearance (4.5rem padding-bottom
// and the header-band top) does not apply to the nested editor (tokens.css), so a one-line pane is under
// 70px.
test("the mermaid editUI source pane hugs a 1-line source (<70px)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "mermaid-hug"); await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```mermaid\nflowchart TD\n```\n\nbelow\n"); // a one-line source
  await sleep(700);
  await page.getByText("below", { exact: true }).click(); await sleep(200); // caret out so the atom renders
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").hover(); await sleep(150);
  await page.locator("[data-pane=preview] [data-testid=macro-edit]").first().click({ force: true });
  await sleep(400);
  const src = page.locator("[data-pane=preview] .cm-lp-mermaid-edit-src");
  await expect(src).toBeVisible();
  const h = await src.evaluate((el) => Math.round(el.getBoundingClientRect().height));
  expect(h, `mermaid source pane must hug the content, not the leaked clearance (was ${h}px)`).toBeLessThan(70);
});

// The ×-slot padding exists only in edit mode, where both tabs reserve it. Reading has no ×, so its tabs
// are symmetric and narrower.
test("edit tabs reserve the × slot and Reading does not", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tab-width"); await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::tabs\n:::tab[Alpha]\na\n:::\n:::tab[Beta]\nb\n:::\n::::\n\nbot\n");
  await sleep(700);
  await page.getByText("bot", { exact: true }).click(); await sleep(200);
  const prEdit = await page.locator("[data-pane=preview] .cm-lp-tab").evaluateAll((els) =>
    els.map((el) => parseFloat(getComputedStyle(el).paddingRight)));
  expect(prEdit.length).toBe(2);
  expect(Math.abs(prEdit[0] - prEdit[1]), "edit-surface ×-slot is uniform across tabs").toBeLessThanOrEqual(0.5);
  // Reading: no ×, so symmetric and narrower padding.
  await enterReading(page); // reading is view mode (publish, then view)
  await sleep(400);
  const read = await page.locator("[data-pane=preview] .cm-lp-tab", { hasText: "Alpha" }).first().evaluate((el) => ({
    pl: parseFloat(getComputedStyle(el).paddingLeft),
    pr: parseFloat(getComputedStyle(el).paddingRight),
  }));
  expect(Math.abs(read.pr - read.pl), `Reading tab padding symmetric (pl=${read.pl} pr=${read.pr})`).toBeLessThanOrEqual(0.5);
});

// An empty column stretches to the row height, so its whole box is clickable next to a tall neighbour.
test("an empty column follows the row height (clickable full height)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "empty-col"); await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // Left column tall, right column empty.
  await page.keyboard.insertText("top\n\n::::columns\n:::column\nL1\n\nL2\n\nL3\n\nL4\n:::\n:::column\n:::\n::::\n\nbot\n");
  await sleep(800);
  await page.getByText("bot", { exact: true }).click(); await sleep(300);
  const cols = page.locator("[data-pane=preview] [data-testid=macro-columns] .cm-lp-column");
  const heights = await cols.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));
  expect(heights.length).toBe(2);
  const [tall, empty] = heights;
  expect(empty, `empty column height ${empty} should follow the tall column ${tall}`).toBeGreaterThan(tall * 0.7);
  // The empty column has the hint class and a hover outline.
  const emptyCol = page.locator("[data-pane=preview] .cm-lp-column-empty").first();
  await expect(emptyCol).toHaveCount(1);
  await emptyCol.hover(); await sleep(150);
  const outline = await emptyCol.evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(outline, "empty column shows a hover affordance outline").toBe("dashed");
});
