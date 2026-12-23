import { test, expect } from "@playwright/test";
import { API, openDemo } from "../helpers";

// The billing screen shows the metered usage the server reports, and an unlimited allowance does not
// render as a limit of zero.
const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };

test("the billing screen shows what has been metered this period", async ({ page }) => {
  // fetch the server's figures to compare against
  const res = await fetch(`${API}/billing/usage`, { headers: H });
  const body = await res.text();
  expect(res.status, body).toBe(200);
  const usage = JSON.parse(body) as { resources: { resource: string; used: number; allowance: number | null }[] };
  expect(usage.resources.length, "the endpoint reports at least one metered resource").toBeGreaterThan(0);
  const first = usage.resources[0]!;

  await openDemo(page);
  await page.goto("/admin/billing");
  await expect(page.getByTestId("admin-billing")).toBeVisible({ timeout: 10_000 });
  const row = page.getByTestId(`billing-usage-${first.resource}`);
  await expect(row, "the resource has a row").toBeVisible();

  const text = (await row.textContent()) ?? "";
  expect(text, "used count matches the server").toContain(new Intl.NumberFormat().format(first.used));
  if (first.allowance === null) {
    // formatting null as a number would print "of 0"
    expect(text, "an unlimited allowance never renders as a number").not.toMatch(/\bof 0\b|\/\s*0\b/);
  } else {
    expect(text).toContain(new Intl.NumberFormat().format(first.allowance));
  }
});
