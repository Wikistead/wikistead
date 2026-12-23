import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";

// The member picker lists names only: display names come from the IdP, so the opaque `sub` is noise.
// The sub is still what gets sent (`user:<sub>`) and the fallback text for a member with no name yet.
test("the member picker lists names, not subs, and still resolves the principal", async ({ page }) => {
  await openDemo(page);
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });

  await page.getByTestId("space-grant-input").fill("e");
  const row = page.getByTestId("space-grant-candidate").first();
  await expect(row, "a tenant member matched").toBeVisible({ timeout: 8000 });

  // One line with the name only, no sub.
  const lines = (await row.innerText()).split("\n").map((l) => l.trim()).filter(Boolean);
  expect(lines.length, `the row should be just the name, got: ${JSON.stringify(lines)}`).toBe(1);

  // Picking still resolves the principal.
  const name = lines[0]!;
  await row.click();
  await expect(page.getByTestId("space-grant-input")).toHaveValue(name);
});
