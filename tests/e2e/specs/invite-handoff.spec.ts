import { test, expect } from "@playwright/test";
import { openDemo, sleep, inviteFromMembersPage, showPendingInvites } from "../helpers";
import { FLAKY_UNDER_LOAD } from "../skip-reasons";

// An admin can reissue a pending invitation's link from its row. On a self-hosted tenant without mail,
// the link shown at creation is the only copy, so losing it would otherwise mean revoking and inviting
// again.
//
// The skip sits in a `describe` because the test requests `page`, which Playwright resolves before an
// in-body skip runs.
test.describe(() => {
  test.skip(true, FLAKY_UNDER_LOAD);

  test("a pending invitation can be handed over again from its own row", async ({ page }) => {
    test.setTimeout(120_000);
    await openDemo(page);
    await page.goto("/admin/members");
    await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 20_000 });

    // Create an invitation through the admin flow.
    const addr = `handoff-${Date.now().toString(36)}@e2e.test`;
    await inviteFromMembersPage(page, addr);
    // The link arrives in a modal that must be dismissed before the list can be used.
    const link = page.getByTestId("invite-link-value");
    await expect(link).toBeVisible({ timeout: 20_000 });
    const before = (await link.textContent())!.trim();
    expect(before, "the create flow produced a link").toMatch(/\/invite\?token=/);
    await expect(page.getByTestId("invite-link-copy"), "the link can be copied").toBeVisible();
    await page.getByTestId("secret-dialog-done").click();
    await expect(link).toBeHidden({ timeout: 10_000 });
    // Pending invitations are in the list's "Pending" view.
    await showPendingInvites(page);

    const row = page.locator('[data-testid="invite-row"]').filter({ hasText: addr });
    await expect(row, "the invitation is listed as pending").toBeVisible({ timeout: 20_000 });

    // Reissuing is a dialog opened from the row, and opening it issues nothing. Separate "new link" and
    // "resend" buttons would invalidate the link the recipient already holds.
    await expect(row.getByTestId("invite-reissue"), "no separate reissue button").toHaveCount(0);
    await expect(row.getByTestId("invite-resend")).toHaveCount(0);
    // Count reissue requests: right after the dialog opens, a pending request looks like none at all.
    const minted: string[] = [];
    page.on("request", (r) => { if (/\/invites\/[^/]+\/reissue/.test(r.url())) minted.push(r.url()); });

    const openBtn = row.getByTestId("invite-link-open");
    const dialog = page.getByTestId("invite-link-dialog");
    // One click must open the dialog. `MembersPage` keys `<SecretDialog>` on a per-open counter so a
    // late outside-pointerdown from the closed create dialog cannot close the new one.
    await openBtn.click();
    await expect(dialog, "the hand-off dialog opens on the first click").toBeVisible({ timeout: 4000 });
    await sleep(1200); // long enough for a request on open to be sent
    expect(minted.length, `opening it issued a link: ${JSON.stringify(minted)}`).toBe(0);
    await expect(link, "there is nothing to copy yet").toBeHidden();
    const warning = (await page.getByTestId("invite-link-warn").textContent()) ?? "";
    expect(warning, `it says what issuing will cost: ${warning.slice(0, 200)}`)
      .toMatch(/stops the previous one|使えなくなります/);

    // The recipient's invitation is still the original.
    await page.getByTestId("secret-dialog-done").click();
    await sleep(400);
    await row.getByTestId("invite-link-open").click();
    await expect(page.getByTestId("invite-link-mint"), "the issue button is shown").toBeVisible();
    await page.getByTestId("invite-link-mint").click();

    await expect(link, "the new link arrives in the same modal").toBeVisible({ timeout: 20_000 });
    expect(minted.length, "exactly one request produced it").toBe(1);
    const after = (await link.textContent())!.trim();
    expect(after, "a usable link, not a confirmation message").toMatch(/\/invite\?token=/);
    expect(after, "the new link replaces the old one").not.toBe(before);
    await page.getByTestId("secret-dialog-done").click();

    // Still one invitation: reissuing must not add a row (or a seat).
    await expect(page.locator('[data-testid="invite-row"]').filter({ hasText: addr }), "still one invitation")
      .toHaveCount(1);

    // Clean up the invitation so it does not appear in later runs.
    await row.getByTestId("invite-revoke").click();
    await page.getByTestId("members-confirm").click();
    await sleep(500);
  });
});

