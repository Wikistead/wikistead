import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";

// Display-mode icons: Live is Zap and Source is Code, in the header segment and the account editor tab.
// Checked by lucide class.

const iconClassOf = (loc: import("@playwright/test").Locator) =>
  loc.locator("svg").first().getAttribute("class");

test("the account display-mode picker shows the mode glyphs", async ({ page }) => {
  await openDemo(page);
  await page.goto("/settings/account/editor");
  await expect(page.getByTestId("account-displaymode-live")).toBeVisible({ timeout: 10000 });

  // live=Zap, source=Code.
  expect(await iconClassOf(page.getByTestId("account-displaymode-live")), "live is the Zap glyph").toContain("lucide-zap");
  expect(await iconClassOf(page.getByTestId("account-displaymode-source")), "source stays Code").toContain("lucide-code");
  // Not an eye.
  expect(await iconClassOf(page.getByTestId("account-displaymode-live")), "live is not Eye").not.toContain("lucide-eye");
});


// The header segment carries the same two glyphs as the account picker.
test("the header segment shows Zap for Live and Code for Source", async ({ page }) => {
  await openDemo(page);
  await page.click("[data-testid=edit-toggle]");
  await expect(page.getByTestId("displaymode-live")).toBeVisible({ timeout: 10000 });
  expect(await iconClassOf(page.getByTestId("displaymode-live"))).toContain("lucide-zap");
  expect(await iconClassOf(page.getByTestId("displaymode-source"))).toContain("lucide-code");
});
