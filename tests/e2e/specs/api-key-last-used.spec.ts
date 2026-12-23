import { test, expect } from "@playwright/test";
import { openDemo, sleep, PAGE_API } from "../helpers";

// The API key list shows "never used" for a fresh key and a timestamp after the key authenticates.
test("a fresh key reads never used, then shows when it was used", async ({ page }) => {
  await openDemo(page);
  await page.goto("/admin/api");
  await expect(page.getByTestId("admin-api")).toBeVisible();

  const name = `lastused-${Date.now()}`;
  await page.getByTestId("api-key-name").fill(name);
  await page.getByTestId("api-key-create").click();
  const plaintext = (await page.getByTestId("api-key-plaintext").locator("code").textContent())!.trim();
  expect(plaintext).toContain("wks_");

  const row = page.locator("[data-testid=api-key-item]", { hasText: name });
  await expect(row).toBeVisible();
  const cell = row.getByTestId("api-key-last-used");
  await expect(cell, "an unused key says so").toHaveAttribute("data-used", "never");
  await expect(cell).toHaveText(/Never used|未使用/);

  // Authenticate a request with the key, which updates last_used_at.
  const status = await page.evaluate(async ({ key, api }) => {
    const r = await fetch(`${api}/spaces`, { headers: { Authorization: `Bearer ${key}` } });
    return r.status;
  }, { key: plaintext, api: PAGE_API });
  expect(status, "the key authenticates").toBeLessThan(400);
  await sleep(600); // last_used_at is written fire-and-forget, off the auth hot path

  await page.reload();
  const row2 = page.locator("[data-testid=api-key-item]", { hasText: name });
  const cell2 = row2.getByTestId("api-key-last-used");
  await expect(cell2, "the used key now carries a timestamp").toHaveAttribute("data-used", "yes", { timeout: 10000 });
  await expect(cell2).toHaveText(/ago|前|now|今/);
  // the element is a <time> with the absolute timestamp
  await expect(cell2).toHaveAttribute("datetime", /\d{4}-\d{2}-\d{2}/);

  await row2.getByTestId("api-key-revoke").click();
  await page.getByTestId("api-key-revoke-confirm").click();
  await expect(page.locator("[data-testid=api-key-item]", { hasText: name })).toHaveCount(0);
});
