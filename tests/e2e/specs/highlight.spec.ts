import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Highlight (`==text==`) in the editor: with the caret away the `==` hide and the run gets
// .cm-lp-highlight. With the caret on the line the `==` show. Other renderers are unit-tested.
test(":::highlight `==text==` styles a mark and hides the `==` when the caret is away", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "hl");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("before ==foo== after\n\nsecond line\n");
  await sleep(300);
  // Caret on the last line, so the highlight line's delimiters are hidden.
  await page.keyboard.press("Control+End");
  await sleep(300);

  const mark = page.locator("[data-pane=preview] .cm-lp-highlight").first();
  await expect(mark).toHaveText("foo");
  const shown = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(shown).toContain("before foo after"); // `==` delimiters hidden around the styled run
  expect(shown).not.toContain("==foo=="); // raw delimiters not shown when the caret is away
});

// `==` next to **bold** with no spaces (`word==**bold**==word`) still highlights and hides the `==`.
test("highlight opens next to bold with no surrounding spaces (word==**bold**==word)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "hl-bold");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("前後あり==**太字**==つづき\n\nsecond line\n");
  await sleep(300);
  await page.keyboard.press("Control+End"); // caret away from the highlight line
  await sleep(300);

  // The editor uses classed spans (.cm-lp-highlight / .cm-lp-strong) in place of <mark>/<strong>.
  const mark = page.locator("[data-pane=preview] .cm-lp-highlight").first();
  await expect(mark).toBeVisible();
  await expect(mark).toContainText("太字"); // the highlighted run holds the bold text
  expect(await page.locator("[data-pane=preview] .cm-lp-strong").count(), "the bold is still styled inside").toBeGreaterThan(0);
  const shown = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(shown).toContain("前後あり太字つづき"); // `==` hidden, bold rendered
  expect(shown).not.toContain("=="); // the raw `==` does not leak
});
