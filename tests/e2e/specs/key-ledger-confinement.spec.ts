import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// A confined key is marked in the list without making its row taller. The server side is tested in
// `key-ledger-confinement`. This compares row heights with an unconfined key.
test("the list marks a confined key without growing the row", async ({ page }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => { try { localStorage.setItem("wks.lang", "en"); } catch { /* private */ } });
  await openDemo(page);
  await page.goto("/admin/api");
  await sleep(1200);
  await expect(page.getByTestId("api-key-name")).toBeVisible({ timeout: 20_000 });

  const stamp = Date.now().toString(36);

  // An unconfined key first, for comparison.
  await page.getByTestId("api-key-name").fill(`key-ledger-plain-${stamp}`);
  await page.getByTestId("api-key-create").click();
  await expect(page.getByTestId("api-key-plaintext-value")).toBeVisible({ timeout: 20_000 });
  const firstSecret = (await page.getByTestId("api-key-plaintext-value").textContent())!.trim();

  // Then a confined one through the same form.
  await page.getByTestId("api-key-narrow-toggle").click();
  await expect(page.getByTestId("api-key-narrow")).toBeVisible();
  await page.getByTestId("api-key-name").fill(`key-ledger-confined-${stamp}`);
  await page.getByTestId("api-key-space-demo_space").check();
  await page.getByTestId("api-key-create").click();
  await expect
    .poll(async () => (await page.getByTestId("api-key-plaintext-value").textContent())?.trim(), { timeout: 20_000 })
    .not.toBe(firstSecret);

  const rowOf = (name: string) => page.locator('[data-testid="api-key-item"]', { hasText: name });
  const confined = rowOf(`key-ledger-confined-${stamp}`);
  const plain = rowOf(`key-ledger-plain-${stamp}`);
  await expect(confined).toBeVisible({ timeout: 10_000 });
  await expect(plain).toBeVisible();

  // The mark is only on the confined key.
  await expect(confined.getByTestId("api-key-confinement"), "a confined key says so").toHaveCount(1);
  await expect(plain.getByTestId("api-key-confinement"), "an unconfined key carries nothing").toHaveCount(0);

  const h = async (row: typeof confined) => (await row.boundingBox())!.height;
  const [a, b] = [await h(confined), await h(plain)];
  expect(a, `the confined row is no taller than the plain one (${a} vs ${b})`).toBeLessThanOrEqual(b + 1);
});
