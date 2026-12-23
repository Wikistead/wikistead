import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";
import postgres from "postgres";
import { E2E } from "../fixtures";

// The space grant list shows a member's full name (override ?? OIDC display_name) in place of the sub.
// OIDC members cannot override the name, so it is set on members.display_name and the override PATCH
// gets 403.
const H = { authorization: "Bearer dev-token", "content-type": "application/json" };

test("a granted member shows their OIDC display name and the OIDC override is refused", async ({ page }) => {
  const sql = postgres(E2E.pgAdmin);
  const NAME = `Reviewer Aiko ${Date.now().toString(36)}`;
  try {
    await openDemo(page);
    const sub = await page.evaluate(async () =>
      (await (await fetch("/api/auth/me", { headers: { authorization: "Bearer dev-token" } })).json()).sub as string);
    expect(sub).toBe("dev-user");

    // dev-user's seeded display_name equals the sub. Set a distinct IdP name and clear any override.
    await sql`UPDATE members SET display_name = ${NAME}, display_name_override = NULL WHERE sub = 'dev-user'`;

    // The account PATCH to override the name is refused (403).
    const status = await page.evaluate(async ({ h }) =>
      (await fetch("/api/me/settings", { method: "PATCH", headers: h, body: JSON.stringify({ displayNameOverride: "Impostor" }) })).status, { h: H });
    expect(status, "an OIDC member's override is refused").toBe(403);

    // A new space granted to dev-user through the API.
    const spaceId = await page.evaluate(async ({ h }) =>
      (await (await fetch("/api/spaces", { method: "POST", headers: h, body: JSON.stringify({ name: `member-name-${Date.now().toString(36)}` }) })).json()).id as string, { h: H });
    await page.evaluate(async ({ id, u, h }) => {
      await fetch(`/api/spaces/${id}/access`, { method: "POST", headers: h, body: JSON.stringify({ grantee: `user:${u}`, relation: "moderate" }) });
    }, { id: spaceId, u: sub, h: H });

    await page.goto(`/spaces/${spaceId}/settings/members`);
    await expect(page.getByTestId("space-members")).toBeVisible();
    const row = page.getByTestId("space-grant-item").filter({ hasText: "Moderator" });
    await expect(row, "the grant row resolves to the IdP display name").toContainText(NAME, { timeout: 10000 });
    await expect(row, "…and not the raw sub").not.toContainText(sub);
  } finally {
    await sql`UPDATE members SET display_name = 'dev-user', display_name_override = NULL WHERE sub = 'dev-user'`; // restore the seed
    await sql.end();
  }
});