// The pending list layout. Addresses of different lengths check that the controls line up across rows.
const INVITE = (i: number, email: string) => ({
  id: `i${i}`, email, role: "member", invitedBy: "dev-user",
  expiresAt: "2027-01-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z",
  lastEmailedAt: i % 2 === 0 ? "2026-01-01T00:00:00Z" : null,
});
const ADDRESSES = ["a@e.test", "considerably-longer-address@example-domain.test", "mid@sample.test"];

test("the pending list is a column of rows, and its controls line up", async ({ page }) => {
  test.setTimeout(90_000);
  await openDemo(page);
  await page.route("**/api/members/invites", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ invites: ADDRESSES.map((a, i) => INVITE(i, a)) }),
    });
  });
  await page.goto("/admin/members");
  await showPendingInvites(page);
  await expect(page.getByTestId("invite-list")).toBeVisible({ timeout: 20_000 });
  await sleep(400);

  const m = await page.evaluate(() => {
    const box = document.querySelector<HTMLElement>('[data-testid="invite-list"]')!;
    const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="invite-row"]')];
    const xOf = (r: HTMLElement, id: string) =>
      Math.round(r.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.getBoundingClientRect().x);
    return {
      rows: rows.length,
      revokeX: [...new Set(rows.map((r) => xOf(r, "invite-revoke")))],
      // each row has two controls: the link and revoke
      controls: [...new Set(rows.map((r) => r.querySelectorAll("button").length))],
      // No delivery column: it would say the same thing on every row.
      mailed: rows.filter((r) => r.querySelector('[data-testid="invite-mailed"]')).length,
      // no inline styles in this list
      inlineStyled: [...box.querySelectorAll("*")].filter((el) => el.getAttribute("style")).length,
      scrolls: box.scrollHeight > box.clientHeight + 1,
    };
  });

  expect(m.rows, "the stub filled the list").toBe(3);
  // The revoke control is at the same x regardless of address length.
  expect(m.revokeX.length, `revoke sits at ${JSON.stringify(m.revokeX)} across rows of different widths`).toBe(1);
  expect(m.mailed, "no row carries the delivery column").toBe(0);
  expect(m.controls, `each row carries two controls: ${JSON.stringify(m.controls)}`).toEqual([2]);
  expect(m.inlineStyled, "no element in the list styles itself inline").toBe(0);
  expect(m.scrolls, "three invitations do not need a scrollbar").toBe(false);
});

// The skip is in a `describe` because the test requests `page` (see above).
test.describe(() => {
  test.skip(true, FLAKY_UNDER_LOAD);

  test("twenty or more invitations scroll inside the box instead of growing the page", async ({ page }) => {
    test.setTimeout(90_000);
    await openDemo(page);
    await page.route("**/api/members/invites", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      await route.fulfill({
        status: 200, contentType: "application/json",
        body: JSON.stringify({ invites: Array.from({ length: 40 }, (_, i) => INVITE(i, `bulk${i}@e.test`)) }),
      });
    });
    await page.goto("/admin/members");
    await showPendingInvites(page);
    await expect(page.getByTestId("invite-list")).toBeVisible({ timeout: 20_000 });
    await sleep(500);

    const m = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('[data-testid="invite-list"]')!;
      return {
        rows: document.querySelectorAll('[data-testid="invite-row"]').length,
        scrolls: box.scrollHeight > box.clientHeight + 1,
        boxHeight: Math.round(box.getBoundingClientRect().height),
      };
    });
    expect(m.rows, "the stub filled the list").toBeGreaterThan(20);
    expect(m.scrolls, "the box scrolls rather than the page growing").toBe(true);
    expect(m.boxHeight, `the box stops growing (${m.boxHeight}px)`).toBeLessThan(500);
  });
});
