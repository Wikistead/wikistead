import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Auto-enrolment section in the admin Auth tab: the policy toggles the domain/group inputs, a new
// domain shows its DNS TXT challenge, and the picked policy survives the refetch.
test("enrolment policy toggles and a new domain shows its DNS challenge", async ({ page }) => {
  await openDemo(page);
  await page.goto("/admin/auth");
  await expect(page.getByTestId("admin-enrollment")).toBeVisible();

  // The policy picker is a card radiogroup, so options are clicked directly.
  await page.getByTestId("enroll-policy-groups").click();
  await expect(page.getByTestId("enroll-groups")).toBeVisible();

  await page.getByTestId("enroll-policy-domain").click();
  await expect(page.getByTestId("enroll-domain-input")).toBeVisible();

  const domain = `corp-${Date.now().toString(36)}.example.com`;
  await page.getByTestId("enroll-domain-input").fill(domain);
  await page.getByTestId("enroll-domain-add").click();
  const item = page.locator("[data-testid=enroll-domain-item]", { hasText: domain });
  await expect(item).toBeVisible({ timeout: 8000 }); // the selector is not reset by the refetch
  await expect(item).toContainText("_wikistead-challenge." + domain);
  await expect(item.getByTestId("enroll-domain-verify")).toBeVisible();

  // The DNS record uses the shared record display with separate copy buttons.
  await expect(item.getByTestId("enroll-domain-challenge-host-copy")).toBeVisible();

  // Removal asks for confirmation.
  await item.getByTestId("enroll-domain-remove").click();
  await page.getByTestId("enroll-domain-remove-confirm").click();
  await sleep(400);
  await expect(page.locator("[data-testid=enroll-domain-item]", { hasText: domain })).toHaveCount(0);
});
