import { createHash, randomBytes } from "node:crypto";
import { test, expect } from "@playwright/test";
import { API, WEB_REAL_PORT, addressCodeFromMailbox } from "../helpers";

// Connecting an assistant from a signed-out browser with a password: authorize, the sign-in screen,
// consent, the code exchange and one tool call. Only a browser shows that the screen leaves the app for
// the server-drawn consent page.
const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };
const REAL = `http://dev.localhost:${WEB_REAL_PORT}`;
const EMAIL = `mcp-signin-${Date.now().toString(36)}@e2e.test`;
const PASSWORD = "an-e2e-passphrase-long-enough";
const REDIRECT = "https://client.example.test/cb";

const setLocalLogin = (on: boolean) =>
  fetch(`${API}/admin/login-methods`, { method: "PATCH", headers: H, body: JSON.stringify({ localLoginEnabled: on }) });

test("a password member connects an assistant and it can call a tool", async ({ page, request }) => {
  expect((await setLocalLogin(true)).status).toBe(204);
  try {
    const invite = await fetch(`${API}/members/invites`, {
      method: "POST", headers: H, body: JSON.stringify({ email: EMAIL, role: "member", kind: "local" }),
    });
    expect(invite.status).toBe(201);
    const token = new URL(((await invite.json()) as { inviteUrl: string }).inviteUrl).searchParams.get("token")!;
    await page.goto(`${REAL}/invite?token=${encodeURIComponent(token)}`);
    await page.getByTestId("set-password-display-name").fill("Assistant Owner");
    await page.getByTestId("set-password-input").fill(PASSWORD);
    await page.getByTestId("set-password-confirm").fill(PASSWORD);
    await page.getByTestId("set-password-send-code").click();
    await expect(page.getByTestId("set-password-code-sent")).toBeVisible({ timeout: 10_000 });
    await page.getByTestId("set-password-code").fill(await addressCodeFromMailbox(request, token));
    await page.getByTestId("set-password-submit").click();
    await page.waitForURL((u) => !u.pathname.startsWith("/invite"), { timeout: 15_000 });
    await page.context().clearCookies();

    const registered = await page.request.post(`${REAL}/mcp/oauth/register`, { data: { redirect_uris: [REDIRECT], client_name: "e2e assistant" } });
    expect(registered.status()).toBe(201);
    const clientId = ((await registered.json()) as { client_id: string }).client_id;
    const verifier = randomBytes(48).toString("base64url");
    const query = new URLSearchParams({
      client_id: clientId, redirect_uri: REDIRECT, response_type: "code", scope: "read", state: "st",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    });

    await page.goto(`${REAL}/mcp/oauth/authorize?${query}`);
    await page.getByTestId("login-local-identifier").fill(EMAIL);
    await page.getByTestId("login-local-password").fill(PASSWORD);
    await page.getByTestId("login-local-submit").click();
    await page.waitForURL((u) => u.pathname === "/mcp/oauth/complete", { timeout: 15_000 });
    // The client's address does not resolve. The request for it is what carries the code.
    const back = page.waitForRequest((r) => r.url().startsWith(REDIRECT));
    await page.locator('button[value="approve"]').click();
    const code = new URL((await back).url()).searchParams.get("code")!;

    // The assistant holds no browser cookies, so these calls use the separate request context.
    const exchanged = await request.post(`${REAL}/mcp/oauth/token`, {
      form: { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT },
    });
    expect(exchanged.status()).toBe(200);
    const accessToken = ((await exchanged.json()) as { access_token: string }).access_token;
    const called = await request.post(`${REAL}/mcp`, {
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json, text/event-stream" },
      data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_spaces", arguments: {} } },
    });
    const answer = await called.text();
    expect(called.status(), answer).toBe(200);
    expect(answer).toContain('"content"');
    expect(answer).not.toContain('"isError":true');
  } finally {
    await setLocalLogin(false).catch(() => {});
  }
});
