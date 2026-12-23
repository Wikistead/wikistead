import { test, expect, type Page } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Find and replace on the live-preview surface. Under vim, Ctrl+F does not open the CM panel.

const srcText = async (p: Page) => {
  await p.getByTestId("displaymode-source").click();
  await sleep(250);
  return p.locator("[data-pane=preview] .cm-content").innerText();
};

test("Ctrl+F opens find and replace, highlights matches and replaces them", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "findrep-a");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("alpha one\nalpha two\nbeta three\n");
  await sleep(300);
  await page.keyboard.press("Control+f");
  const panel = page.locator(".cm-panel.cm-search");
  await expect(panel).toBeVisible();
  // Real keystrokes: fill() skips the keyup the panel listens for.
  await panel.locator("input[name=search]").pressSequentially("alpha");
  await panel.locator("input[name=search]").press("Enter");
  await sleep(300);
  expect(await page.locator(".cm-searchMatch").count()).toBeGreaterThanOrEqual(2);
  await panel.locator("input[name=replace]").fill("gamma");
  await panel.locator("button[name=replaceAll]").click();
  await sleep(300);
  await page.keyboard.press("Escape");
  const s = await srcText(page);
  expect(s).toContain("gamma one");
  expect(s).toContain("gamma two");
  expect(s).not.toContain("alpha");
});

test("under vim Ctrl+F does not open the CM search panel", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "findrep-vim");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("delta line\n");
  await sleep(200);
  await page.keyboard.press("Control+Alt+v"); // vim on
  await sleep(300);
  await page.keyboard.press("Escape"); // normal mode
  await page.keyboard.press("Control+f");
  await sleep(300);
  await expect(page.locator(".cm-panel.cm-search")).toHaveCount(0);
  // vim's own `/` search still works.
  await page.keyboard.type("/delta");
  await sleep(200);
  await expect(page.locator(".cm-vim-panel, .cm-panel").first()).toBeVisible();
});

// The CM search panel follows the UI language through the phrases facet.
test("the search panel is localized", async ({ browser }) => {
  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  await page.addInitScript(() => localStorage.setItem("wks.lang", "ja"));
  await openScratch(page, "findrep-i18n");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("alpha one\n");
  await sleep(200);
  await page.keyboard.press("Control+f");
  const panel = page.locator(".cm-panel.cm-search");
  await expect(panel).toBeVisible();
  // Buttons and checkbox labels are translated.
  await expect(panel.locator("button[name=next]")).toHaveText("次へ");
  await expect(panel.locator("button[name=prev]")).toHaveText("前へ");
  await expect(panel.locator("button[name=replaceAll]")).toHaveText("すべて置換");
  await expect(panel).toContainText("大文字小文字を区別");
  await expect(panel.locator("input[name=search]")).toHaveAttribute("placeholder", "検索");
});
