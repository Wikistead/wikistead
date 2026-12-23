import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

const content = (p: Page) => p.locator("[data-pane=preview] .cm-content").innerText();
const head = (p: Page) => p.evaluate(() => (window as Window & { __lpHeadLine?: number }).__lpHeadLine);
const lpSel = (p: Page) =>
  p.evaluate(() => (window as Window & { __lpSel?: { from: number; to: number } }).__lpSel);

// `\` on a vim visual selection opens the decorate palette without typing the character. It matches the
// key code so a JIS `¥` layout works too. `/` stays vim search.
test("vim visual \\ opens the decorate palette (\\ not typed) and applies a format", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "vim-bs");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("hello world");
  const before = await content(page);

  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.click("[data-pane=preview] .cm-content"); // the toggle took focus
  await page.keyboard.press("Escape");
  await page.keyboard.press("0");
  await page.keyboard.press("v");
  await page.keyboard.press("e"); // selects "hello"
  await sleep(120);

  await page.keyboard.press("\\");
  await expect(page.getByTestId("decorate-palette")).toBeVisible();
  expect(await content(page)).toBe(before); // `\` was not typed

  // same items as the toolbar
  for (const id of ["bold", "italic", "strike", "highlight", "code", "link"]) {
    await expect(page.getByTestId(`decorate-item-${id}`)).toBeVisible();
  }

  // "h" applies highlight
  await page.keyboard.press("h");
  await sleep(150);
  expect(await content(page)).toContain("==hello==");
});

// Checks selection offsets. The block cursor's position misleads, because codemirror-vim draws a forward selection's
// cursor one character right of the last one.
test("vim visual l reaches the last character and clamps at end of line", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "vim-l-eol");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("Hello world"); // offsets 0..10, `d` at 10

  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.keyboard.press("0");
  for (let i = 0; i < 9; i++) await page.keyboard.press("l"); // to offset 9

  await page.keyboard.press("v");
  await sleep(80);
  expect((await lpSel(page))?.to).toBe(10);

  await page.keyboard.press("l"); // must include `d`
  await sleep(80);
  expect(await lpSel(page)).toMatchObject({ from: 9, to: 11 });

  await page.keyboard.press("l"); // clamps at end of line
  await sleep(80);
  expect(await lpSel(page)).toMatchObject({ from: 9, to: 11 });

  // formatting wraps through the last character
  await page.keyboard.press("\\");
  await expect(page.getByTestId("decorate-palette")).toBeVisible();
  await page.keyboard.press("b");
  await sleep(150);
  expect(await content(page)).toContain("wor**ld**");
});

test("the vim visual hint shows only in visual mode and is display-only (no doc/offset change)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "vim-hint");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("hello");
  const hint = page.getByTestId("vim-decorate-hint");

  // no hint outside vim
  await page.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect(hint).toBeHidden();

  // no hint in normal mode
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await expect(hint).toBeHidden();

  // the hint appears in visual mode
  await page.keyboard.press("0");
  await page.keyboard.press("v");
  await page.keyboard.press("e");
  await sleep(120);
  const lineBefore = await head(page);
  await expect(hint).toBeVisible();
  // the hint replaces the format toolbar in vim visual
  await expect(page.getByTestId("format-bubble")).toHaveCount(0);

  // display-only: outside the editable content, so offsets and presence are unaffected
  expect(await content(page)).toBe("hello");
  expect(await page.locator("[data-pane=preview] .cm-content [data-testid=vim-decorate-hint]").count()).toBe(0);
  expect(await head(page)).toBe(lineBefore);
});
