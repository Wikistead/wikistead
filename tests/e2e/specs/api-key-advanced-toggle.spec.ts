import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// The "Advanced settings" toggle keeps the same label open and closed. The chevron shows its state.
test("the toggle keeps its label and the chevron shows its state", async ({ page }) => {
  test.setTimeout(120_000);
  await openDemo(page);
  await page.goto("/admin/api");

  const toggle = page.getByTestId("api-key-narrow-toggle");
  await expect(toggle, "the create form is on screen").toBeVisible({ timeout: 20_000 });
  const panel = page.getByTestId("api-key-narrow");
  await expect(panel, "starts collapsed").toBeHidden();

  const closedLabel = (await toggle.innerText()).trim();
  const closedChevron = await chevronAngle(toggle);

  await toggle.click();
  await expect(panel, "it opened").toBeVisible({ timeout: 10_000 });
  await sleep(400); // wait for the rotation
  const openLabel = (await toggle.innerText()).trim();
  const openChevron = await chevronAngle(toggle);

  expect(openLabel, `the label changed: "${closedLabel}" closed vs "${openLabel}" open`).toBe(closedLabel);
  expect(closedLabel.length, "the label is not empty").toBeGreaterThan(0);

  // the words no longer distinguish the states, so the icon must
  expect(closedChevron, "the chevron exists").not.toBeNull();
  expect(Math.abs((openChevron ?? 0) - (closedChevron ?? 0)), "the chevron turns when it opens")
    .toBeGreaterThan(45);

  // the panel holds both spaces and permissions
  await expect(page.getByTestId("api-key-space-list"), "spaces").toBeVisible();
  await expect(page.getByTestId("api-key-perm-list"), "permissions").toBeVisible();

  await toggle.click();
  await expect(panel, "closes again").toBeHidden({ timeout: 10_000 });
});

/**
 * Chevron rotation in degrees from computed style. Tailwind v4 sets the standalone `rotate` property
 * for `rotate-90` instead of `transform`, so read both.
 */
async function chevronAngle(toggle: import("@playwright/test").Locator): Promise<number | null> {
  return toggle.evaluate((el) => {
    const svg = el.querySelector("svg");
    if (!svg) return null;
    const cs = getComputedStyle(svg);
    const standalone = parseFloat(cs.rotate); // "none" → NaN, "90deg" → 90
    if (Number.isFinite(standalone)) return Math.round(standalone);
    if (cs.transform === "none") return 0;
    const m = new DOMMatrixReadOnly(cs.transform);
    return Math.round((Math.atan2(m.b, m.a) * 180) / Math.PI);
  });
}
