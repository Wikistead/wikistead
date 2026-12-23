import { test, expect } from "@playwright/test";
import { openDemo, openScratch, enterEdit, sleep } from "../helpers";

const content = (p: import("@playwright/test").Page) => p.locator("[data-pane=preview] .cm-content").innerText();

// Right-click context menu on the editable surface, for selections, links and no selection.
// Read-only surfaces keep the native menu.
test("right-click on a selection offers formatting and clipboard actions", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await openScratch(page, "ctx-sel");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("hello world");

  // select "hello"
  await page.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowRight");

  await page.click("[data-pane=preview] .cm-content", { button: "right" });
  const menu = page.getByTestId("context-menu");
  await expect(menu).toBeVisible();
  for (const id of ["bold", "italic", "strike", "code", "link", "copy", "cut", "paste", "clearformat"]) {
    await expect(page.getByTestId(`ctx-item-${id}`)).toBeVisible();
  }
  await page.getByTestId("ctx-item-bold").click();
  await sleep(150);
  await expect(menu).toHaveCount(0);
  expect(await content(page)).toContain("**hello**");
});

test("right-click with no selection offers paste and Insert, and Esc dismisses", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await openScratch(page, "ctx-plain");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("abc");
  await page.keyboard.press("Home"); // caret at line start with no selection, away from any link

  await page.click("[data-pane=preview] .cm-content", { button: "right" });
  await expect(page.getByTestId("context-menu")).toBeVisible();
  await expect(page.getByTestId("ctx-item-insert")).toBeVisible();
  await expect(page.getByTestId("ctx-item-paste")).toBeVisible();
  expect(await page.getByTestId("ctx-item-bold").count()).toBe(0);

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("context-menu")).toHaveCount(0);

  // Insert opens the slash palette (the caret is at line start).
  await page.click("[data-pane=preview] .cm-content", { button: "right" });
  await page.getByTestId("ctx-item-insert").click();
  await expect(page.getByTestId("slash-palette")).toBeVisible();
});

test("right-click on a link offers Edit link and selects the URL", async ({ page }) => {
  await openScratch(page, "ctx-link");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("[site](http://example.com)");
  await page.keyboard.press("Enter"); // caret moves to a new line so the link line renders
  await sleep(150);
  const link = page.locator("[data-pane=preview] .cm-lp-link").first();
  await expect(link).toBeVisible();

  await link.click({ button: "right" });
  await expect(page.getByTestId("context-menu")).toBeVisible();
  const edit = page.getByTestId("ctx-item-editlink");
  await expect(edit).toBeVisible();
  await edit.click();
  await sleep(150);
  const sel = await page.evaluate(() => {
    const s = (window as Window & { __lpSel?: { from: number; to: number } }).__lpSel;
    return s ? s.to - s.from : 0;
  });
  expect(sel).toBeGreaterThan(0);
});

test("a read-only surface keeps the native menu", async ({ page }) => {
  await openDemo(page); // rendered (read-only) surface
  await page.click("[data-pane=preview] .cm-content", { button: "right" });
  await sleep(150);
  expect(await page.getByTestId("context-menu").count()).toBe(0);
});
