import { test, expect } from "@playwright/test";
import { openDemo, sleep, PAGE_API } from "../helpers";
import { assertConstantChipRatio } from "../avatar-ratio";
// A space avatar chip is a single-glyph, non-wrapping square, even for a digit-led CJK name.
test("a digit+CJK space name renders a single-glyph, square, non-wrapping chip", async ({ page }) => {
  await openDemo(page);
  const name = `100 設計メモの確認 ${Date.now().toString(36)}`;
  await page.evaluate(async ({ api, name }) => {
    await fetch(`${api}/spaces`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
  }, { api: PAGE_API, name });
  await page.reload();
  await page.waitForSelector("[data-testid=space-switcher]");
  await sleep(400);

  await page.click("[data-testid=space-switcher]");
  await expect(page.getByTestId("space-menu")).toBeVisible();
  const option = page.getByTestId("space-option").filter({ hasText: "設計メモ" }).first();
  await expect(option).toBeVisible();
  const chip = option.locator('[role=img]').first();

  // One glyph: the first meaningful CJK character.
  expect((await chip.innerText()).trim()).toBe("設");
  const box = (await chip.boundingBox())!;
  expect(Math.abs(box.width - box.height)).toBeLessThanOrEqual(2);
  const wrapped = await chip.evaluate((el) => el.scrollHeight > el.clientHeight + 2);
  expect(wrapped).toBe(false);
});

// The glyph/box ratio must be the same at every size. The case with a browser font floor is in
// space-avatar-floor.spec.ts.
test("space chip visual font/box ratio is constant across sizes", async ({ page }) => {
  await openDemo(page);
  await assertConstantChipRatio(page);
});
