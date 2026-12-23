import { test, expect } from "@playwright/test";
import { openDemo, enterEdit, resetDoc, sleep } from "../helpers";

// The floating format bubble appears on text selection and applies bold.
test("the format bubble appears on selection and bolds", async ({ page }) => {
  await openDemo(page);
  await enterEdit(page);
  await resetDoc(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("hello world");
  await sleep(200);

  // No selection, no bubble.
  await expect(page.getByTestId("format-bubble")).toBeHidden();

  await page.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowRight");
  const bubble = page.getByTestId("format-bubble");
  await expect(bubble).toBeVisible();

  // Inline formats only, no block constructs.
  await expect(bubble.getByText("I", { exact: true })).toBeVisible();
  await expect(bubble.getByText("S", { exact: true })).toBeVisible();
  await expect(bubble.getByText("H", { exact: true })).toBeVisible(); // highlight (==)
  expect(await bubble.getByText("• List", { exact: true }).count()).toBe(0); // lists are in the palette
  // Images are inserted from the `/` palette, so the bubble has no image button.
  expect(await bubble.getByText("Image", { exact: true }).count()).toBe(0);
  expect(await page.getByTestId("lp-image-btn").count()).toBe(0);

  await bubble.getByText("B", { exact: true }).click();
  await sleep(200);
  await expect
    .poll(async () => page.locator("[data-pane=preview] .cm-content").innerText(), { timeout: 4000 })
    .toContain("**hello**");
});
