import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Hovering a top-level block shows a grip just left of it, and dragging the grip reorders the block
// in one Y.Text transaction.

async function seed(page: import("@playwright/test").Page) {
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("first paragraph here\n\n```mermaid\ngraph TD\nA-->B\n```\n\n:::note\ncallout body\n:::\n\nlast paragraph\n");
  await sleep(700);
  await page.getByText("last paragraph").click(); // caret off the blocks so atoms render as widgets
  await sleep(200);
}
const grip = (page: import("@playwright/test").Page) => page.locator("[data-testid=block-grip]");
const gripState = (page: import("@playwright/test").Page, blockSelectorX: number) =>
  page.evaluate((bx) => {
    const g = document.querySelector("[data-testid=block-grip]") as HTMLElement;
    const r = g.getBoundingClientRect();
    return { display: getComputedStyle(g).display, rightOfBlockLeft: r.right - bx, y: Math.round(r.y), h: Math.round(r.height) };
  }, blockSelectorX);

test("the drag grip is hidden until a block is hovered, then sits left of it", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "blockdrag-hover");
  await enterEdit(page);
  await seed(page);

  // hidden while no block is hovered
  await page.mouse.move(4, 4);
  await sleep(150);
  expect(await grip(page).evaluate((g) => getComputedStyle(g).display)).toBe("none");

  // hovering a paragraph shows the grip outside its left edge
  const para = page.getByText("first paragraph here");
  const pb = (await para.boundingBox())!;
  await page.mouse.move(pb.x + 40, pb.y + pb.height / 2);
  await sleep(200);
  const onPara = await gripState(page, pb.x);
  // the grip is `flex`, so only check that it is shown
  expect(onPara.display, "the grip is shown over a block").not.toBe("none");
  expect(onPara.rightOfBlockLeft, "grip sits at the block's left edge").toBeLessThan(12);
  expect(onPara.rightOfBlockLeft).toBeGreaterThan(-60); // adjacent to the block

  // hovering a widget atom shows it too
  const mer = page.getByTestId("macro-mermaid").first();
  const mb = (await mer.boundingBox())!;
  await page.mouse.move(mb.x + 60, mb.y + 30);
  await sleep(200);
  expect((await gripState(page, mb.x)).display, "shown over a widget block too").not.toBe("none");

  // leaving the editor hides it
  await page.mouse.move(4, 4);
  await sleep(200);
  expect(await grip(page).evaluate((g) => getComputedStyle(g).display)).toBe("none");
});

test("dragging the grip reorders the block (one Y.Text transaction)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "blockdrag-move");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("AAA first\n\nBBB second\n\nCCC third\n");
  await sleep(400);
  await page.getByText("CCC third").click();
  await sleep(150);

  // drag AAA's grip onto CCC
  const aaa = page.getByText("AAA first");
  const ab = (await aaa.boundingBox())!;
  await page.mouse.move(ab.x + 30, ab.y + ab.height / 2);
  await sleep(200);
  const g = (await grip(page).boundingBox())!;
  const ccc = page.getByText("CCC third");
  const cb = (await ccc.boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(cb.x + 20, cb.y + 4, { steps: 12 });
  await page.mouse.up();
  await sleep(300);

  const text = await page.locator("[data-pane=preview] .cm-content").innerText();
  const iA = text.indexOf("AAA"), iB = text.indexOf("BBB"), iC = text.indexOf("CCC");
  expect(iB).toBeLessThan(iA); // AAA moved below BBB
  expect(iA).toBeGreaterThanOrEqual(0); // AAA is intact
  expect(iC).toBeGreaterThanOrEqual(0);
});

// Dropping on the lower half of the last block moves to the end of the doc, even without a trailing
// blank line, and shows a bottom-edge indicator (cm-lp-block-droptarget-end).
test("drop on the last block's lower half moves a block to the very end", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "blockdrag-end");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("AAA first\n\nBBB second\n\nCCC third"); // no trailing blank line
  await sleep(400);
  await page.getByText("AAA first").click();
  await sleep(150);

  // drop BBB on the lower half of CCC
  const bb = (await page.getByText("BBB second").boundingBox())!;
  await page.mouse.move(bb.x + 30, bb.y + bb.height / 2);
  await sleep(200);
  const g = (await grip(page).boundingBox())!;
  const cb = (await page.getByText("CCC third").boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(cb.x + 20, cb.y + cb.height * 0.85, { steps: 14 }); // lower half of the last block
  await sleep(150);
  const endIndicator = await page.locator(".cm-lp-block-droptarget-end").count();
  await page.mouse.up();
  await sleep(300);

  const text = await page.locator("[data-pane=preview] .cm-content").innerText();
  const iA = text.indexOf("AAA"), iB = text.indexOf("BBB"), iC = text.indexOf("CCC");
  expect(endIndicator, "the end-of-doc drop indicator shows on the last block's bottom edge").toBeGreaterThan(0);
  expect(iA).toBeLessThan(iC); // AAA still first
  expect(iC).toBeLessThan(iB); // BBB moved to the end
});
