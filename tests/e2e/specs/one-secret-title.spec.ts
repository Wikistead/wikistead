import { test, expect } from "@playwright/test";
import { openDemo, sleep, inviteFromMembersPage, showPendingInvites } from "../helpers";

// The invite link dialog has the same title whether opened from the invite form or a pending row's menu,
// and the title does not end in a colon.
test("the invite link dialog has the same title from either entry point", async ({ page }) => {
  test.setTimeout(120_000);
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 20_000 });
  await sleep(600);

  // 1: the form. Creating an invite opens the dialog with the new link.
  const addr = `invite-title-${Date.now().toString(36)}@e2e.test`;
  await inviteFromMembersPage(page, addr);
  const dialog = page.getByTestId("invite-link-dialog");
  await expect(dialog, "the form's dialog opened").toBeVisible({ timeout: 20_000 });
  const fromForm = (await dialog.getByRole("heading").first().innerText()).trim();
  const noteFromForm = (await dialog.getByTestId("invite-link-note").innerText()).trim();
  await page.getByTestId("secret-dialog-done").click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });

  // 2: the pending row's menu.
  await showPendingInvites(page);
  const row = page.locator('[data-testid="invite-row"]').filter({ hasText: addr }).first();
  await expect(row, "the invitation is listed").toBeVisible({ timeout: 20_000 });
  await row.getByTestId("invite-link-open").click();
  await expect(dialog, "the row's dialog opened").toBeVisible({ timeout: 10_000 });
  const fromRow = (await dialog.getByRole("heading").first().innerText()).trim();

  expect(fromForm, `the two entry points name the secret differently: "${fromForm}" vs "${fromRow}"`).toBe(fromRow);
  // A heading is not a label, so no trailing colon.
  expect(fromForm, "a title does not end in a colon").not.toMatch(/[:：]\s*$/);

  // The body text matches too. Both attempt email, since the note may depend on whether the link was sent.
  await dialog.getByTestId("invite-link-mint-mail").click();
  await expect(dialog.getByTestId("invite-link-value"), "the row minted a link").toBeVisible({ timeout: 15_000 });
  const noteFromRow = (await dialog.getByTestId("invite-link-note").innerText()).trim();
  expect(noteFromRow, `the same secret reads differently by entry point:\n  form: "${noteFromForm}"\n  row:  "${noteFromRow}"`)
    .toBe(noteFromForm);

  await page.keyboard.press("Escape");
  await sleep(300);
  // Remove this spec's invitations.
  await row.getByTestId("invite-revoke").click();
  await page.getByTestId("members-confirm").click();
  await sleep(500);
});
