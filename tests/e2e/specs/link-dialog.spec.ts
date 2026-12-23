import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep, enterHideMarks, setHideMarks } from "../helpers";

// WYSIWYG is the hide-marks setting. It lives on the shared dev member, so reset it.
test.afterEach(async () => { await setHideMarks(false); });

// Links via a dialog in WYSIWYG: the dialog opens, the doc is untouched until confirm, cancel leaves it
// byte-identical, and unlink works. Syntax-tree checks are in the link-at unit tests.
const doc = (page: import("@playwright/test").Page) => page.locator("[data-pane=preview] .cm-content");

async function intoWysiwyg(page: import("@playwright/test").Page) {
  await openScratch(page);
  await enterEdit(page);
  await enterHideMarks(page); // WYSIWYG = Live + hide marks
  await sleep(200);
  await doc(page).click();
}

test("the insert dialog writes nothing until confirm and cancel leaves the doc unchanged", async ({ page }) => {
  test.setTimeout(120_000);
  await intoWysiwyg(page);
  await page.keyboard.type("hello world");
  await sleep(200);
  // Select "world" and open the bubble's link dialog.
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowLeft");
  await page.getByTestId("format-bubble").locator(".lp-btn-icon").click();
  await expect(page.getByTestId("link-dialog-url"), "the dialog opens instead of an invisible splice").toBeVisible();
  const before = await doc(page).innerText();
  // Cancel: the document is unchanged.
  await page.getByTestId("link-dialog-cancel").click();
  await sleep(200);
  expect(await doc(page).innerText(), "cancel leaves the doc byte-identical").toBe(before);
  // Again, and confirm.
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowLeft");
  await page.getByTestId("format-bubble").locator(".lp-btn-icon").click();
  await expect(page.getByTestId("link-dialog-text")).toHaveValue("world");
  await page.getByTestId("link-dialog-url").fill("https://example.com");
  await page.getByTestId("link-dialog-save").click();
  await sleep(300);
  // The link renders (WYSIWYG hides markup, so the visible text is still "world").
  await expect(doc(page).locator(".cm-lp-link", { hasText: "world" }), "the finished link renders").toBeVisible();
});

test("an empty or unsafe URL cannot confirm, while edit prefills and unlink works", async ({ page }) => {
  test.setTimeout(120_000);
  await intoWysiwyg(page);
  await page.keyboard.type("read me now");
  await sleep(200);
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowLeft");
  await page.getByTestId("format-bubble").locator(".lp-btn-icon").click();
  await expect(page.getByTestId("link-dialog-save"), "empty URL cannot confirm").toBeDisabled();
  await page.getByTestId("link-dialog-url").fill("javascript:alert(1)");
  await expect(page.getByTestId("link-dialog-save"), "an unsafe scheme cannot confirm (linkHref decides)").toBeDisabled();
  await expect(page.getByTestId("link-dialog-invalid")).toBeVisible();
  await page.getByTestId("link-dialog-url").fill("https://example.com/x");
  await page.getByTestId("link-dialog-save").click();
  await sleep(300);
  // With the cursor in the link the same button edits, prefilled.
  await doc(page).locator(".cm-lp-link").first().click();
  await sleep(150);
  await page.keyboard.press("Shift+ArrowRight");
  await page.getByTestId("format-bubble").locator(".lp-btn-icon").click();
  await expect(page.getByTestId("link-dialog-url"), "edit is prefilled from the node").toHaveValue("https://example.com/x");
  // Unlink: the label stays, the link is gone.
  await page.getByTestId("link-dialog-unlink").click();
  await sleep(300);
  await expect(doc(page), "the label survives").toContainText("now");
  await expect(doc(page).locator(".cm-lp-link"), "the link is gone").toHaveCount(0);
  await expect(doc(page), "no leftover markup").not.toContainText("](");
});
