import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Coexisting toasts must stack at different positions without overlapping.
test("toasts stack visibly instead of fully overlapping", async ({ page }) => {
  await openDemo(page);
  // Use a new page so renaming does not touch shared demo state.
  await page.getByTestId("new-page").click();
  await page.waitForURL(/\/p\/.+edit=1/);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(300);

  const rename = async (name: string) => {
    await page.getByTestId("page-title").click();
    await page.getByTestId("page-title-input").fill(name);
    await page.getByTestId("page-title-input").press("Enter");
  };
  await rename("Stack One");
  await sleep(150);
  await rename("Stack Two");

  const toasts = page.locator("[data-sonner-toast]");
  await expect(toasts).toHaveCount(2, { timeout: 2000 });
  const tops = await toasts.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(2);
});
