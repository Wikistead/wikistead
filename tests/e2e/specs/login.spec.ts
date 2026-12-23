import { test, expect } from "@playwright/test";
import { WEB, WEB_PORT } from "../helpers";

// BFF login in a real browser through the same-origin proxy. globalSetup runs a minimal OIDC issuer
// (sub "dev-user") and points tenant_dev's OIDC config at it.

// A tenant_oidc connection creates a namespaced sub, while the seeded admin row uses the raw sub
// 'dev-user'. infra/db/seed.ts links them through member_identities so the login resolves to the member.
test("real OIDC login through the same-origin proxy sets a working host-only session", async ({ page }) => {
  // /auth/login → IdP /authorize → /auth/callback → cookie → app.
  await page.goto("/auth/login");
  await page.waitForURL((u) => !u.pathname.startsWith("/auth/"), { timeout: 15_000 });

  // The session cookie is host-only on the web host (no Domain).
  const sess = (await page.context().cookies()).find((c) => c.name === "wks_sess");
  expect(sess, "session cookie set after login").toBeTruthy();
  expect(sess!.domain).toContain("dev.localhost");

  // Same-origin /api/auth/me returns the signed-in member.
  const me = await page.request.get(`${WEB}/api/auth/me`);
  expect(me.status()).toBe(200);
  expect((await me.json()).sub).toBe("dev-user");

  // Cross-tenant: the host-only cookie is not sent to another tenant's host, so that origin is signed out.
  const acmeCookies = await page.context().cookies(`http://acme.localhost:${WEB_PORT}`);
  expect(acmeCookies.find((c) => c.name === "wks_sess"), "cookie must not cross to another tenant host").toBeUndefined();
  const acme = await page.request.get(`http://acme.localhost:${WEB_PORT}/api/auth/me`);
  expect(acme.status()).not.toBe(200);
});
