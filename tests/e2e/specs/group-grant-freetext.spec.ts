import { test, expect } from "@playwright/test";

// The group picker also takes a typed name, so a group can be granted before anyone in it has signed in,
// and it says when the IdP has not reported that name yet.
test("a group can be named before anyone carries it, and it says so", async ({ page }) => {
  await page.goto("/spaces/demo_space/settings/members");
  await expect(page.getByTestId("space-members")).toBeVisible({ timeout: 10_000 });

  // The grantee-type control is a Select. Open it and choose "group".
  await page.getByTestId("space-grant-type").click();
  await page.getByRole("option", { name: /group/i }).click();

  const typed = `Engineering-${Date.now().toString(36)}`;
  const input = page.getByTestId("space-grant-group-name");
  await expect(input, "the typed half of the control exists").toBeVisible();
  await input.fill(typed);

  await expect(
    page.getByTestId("space-grant-group-unconfirmed"),
    "a name nobody carries reads as unconfirmed rather than looking like a known group",
  ).toBeVisible();

  // Add works with only the typed name.
  await expect(page.getByTestId("space-grant-add")).toBeEnabled();
});
