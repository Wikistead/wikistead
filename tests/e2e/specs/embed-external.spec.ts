import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

const vimInsert = (p: import("@playwright/test").Page) => p.evaluate(() => (window as unknown as { __lpVimInsert?: boolean }).__lpVimInsert === true);

// Inserting embed-external through its URL modal leaves vim in normal mode on the rendered atom, and
// Ctrl+Enter reopens the modal.
test("vim /embed-external selects the atom and Ctrl+Enter reopens the modal", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "embed-external");
  await enterEdit(page);
  await page.getByTestId("vim-toggle").click();
  await expect(page.getByTestId("vim-toggle")).toHaveAttribute("aria-pressed", "true");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("i"); // the slash palette needs insert mode
  await page.keyboard.type("/embed");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.click('[data-testid="slash-item-macro:embed-external"]');

  await expect(page.getByTestId("embed-url-input")).toBeVisible();
  await page.getByTestId("embed-url-input").fill("https://example.com/watch");
  await page.getByTestId("embed-url-save").click();
  await expect(page.getByTestId("embed-url-input")).toHaveCount(0);
  await sleep(300);

  // The block renders as a widget.
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).not.toContain(":::embed-external");
  // Vim is back in normal mode with the caret on the atom.
  expect(await vimInsert(page), "vim dropped back to normal after the modal insert").toBe(false);
  const sel = await page.evaluate(() => {
    const pane = document.querySelector("[data-pane=preview]") as HTMLElement | null;
    const view = pane?.querySelector(".cm-editor") as HTMLElement | null;
    const fat = pane?.querySelector(".cm-fat-cursor") as HTMLElement | null;
    const cs = fat ? getComputedStyle(fat) : null;
    const w = window as unknown as { __lpHeadLine?: number; __lpBlocks?: { fromLine: number; toLine: number }[] };
    const h = w.__lpHeadLine ?? -1;
    return {
      headLine: h,
      onBlock: (w.__lpBlocks ?? []).some((b) => b.fromLine <= h && h <= b.toLine),
      // A selected embed hides the fat cursor through editorAttributes, which survives CM's focus
      // rebuild. Either suppressor class is acceptable.
      suppressed:
        (view?.classList.contains("cm-atomsel-hide-fatcursor") ?? false) ||
        (view?.classList.contains("cm-wys-blank-fatcursor") ?? false),
      fatGlyphColor: cs?.color ?? null,
      fatBg: cs?.backgroundColor ?? null,
    };
  });
  expect(sel.headLine, "the caret is on the atom's opening line").toBe(1);
  expect(sel.onBlock, "the caret's line is inside the rendered macro block (the card), not a bare line").toBe(true);
  expect(sel.suppressed, "a fat-cursor suppression class is on the editor (atomsel or blank)").toBe(true);
  expect(sel.fatGlyphColor, "the fat cursor glyph is transparent").toBe("rgba(0, 0, 0, 0)");
  expect(sel.fatBg, "the fat cursor background is transparent").toBe("rgba(0, 0, 0, 0)");

  // Ctrl+Enter reopens the modal with the current URL instead of revealing raw.
  await page.keyboard.press("Control+Enter");
  await expect(page.getByTestId("embed-url-input")).toBeVisible({ timeout: 4000 });
  await expect(page.getByTestId("embed-url-input")).toHaveValue("https://example.com/watch");
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).not.toContain(":::embed-external");
  await page.keyboard.press("Escape"); // close without changing the target
  await expect(page.getByTestId("embed-url-input")).toHaveCount(0);
});
