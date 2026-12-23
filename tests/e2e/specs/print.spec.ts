import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";

// PDF export is browser print, so this checks the print stylesheet. CodeMirror virtualizes, so print shows
// a static PrintSurface portal and hides the live editor and app chrome.
test("print media shows only the static print surface, hiding the live app and its chrome", async ({ page }) => {
  await openDemo(page);
  await page.emulateMedia({ media: "print" });

  // The live editing surface is not printed,
  await expect(page.locator("[data-pane=preview] .cm-content")).toBeHidden();
  // the static portal is,
  await expect(page.locator("[data-print-root]")).toBeVisible();
  // and the app chrome is hidden.
  await expect(page.locator("[data-testid=sidebar]")).toBeHidden();
  await expect(page.locator("[data-testid=comments-panel]")).toBeHidden();
});
