import { test, expect } from "@playwright/test";
import { openDemo, PAGE_API } from "../helpers";
// The admin API view shows each key's owner and revokes keys through the admin route. A revoked key
// stops authenticating. The authz matrix is covered by the server tests.
test("admin console shows key owners and revokes a key", async ({ page }) => {
  await openDemo(page); // dev-token = tenant admin

  // Create a key to revoke from the admin view.
  const owner = `keyowner-e2e-${Date.now()}`;
  const keyName = `adminrevoke-${Date.now()}`;
  const { id, plaintext } = await page.evaluate(async ({ api, owner, keyName }) => {
    // seed a second member through the admin token
    await fetch(`${api}/members`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ sub: owner, role: "member", displayName: "Key Owner" }),
    }).catch(() => {});
    // The self-service route creates the key as the admin.
    const r = await fetch(`${api}/api-keys`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ name: keyName }),
    });
    const created = await r.json();
    return { id: created.id as string, plaintext: created.plaintext as string };
  }, { api: PAGE_API, owner, keyName });

  // The owner column shows a resolved identity.
  await page.goto("/admin/api");
  await expect(page.getByTestId("admin-api")).toBeVisible();
  const row = page.locator("[data-testid=api-key-item]", { hasText: keyName });
  await expect(row).toBeVisible();
  await expect(row.getByTestId("api-key-owner"), "the admin list shows who owns the key").toBeVisible();
  await expect(row.getByTestId("api-key-owner")).not.toBeEmpty();

  // Revoke through the admin route, then check the key no longer authenticates.
  expect(await page.evaluate(async ({ api, key }) => (await fetch(`${api}/spaces`, { headers: { Authorization: `Bearer ${key}` } })).status, { api: PAGE_API, key: plaintext }), "the key authenticates before revoke").toBeLessThan(400);
  await row.getByTestId("api-key-revoke").click();
  await page.getByTestId("api-key-revoke-confirm").click();
  await expect(page.locator("[data-testid=api-key-item]", { hasText: keyName })).toHaveCount(0);
  expect(await page.evaluate(async ({ api, key }) => (await fetch(`${api}/spaces`, { headers: { Authorization: `Bearer ${key}` } })).status, { api: PAGE_API, key: plaintext }), "the revoked key no longer authenticates").toBe(401);

  await page.evaluate(async ({ api, owner }) => { await fetch(`${api}/members/${owner}`, { method: "DELETE", headers: { Authorization: "Bearer dev-token" } }).catch(() => {}); }, { api: PAGE_API, owner });
});
