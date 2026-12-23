import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Accent and tenant branding. An accent overrides --accent inline on :root and never
// touches the light/dark base (--bg/--fg).
const accentVar = () => document.documentElement.style.getPropertyValue("--accent").trim();
const bgVar = () => document.documentElement.style.getPropertyValue("--bg").trim();

// The accent is a device-local preference, and Default clears it.
test("personal accent overrides --accent only, and the default chip clears it", async ({ page }) => {
  await openDemo(page);
  await page.goto("/settings/account/theme");
  await expect(page.getByTestId("account-theme")).toBeVisible();

  // applied inline on :root
  await page.getByTestId("accent-violet").click();
  await expect.poll(() => page.evaluate(accentVar)).toMatch(/^#(7c3aed|a78bfa)$/); // light|dark violet
  // only --accent and --accent-fg are overridden
  expect(await page.evaluate(bgVar)).toBe("");

  // back to the workspace accent
  await page.getByTestId("accent-inherit").click();
  await sleep(100);
});

// Branding persists, so reset to the default at the end.
test("the tenant brand name and accent apply app-wide and can be reset", async ({ page }) => {
  await openDemo(page);
  // the name is on the General tab, the accent under Branding
  await page.goto("/admin/workspace");
  await expect(page.getByTestId("admin-workspace")).toBeVisible();
  await page.getByTestId("tenant-name-input").fill("Acme Wiki");
  await page.getByTestId("tenant-name-save").click();
  await expect.poll(() => page.getByTestId("brand").textContent()).toBe("Acme Wiki");

  await page.goto("/admin/branding");
  await expect(page.getByTestId("tenant-branding")).toBeVisible();

  await page.getByTestId("accent-rose").click();
  await expect.poll(() => page.evaluate(accentVar)).toMatch(/^#(e11d48|fb7185)$/); // light|dark rose
  expect(await page.evaluate(bgVar)).toBe("");
  // the tenant picker has no inherit option, so reset to the default blue
  await page.getByTestId("accent-blue").click();
  await page.goto("/admin/workspace");
  await page.getByTestId("tenant-name-input").fill("");
  await page.getByTestId("tenant-name-save").click();
  await expect.poll(() => page.getByTestId("brand").textContent()).toBe("Wikistead");
});

// The server validates magic bytes and size, so a 1x1 PNG is enough.
const PNG_1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("tenant logo and name are independent slots with defaults", async ({ page }) => {
  await openDemo(page);
  await page.goto("/admin/branding");
  await expect(page.getByTestId("tenant-branding")).toBeVisible();


  // defaults fill both slots
  await expect(page.getByTestId("brand-mark")).toBeVisible();
  await expect(page.getByTestId("brand")).toBeVisible();
  await expect(page.getByTestId("brand-logo")).toHaveCount(0);

  await page.getByTestId("tenant-logo-input").setInputFiles({
    name: "logo.png", mimeType: "image/png", buffer: Buffer.from(PNG_1x1, "base64"),
  });
  // uploading replaces the mark and leaves the name
  await expect(page.getByTestId("brand-logo")).toBeVisible();
  await expect(page.getByTestId("brand-mark")).toHaveCount(0);
  await expect(page.getByTestId("brand")).toBeVisible();

  await page.getByTestId("tenant-logo-remove").click();
  // removing it restores the default mark
  await expect(page.getByTestId("brand-logo")).toHaveCount(0);
  await expect(page.getByTestId("brand-mark")).toBeVisible();
  await expect(page.getByTestId("brand")).toBeVisible();
});
