import { test, expect } from "@playwright/test";
import { openDemo, sleep, PAGE_API, DEV_USER_SHOWN, openShareDialog, openGeneralAccess } from "../helpers";

// The per-page Permissions dialog (manager only): grant a member access (also how someone is invited to
// a draft) and revoke it.
test("manager grants and revokes page access via the Permissions dialog", async ({ page }) => {
  await openDemo(page);
  const pageId = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: "perms page" }),
    });
    return (await r.json()).id as string;
  }, PAGE_API);

  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  // The creator (dev-user) has manage, so the header offers Share.
  await openShareDialog(page); // the header's Share button
  await expect(page.locator("[data-testid=share-dialog]")).toBeVisible();

  // The creator's own grant is listed.
  await expect(page.locator("[data-testid=grant-list]")).toContainText(DEV_USER_SHOWN);

  // Grant a member view access. The grantee is picked from the suggestions: the server rejects a sub
  // that belongs to no member (400 `not_a_member`), and typing alone picks nobody. Rows are counted
  // without matching text, since the label depends on what the server can resolve.
  const rows = page.locator("[data-testid=grant-item]");
  const before = await rows.count();
  // GET /pages/:id/access returns { grants, nextCursor }; one page holds this small list.
  const serverGrants = async () => page.evaluate(async ({ api, pageId }) =>
    ((await (await fetch(`${api}/pages/${pageId}/access`, { headers: { Authorization: "Bearer dev-token" } })).json()) as { grants: { grantee: string }[] }).grants.length,
    { api: PAGE_API, pageId });
  const grantsBefore = await serverGrants();

  await page.fill("[data-testid=grant-sub]", "d"); // the seeded subs the picker can offer for this page
  await expect(page.getByTestId("grant-candidates")).toBeVisible({ timeout: 8000 });
  await page.getByTestId("grant-candidate").first().click();
  await page.getByTestId("grant-relation").click();
  // Picker values carry a prefix (`builtin:` vs `role:`), so a custom role named `edit` is never
  // taken for the capability.
  await page.getByTestId("grant-relation-builtin:view").click();
  await page.click("[data-testid=grant-add]");
  await expect(rows).toHaveCount(before + 1);
  // The server holds the grant.
  await expect.poll(serverGrants, { timeout: 8000 }).toBe(grantsBefore + 1);

  // Revoke from the last item of the row's permission menu, which removes the row and the tuple.
  await rows.nth(before).locator("[data-testid=grant-permission]").click();
  await page.locator("[data-testid=grant-remove]:visible").click();
  await expect(rows).toHaveCount(before);
  await sleep(200);
  expect(await serverGrants()).toBe(grantsBefore);
});

// The private (allowlist) toggle: on makes the page private on the server, off clears it.
test("manager toggles a page private (allowlist) via the Permissions dialog", async ({ page }) => {
  await openDemo(page);
  const pageId = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: "private page" }),
    });
    return (await r.json()).id as string;
  }, PAGE_API);

  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await openShareDialog(page); // the header's Share button
  await expect(page.locator("[data-testid=share-dialog]")).toBeVisible();

  // Private is the "only people invited" option of the general-access menu.
  const general = page.locator("[data-testid=general-access]:visible");
  await expect(general).toHaveAttribute("data-value", "space"); // starts non-private

  const isPrivate = async () => page.evaluate(async ({ api, pageId }) =>
    (await (await fetch(`${api}/pages/${pageId}/private`, { headers: { Authorization: "Bearer dev-token" } })).json()).private as boolean,
    { api: PAGE_API, pageId });

  // Turning private on asks for confirmation first, since it revokes share links.
  await (await openGeneralAccess(page, "invited")).click();
  await expect(page.locator("[data-testid=private-confirm]")).toBeVisible();
  expect(await isPrivate(), "nothing changes before the confirm").toBe(false);
  await page.locator("[data-testid=private-confirm]").click();
  // Confirming applies it, and the share dialog reads it back.
  await expect.poll(isPrivate).toBe(true);
  await expect(general).toHaveAttribute("data-value", "invited");

  // A lock badge appears next to the title and in the sidebar tree.
  await expect(page.locator("[data-testid=title-private-lock]")).toBeVisible();
  await expect(page.locator("[data-testid=tree-private-lock]")).toHaveCount(1);

  // Back to space members: a plain change with no confirmation, after which the lock disappears.
  await (await openGeneralAccess(page, "space")).click();
  await expect(general).toHaveAttribute("data-value", "space");
  await expect.poll(isPrivate).toBe(false);
  await expect(page.locator("[data-testid=title-private-lock]")).toHaveCount(0);
});

// Privatising a page with an active share link warns with the count and revokes it.
test("privatising a page revokes its share links (confirm shows count)", async ({ page }) => {
  await openDemo(page);
  const pageId = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: "shared then private" }),
    });
    return (await r.json()).id as string;
  }, PAGE_API);

  // Create a page share link (guestAccess is entitled on the demo tenant). GET /pages/:id/share-links
  // returns { links, nextCursor }.
  const linkCount = async () => page.evaluate(async ({ api, pageId }) =>
    ((await (await fetch(`${api}/pages/${pageId}/share-links`, { headers: { Authorization: "Bearer dev-token" } })).json()) as { links: unknown[] }).links.length,
    { api: PAGE_API, pageId });
  await page.evaluate(async ({ api, pageId }) => {
    await fetch(`${api}/share-links`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ resource: { type: "page", id: pageId }, capability: "view" }),
    });
  }, { api: PAGE_API, pageId });
  expect(await linkCount()).toBe(1);

  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await openShareDialog(page); // the header's Share button
  await expect(page.locator("[data-testid=share-dialog] [data-testid=link-item]"), "the link is listed before").toHaveCount(1);
  await (await openGeneralAccess(page, "invited")).click();
  // The confirmation names the active link count.
  await expect(page.locator("[data-testid=confirm-dialog]")).toContainText("1");
  await page.locator("[data-testid=private-confirm]").click();

  // The share link is revoked and the page is private.
  await expect.poll(linkCount).toBe(0);
  // The open share dialog drops the revoked link instead of showing stale cache.
  await expect(page.locator("[data-testid=share-dialog] [data-testid=link-item]")).toHaveCount(0);
  expect(await page.evaluate(async ({ api, pageId }) =>
    (await (await fetch(`${api}/pages/${pageId}/private`, { headers: { Authorization: "Bearer dev-token" } })).json()).private as boolean,
    { api: PAGE_API, pageId })).toBe(true);
});
