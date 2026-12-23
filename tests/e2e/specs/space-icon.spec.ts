import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

const PNG_1x1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

// Without an uploaded image, the switcher shows initials generated from the space name.
test("the space switcher shows an auto-generated initials icon", async ({ page }) => {
  await openDemo(page);
  const icon = page.getByTestId("space-icon");
  await expect(icon).toBeVisible();
  await expect(icon).toHaveText(/^DS$/);
  expect(await icon.locator("img").count()).toBe(0); // initials only
});

// An uploaded image replaces the initials. Removing it at the end keeps the test above valid on re-run.
test("an uploaded space icon shows in settings and sidebar, then can be removed", async ({ page }) => {
  await openDemo(page); // dev member manages demo_space
  await page.goto("/spaces/demo_space/settings/general");
  await page.waitForSelector("[data-testid=space-general]");
  await sleep(200);

  await page.setInputFiles("[data-testid=space-icon-image-input]", {
    name: "icon.png", mimeType: "image/png", buffer: Buffer.from(PNG_1x1, "base64"),
  });

  // The preview image actually loads through the API.
  const previewImg = page.locator("[data-testid=space-icon-preview] img");
  await expect(previewImg).toBeVisible({ timeout: 8000 });
  await expect
    .poll(async () => previewImg.evaluate((el: HTMLImageElement) => el.naturalWidth), { timeout: 8000 })
    .toBeGreaterThan(0);

  // The sidebar chip only exists on page routes. The settings shell has none.
  await openDemo(page);
  await expect(page.locator("[data-testid=space-icon] img")).toBeVisible({ timeout: 8000 });

  await page.goto("/spaces/demo_space/settings/general");
  await page.waitForSelector("[data-testid=space-general]");
  await page.getByTestId("space-icon-image-remove").click();
  await expect(page.locator("[data-testid=space-icon-preview] img")).toHaveCount(0, { timeout: 8000 });
  await openDemo(page);
  await expect(page.locator("[data-testid=space-icon] img")).toHaveCount(0, { timeout: 8000 });
});
