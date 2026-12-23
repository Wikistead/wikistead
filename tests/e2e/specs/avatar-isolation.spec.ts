import { test, expect, type Page } from "@playwright/test";
import { WEB_REAL_PORT, expectSeatedFrom, inviteFromMembersPage } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A new member never sees another member's uploaded avatar, in a fresh browser context or after a
// login switch in the same context. dev-user's test avatar is always removed again, since
// avatar.spec expects dev-user to have none.
const WEB = `http://dev.localhost:${WEB_REAL_PORT}`;
const ISSUER = "http://127.0.0.1:4444";

// a valid 1x1 PNG (the upload is sniffed by magic bytes)
const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg+M/AAAADAQEAf6VYPAAAAABJRU5ErkJggg==";

async function loginDefault(page: Page): Promise<void> {
  await page.goto(`${WEB}/auth/login`);
  await page.waitForURL((u) => !u.pathname.startsWith("/auth/"), { timeout: 15_000 });
}

// An emailed invite only seats the owning address, and the e2e issuer asserts `<sub>@e2e.test`.
async function makeInvite(admin: Page, sub: string): Promise<string> {
  await admin.goto(`${WEB}/settings/members`);
  await inviteFromMembersPage(admin, `${sub}@e2e.test`);
  // the link is shown once in a modal
  const link = await admin.getByTestId("invite-link-value").textContent();
  await admin.getByTestId("secret-dialog-done").click();
  expect(link).toMatch(/\/invite\?token=inv_/);
  return link!;
}

// The page's issuer cookie selects the subject that accepts the invite.
async function acceptInvite(page: Page, link: string, sub: string): Promise<void> {
  await page.goto(link);
  await page.getByTestId(/^invite-door-(oidc|platform)$/).first().click();
  await page.waitForURL((u) => !u.pathname.startsWith("/auth/") && u.pathname !== "/invite", { timeout: 20_000 });
  const me = await page.request.get(`${WEB}/api/auth/me`);
  expect(me.status()).toBe(200);
  // the seated sub is minted as `wc<conn8>_<sub>`
  expectSeatedFrom((await me.json()).sub, sub);
}

test("a new member never sees another member's avatar", async ({ browser }) => {
  // dev-user uploads an avatar and sees it in their own header
  const ctxA = await newContext(browser);
  const pageA = await ctxA.newPage();
  await loginDefault(pageA); // default issuer subject is dev-user, a seeded admin
  const up = await pageA.request.put(`${WEB}/api/me/avatar`, { data: { data: PNG_1PX } });
  expect(up.status()).toBe(204);
  try {
    await pageA.goto(`${WEB}/`);
    const ownAvatar = pageA.getByTestId("user-avatar");
    await expect(ownAvatar.locator("img")).toHaveCount(1);
    const src = await ownAvatar.locator("img").getAttribute("src");
    expect(src).toContain("/members/dev-user/avatar-image");

    const subB1 = `avatar-iso-b1-${Date.now()}`;
    const subB2 = `avatar-iso-b2-${Date.now()}`;
    const link1 = await makeInvite(pageA, subB1);
    const link2 = await makeInvite(pageA, subB2);

    // 1. fresh context: B1 gets initials and A's image is never requested
    const ctxB = await newContext(browser);
    await ctxB.addCookies([{ name: "e2e_sub", value: subB1, url: ISSUER }]);
    const pageB = await ctxB.newPage();
    const fetchedA: string[] = [];
    pageB.on("request", (r) => { if (r.url().includes("/members/dev-user/avatar-image")) fetchedA.push(r.url()); });
    await acceptInvite(pageB, link1, subB1);
    await pageB.goto(`${WEB}/`);
    const b1Avatar = pageB.getByTestId("user-avatar");
    await expect(b1Avatar).toBeVisible();
    await expect(b1Avatar.locator("img"), "initials chip, no <img>").toHaveCount(0);
    expect(fetchedA, "dev-user's avatar is not requested").toHaveLength(0);
    await ctxB.close();

    // 2. same context: A logs out and B2 logs in
    await pageA.request.post(`${WEB}/api/auth/logout`);
    await ctxA.addCookies([{ name: "e2e_sub", value: subB2, url: ISSUER }]);
    const fetchedA2: string[] = [];
    pageA.on("request", (r) => { if (r.url().includes("/members/dev-user/avatar-image")) fetchedA2.push(r.url()); });
    await acceptInvite(pageA, link2, subB2);
    await pageA.goto(`${WEB}/`);
    const b2Avatar = pageA.getByTestId("user-avatar");
    await expect(b2Avatar).toBeVisible();
    await expect(b2Avatar.locator("img"), "no previous picture after login switch").toHaveCount(0);
    expect(fetchedA2, "dev-user's avatar is not requested").toHaveLength(0);
  } finally {
    // Restore dev-user's no-picture state. ctxA may now be B2's session, so log in afresh.
    const ctxC = await newContext(browser);
    const pageC = await ctxC.newPage();
    await loginDefault(pageC);
    await pageC.request.delete(`${WEB}/api/me/avatar`);
    await ctxC.close();
    await ctxA.close();
  }
});
