import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep, enterHideMarks, setHideMarks } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// WYSIWYG is the hide-marks setting. The shared dev member holds it, so reset it.
test.afterEach(async () => { await setHideMarks(false); });

// In WYSIWYG, arrow keys step by visible character: hidden markers and link URLs cost no extra
// presses. Caret stops are counted through window.__lpSel.
async function pressesToCross(page: any): Promise<number[]> {
  await page.locator("[data-pane=preview] .cm-line").first().click({ force: true });
  await page.keyboard.press("Home");
  await sleep(120);
  const head = () => page.evaluate(() => (window as any).__lpSel?.head ?? -1);
  const heads: number[] = [await head()];
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press("ArrowRight");
    const h = await head();
    if (h === heads[heads.length - 1]) break; // reached end of line
    heads.push(h);
  }
  return heads;
}

test("WYSIWYG arrows cross a link line by visible character", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "wys-motion");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("x [hoge](https://ex.test/pq) y"); // visible "x hoge y" = 8 chars
  await sleep(300);
  await enterHideMarks(page);
  await sleep(400);
  const heads = await pressesToCross(page);
  // 8 visible chars give 9 caret stops. Allow ±1
  expect(heads.length).toBeGreaterThanOrEqual(8);
  expect(heads.length).toBeLessThanOrEqual(10);
});

test("WYSIWYG arrows cross bold marks by visible character", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "wys-motion-bold");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("a **bold** b"); // visible "a bold b" = 8 chars
  await sleep(300);
  await enterHideMarks(page);
  await sleep(400);
  const heads = await pressesToCross(page);
  expect(heads.length).toBeGreaterThanOrEqual(8);
  expect(heads.length).toBeLessThanOrEqual(10);
});
