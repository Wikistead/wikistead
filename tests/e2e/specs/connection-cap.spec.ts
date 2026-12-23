import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// At the OIDC connection cap the add button is disabled and says why. The network is stubbed
// so the shared tenant gets no real connections, and the cap is not 20 so the screen must use
// the server's number.

const conn = (n: number) => ({
  id: `c-${n}`, kind: "oidc", issuer: `https://idp${n}.example`, clientId: `client-${n}`,
  hasSecret: false, scopes: "", redirectUri: "https://app.example/auth/callback", enabled: true,
  sort: n, label: `IdP ${n}`, preset: null, trustGroups: false, subjectPrefix: null,
  groupsClaim: null, mcpEnabled: false, mcpEnforceable: false,
});

async function openWith(page: Page, held: number, cap: number) {
  await page.route((u) => u.pathname === "/api/admin/connections", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 200, contentType: "application/json",
          body: JSON.stringify(Array.from({ length: held }, (_, n) => conn(n))) })
      : route.fallback());
  await page.route((u) => u.pathname === "/api/admin/login-methods", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    // Override only the cap in the real response. The body is read once as text, because
    // passing a consumed response to fulfill() throws.
    const real = await route.fetch();
    const status = real.status();
    const body = JSON.parse(await real.text()) as { oidcConnectionCap?: number };
    body.oidcConnectionCap = cap;
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  });
  await openDemo(page);
  await page.goto("/admin/auth");
  await expect(page.getByTestId("admin-connection-add")).toBeVisible({ timeout: 20_000 });
  await sleep(300);
}

test("at the cap the add button is disabled and says why", async ({ page }) => {
  test.setTimeout(120_000);
  await openWith(page, 3, 3);
  await expect(page.getByTestId("admin-connection-add"), "the add button is disabled at the cap")
    .toBeDisabled();
  await expect(page.getByTestId("admin-connection-cap-note")).toBeVisible();
  await expect(page.getByTestId("admin-connection-cap-note"), "the note shows the server's cap")
    .toContainText("3");
});

test("below the cap the add button is enabled", async ({ page }) => {
  test.setTimeout(120_000);
  await openWith(page, 2, 3);
  await expect(page.getByTestId("admin-connection-add"), "the add button is enabled below the cap")
    .toBeEnabled();
  await expect(page.getByTestId("admin-connection-cap-note")).toHaveCount(0);
});
