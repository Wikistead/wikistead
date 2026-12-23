import { test, expect } from "@playwright/test";
import { openDemo, PAGE_API } from "../helpers";

// A member can issue their own API key when the tenant grants `issueApiKeys` on the Roles tab. The
// dev user is an admin, so this covers the UI; refusals for non-admins are covered by server tests.

// toggled through the same endpoint the Roles tab uses
const setMemberIssue = (page: import("@playwright/test").Page, on: boolean) =>
  page.evaluate(async ({ v, api }) => {
    const r = await fetch(`${api}/admin/roles/tenant-defaults`, {
      method: "PATCH",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ memberIssueApiKeys: v }),
    });
    return r.status;
  }, { v: on, api: PAGE_API });

test.afterEach(async ({ page }) => {
  // back to the default (admin only)
  await setMemberIssue(page, false).catch(() => {});
});

test("a member issues and revokes their own key from account settings", async ({ page }) => {
  await openDemo(page);
  expect(await setMemberIssue(page, true)).toBe(200);

  await page.goto("/settings/account/api-keys");
  await expect(page.getByTestId("account-api-keys"), "account settings has an API keys page").toBeVisible();
  await expect(page.getByTestId("api-keys-restricted")).toHaveCount(0);

  const name = `member-key-${Date.now()}`;
  await page.getByTestId("api-key-name").fill(name);
  await page.getByTestId("api-key-create").click();
  const plaintext = (await page.getByTestId("api-key-plaintext").locator("code").textContent())!.trim();
  expect(plaintext, "the plaintext is shown once, here").toContain("wks_");

  const row = page.locator("[data-testid=api-key-item]", { hasText: name });
  await expect(row).toBeVisible();

  // the key authenticates a request
  const status = await page.evaluate(async ({ key, api }) => {
    const r = await fetch(`${api}/spaces`, { headers: { Authorization: `Bearer ${key}` } });
    return r.status;
  }, { key: plaintext, api: PAGE_API });
  expect(status).toBeLessThan(400);

  await row.getByTestId("api-key-revoke").click();
  await page.getByTestId("api-key-revoke-confirm").click();
  await expect(row, "the owner can revoke it").toHaveCount(0, { timeout: 8000 });
});

test("issuance is granted on the Roles tab and the member page follows the server", async ({ page }) => {
  await openDemo(page);
  await setMemberIssue(page, false); // start from the default

  // the control is on the Roles tab (/admin/api does not have it)
  await page.goto("/admin/roles");
  await expect(page.getByTestId("admin-roles")).toBeVisible();
  // The member defaults open under the member row, behind its Change button.
  await page.getByTestId("builtin-role-member").getByTestId("member-defaults-toggle").click();
  const memberIssue = page.getByTestId("member-defaults-cap-issueApiKeys");
  await expect(memberIssue, "the tenant's member policy carries the capability checkbox").toBeVisible();
  await expect(memberIssue).not.toBeChecked();
  // The box is controlled by the server's answer and flips after a round trip, so use click().
  await memberIssue.click();
  await expect(memberIssue, "the toggle reflects the tuple the server wrote").toBeChecked();

  // it persisted as an FGA tuple
  await page.reload();
  await page.getByTestId("builtin-role-member").getByTestId("member-defaults-toggle").click();
  await expect(page.getByTestId("member-defaults-cap-issueApiKeys")).toBeChecked();

  // the API console has no separate policy selector
  await page.goto("/admin/api");
  await expect(page.getByTestId("admin-api")).toBeVisible();
  await expect(page.getByTestId("api-issue-policy"), "there is no separate policy selector").toHaveCount(0);

  // The member page follows `canIssue`. The payload has no policy name.
  const policy = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/api-keys/policy`, { headers: { Authorization: "Bearer dev-token" } });
    return r.json() as Promise<{ canIssue: boolean; policy?: string }>;
  }, PAGE_API);
  expect(policy.canIssue).toBe(true);
  expect(policy.policy, "no policy field is served").toBeUndefined();

  await page.goto("/settings/account/api-keys");
  await expect(page.getByTestId("api-keys-restricted"), "an admin is not restricted").toHaveCount(0);
  await expect(page.getByTestId("api-key-create"), "can still issue from account settings").toBeVisible();
});
