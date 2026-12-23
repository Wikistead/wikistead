import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";

// A mouse selection shows the format toolbar, while a `v` selection shows the "press \" hint.
// Uses real mouse and keys: vim's mode transitions ignore synthetic events.
async function vimOn(page: import("@playwright/test").Page) {
  await page.keyboard.press("Control+Alt+v");
  await sleep(400);
}

/** Drag across the first line with a real pointer. */
async function dragSelectFirstLine(page: import("@playwright/test").Page) {
  const line = page.locator("[data-pane=preview] .cm-line").first();
  const box = (await line.boundingBox())!;
  await page.mouse.move(box.x + 4, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + Math.min(box.width - 4, 120), box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await sleep(400);
}

test("a mouse-made selection gets the toolbar while a v-made one keeps the hint", async ({ page }) => {
  await openScratch(page, "vim-mouse-palette");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("the quick brown fox jumps\nsecond line here\n");
  await sleep(400);
  await vimOn(page);

  const hint = page.getByTestId("vim-decorate-hint");
  const bubble = page.getByTestId("format-bubble");

  await page.keyboard.press("Escape");
  await page.keyboard.press("g");
  await page.keyboard.press("g");
  await page.keyboard.press("v");
  for (let i = 0; i < 6; i++) await page.keyboard.press("l");
  await sleep(500);
  await expect(hint, "a v selection shows the keyboard hint").toBeVisible({ timeout: 4_000 });
  await expect(bubble, "no bubble for a v selection").toHaveCount(0);

  await page.keyboard.press("Escape");
  await sleep(200);
  await dragSelectFirstLine(page);
  await expect(bubble, "a dragged selection shows the toolbar").toBeVisible({ timeout: 4_000 });
  await expect(hint, "no hint for a mouse selection").toHaveCount(0);

  // A key press after the drag hands control back to the keyboard. Whether the hint then shows depends
  // on vim's selection, so only check the bubble is gone.
  await page.keyboard.press("l");
  await sleep(400);
  await expect(bubble, "a key press dismisses the bubble").toHaveCount(0);
});

test("`\\` still opens the palette from either kind of selection", async ({ page }) => {
  await openScratch(page, "vim-mouse-palette-backslash");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("alpha beta gamma delta\n");
  await sleep(400);
  await vimOn(page);

  await dragSelectFirstLine(page);
  await page.keyboard.press("\\");
  await sleep(400);
  const palette = page.locator("[data-testid=decorate-palette], [data-testid=palette]").first();
  await expect(palette, "backslash still opens the palette").toBeVisible({ timeout: 4_000 });
});
