import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// The API key form can issue a key at any tenant max-age ceiling: its expiry options are derived
// from the ceiling. A fixed filtered list would leave some ceilings without options.
// The policy GET is stubbed.
const CEILINGS = [null, 1, 3, 7, 89, 90, 400] as const;

async function stubPolicy(page: import("@playwright/test").Page, maxAgeDays: number | null) {
  for (const route of ["**/api/api-keys/policy", "**/api/admin/api-policy"]) {
    await page.route(route, (r) =>
      r.request().method() === "GET"
        ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ canIssue: true, maxScope: "write", maxAgeDays }) })
        : r.fallback());
  }
}

for (const surface of [
  { name: "admin", path: "/admin/api" },
  { name: "account", path: "/settings/account/api-keys" },
] as const) {
  for (const cap of CEILINGS) {
    test(`${surface.name} surface can still issue a key at a ceiling of ${cap}`, async ({ page }) => {
      await stubPolicy(page, cap);
      await openDemo(page);
      await page.goto(surface.path);
      await expect(page.getByTestId("api-key-expiry")).toBeVisible({ timeout: 10_000 });
      await sleep(400);

      const trigger = page.getByTestId("api-key-expiry");
      // a Select whose value matches no option renders as a bare chevron
      const label = (await trigger.innerText()).trim();
      expect(label, `ceiling ${cap}: the control is blank`).not.toBe("");

      await trigger.click();
      await sleep(300);
      const options = await page.locator("[role=option]").allInnerTexts();
      expect(options.length, `ceiling ${cap}: no options`).toBeGreaterThan(0);
      // the initial value is one of the options
      expect(options.map((o) => o.trim()), `ceiling ${cap}: the selected label is not among the options`).toContain(label);
      await page.keyboard.press("Escape");
    });
  }
}

// The members screen uses "Assign a role".
test("the members screen uses the assign verb", async ({ page }) => {
  await openDemo(page);
  await page.goto("/admin/members");
  await sleep(1000);
  const body = await page.evaluate(() => document.body.innerText);
  expect(body, "old wording is absent").not.toContain("Give a role");
  expect(body, "new wording is shown").toContain("Assign a role");
});
