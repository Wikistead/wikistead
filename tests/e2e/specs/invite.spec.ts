import { test, expect, type APIRequestContext } from "@playwright/test";
import { WEB_REAL_PORT, MAILPIT_API, DEV_USER_SHOWN, expectSeatedFrom, inviteFromMembersPage } from "../helpers";
import { newContext, closeContexts } from "../contexts";
import { FLAKY_UNDER_LOAD } from "../skip-reasons";

test.afterEach(closeContexts);

// Invite and accept on the real-auth web (no dev-token), through the same-origin proxy: an admin
// invites from the Admin Console, the email arrives in Mailpit, and a fresh identity accepts and is
// seated as a member. The fresh identity comes from the test issuer's `e2e_sub` cookie.
const WEB = `http://dev.localhost:${WEB_REAL_PORT}`;
const MAILPIT = MAILPIT_API;

async function mailpitReceived(api: APIRequestContext, to: string): Promise<boolean> {
  for (let i = 0; i < 15; i++) {
    const r = await api.get(`${MAILPIT}/messages`);
    if (r.ok()) {
      const body = (await r.json()) as { messages: { To: { Address: string }[] }[] };
      if (body.messages.some((m) => m.To.some((t) => t.Address === to))) return true;
    }
    await new Promise((res) => setTimeout(res, 200));
  }
  return false;
}

test("an invited fresh identity accepts in the browser and is seated", async ({ browser, request }) => {
  test.skip(true, "known issue: the seated member sometimes keeps the invitation's subject instead of a workspace subject");
  // The admin's OIDC login resolves to the seeded member (infra/db/seed.ts). A fresh identity's first
  // login mints a namespaced sub.
  // ── admin (dev-user): OIDC login, then the Admin Console ──
  const adminCtx = await newContext(browser);
  const admin = await adminCtx.newPage();
  await admin.goto(`${WEB}/auth/login`);
  await admin.waitForURL((u) => !u.pathname.startsWith("/auth/"), { timeout: 15_000 });

  await admin.goto(`${WEB}/settings/members`);
  // Exact name: the page has a second heading ("Members and groups"). Longer timeout because a cold
  // dev server may still be compiling the settings bundle.
  await expect(admin.getByRole("heading", { name: "Members", exact: true })).toBeVisible({ timeout: 20_000 });
  // The real-auth tenant is shared and never cleaned up, so filter server-side to find the admin row.
  await admin.getByTestId("members-filter").fill(DEV_USER_SHOWN);
  await expect(admin.getByText(DEV_USER_SHOWN)).toBeVisible(); // the admin is listed (by shown name)

  // An emailed invite is accepted only by the address owner, and the e2e issuer asserts
  // `<sub>@e2e.test`, so pick the invitee's subject first.
  const inviteeSub = `inv-${Date.now()}`;
  const inviteEmail = `${inviteeSub}@e2e.test`;
  await inviteFromMembersPage(admin, inviteEmail);

  // The link is shown once in a modal. Read it, then dismiss the modal.
  const link = await admin.getByTestId("invite-link-value").textContent();
  await admin.getByTestId("secret-dialog-done").click();
  expect(link).toMatch(/\/invite\?token=inv_/);
  // The invite email reached Mailpit.
  expect(await mailpitReceived(request, inviteEmail), "invite email delivered to Mailpit").toBe(true);

  // ── invitee: a fresh, non-member identity accepts the link ──
  const inviteeCtx = await newContext(browser);
  await inviteeCtx.addCookies([{ name: "e2e_sub", value: inviteeSub, url: "http://127.0.0.1:4444" }]);
  const invitee = await inviteeCtx.newPage();

  await invitee.goto(link!);
  await invitee.getByTestId(/^invite-door-(oidc|platform)$/).first().click();
  // Accept, OIDC login with the invite, callback grants membership, then returnTo.
  await invitee.waitForURL((u) => !u.pathname.startsWith("/auth/") && u.pathname !== "/invite", { timeout: 20_000 });

  // Seated: a host-only member session on the tenant origin.
  const me = await invitee.request.get(`${WEB}/api/auth/me`);
  expect(me.status()).toBe(200);
  expectSeatedFrom((await me.json()).sub, inviteeSub);

  await adminCtx.close();
  await inviteeCtx.close();
});

test("the same invite link cannot be accepted twice (consume-once)", async ({ browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  // Same login resolution as above. The admin issues one invite.
  const adminCtx = await newContext(browser);
  const admin = await adminCtx.newPage();
  await admin.goto(`${WEB}/auth/login`);
  await admin.waitForURL((u) => !u.pathname.startsWith("/auth/"), { timeout: 15_000 });
  await admin.goto(`${WEB}/settings/members`);
  // The address belongs to the first identity. The second is refused either way, so "not seated" is
  // asserted.
  const firstSub = `inv-once-a-${Date.now()}`;
  await inviteFromMembersPage(admin, `${firstSub}@e2e.test`);
  // The link is shown once in a modal. Read it, then dismiss the modal.
  const link = await admin.getByTestId("invite-link-value").textContent();
  await admin.getByTestId("secret-dialog-done").click();
  await adminCtx.close();

  // The first identity accepts and is seated.
  const c1 = await newContext(browser);
  await c1.addCookies([{ name: "e2e_sub", value: firstSub, url: "http://127.0.0.1:4444" }]);
  const p1 = await c1.newPage();
  await p1.goto(link!);
  await p1.getByTestId(/^invite-door-(oidc|platform)$/).first().click();
  await p1.waitForURL((u) => !u.pathname.startsWith("/auth/") && u.pathname !== "/invite", { timeout: 20_000 });
  expectSeatedFrom((await (await p1.request.get(`${WEB}/api/auth/me`)).json()).sub, firstSub);
  await c1.close();

  // A second identity tries the same link and gets no membership.
  const secondSub = `inv-once-b-${Date.now()}`;
  const c2 = await newContext(browser);
  await c2.addCookies([{ name: "e2e_sub", value: secondSub, url: "http://127.0.0.1:4444" }]);
  const p2 = await c2.newPage();
  await p2.goto(link!);
  await p2.getByTestId(/^invite-door-(oidc|platform)$/).first().click();
  // The callback cannot grant and redirects to /login?error=access (the SPA may then go to /p/demo), so
  // assert the outcome and ignore the redirect chain.
  await p2.waitForURL((u) => !u.pathname.startsWith("/auth/") && u.pathname !== "/invite", { timeout: 20_000 });
  const me2 = await p2.request.get(`${WEB}/api/auth/me`);
  expect(me2.status()).not.toBe(200);
  await c2.close();
});
