import { test, expect } from "@playwright/test";
import { openDemo, sleep, nameNewestFactor, grantDevUserPassword } from "../helpers";

// Enrolment is offered only to members with a password, and the seeded dev-user has none.
let undoPassword: (() => Promise<void>) | undefined;
test.beforeAll(async () => { undoPassword = await grantDevUserPassword(); });
test.afterAll(async () => { await undoPassword?.(); });

// Second-factor panel: icon size on delete, rename persistence and Japanese labels, against the real server.
const SEC = "/settings/account/security";

// Serial: starting an enrolment discards this member's abandoned starts, so parallel tests
// would delete each other's pending rows.
test.describe.configure({ mode: "serial" });

/** Compute the TOTP from the on-screen key, as an authenticator app would. */
async function totpFor(page: import("@playwright/test").Page, secretKey: string): Promise<string> {
  return page.evaluate(async (secret: string) => {
    const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = "";
    for (const ch of secret.toUpperCase()) { const i = A.indexOf(ch); if (i >= 0) bits += i.toString(2).padStart(5, "0"); }
    const bytes = new Uint8Array(Math.floor(bits.length / 8));
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
    const ctr = new Uint8Array(8);
    let step = Math.floor(Date.now() / 1000 / 30);
    for (let i = 7; i >= 0; i--) { ctr[i] = step & 0xff; step = Math.floor(step / 256); }
    const k = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, ctr));
    const off = mac[19]! & 0x0f;
    const bin = ((mac[off]! & 0x7f) << 24) | (mac[off + 1]! << 16) | (mac[off + 2]! << 8) | mac[off + 3]!;
    return String(bin % 1_000_000).padStart(6, "0");
  }, secretKey);
}

async function enrol(page: import("@playwright/test").Page, label: string): Promise<string> {
  // Wait for the panel: filling before hydration loses the value.
  await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
  // Retried once: spec files run in parallel as the same member, and another file's enrolment can
  // delete this pending row.
  for (let attempt = 0; ; attempt++) {
    await page.getByTestId("factor-add").click();
    try {
      await expect(page.getByTestId("factor-secret-value")).toBeVisible({ timeout: 15_000 });
      break;
    } catch (e) {
      if (attempt >= 1) throw e;
      await page.reload();
      await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
    }
  }
  // `factor-secret` is a wrapper with prose in it, so read the value element.
  const key = (await page.getByTestId("factor-secret-value").innerText()).replace(/\s/g, "");
  const code = await totpFor(page, key);
  await page.getByTestId("factor-confirm-code").fill(code);
  await page.getByTestId("factor-confirm").click();
  // The row is unnamed until renamed.
  await nameNewestFactor(page, label);
  await expect(page.getByTestId("factor-row").filter({ hasText: label })).toBeVisible({ timeout: 10_000 });
  return key;
}

/** Remove the factor: the shared account is capped at ten. */
async function removeFactor(page: import("@playwright/test").Page, label: string, key: string): Promise<void> {
  // Wait for the panel first, since count() is 0 on a page that has not rendered.
  await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("factor-add")).toBeVisible({ timeout: 20_000 });
  const row = page.getByTestId("factor-row").filter({ hasText: label });
  if (!(await row.count())) return;
  await row.first().getByTestId("factor-remove").click();
  const field = row.first().getByTestId("factor-remove-code");
  if (await field.count()) {
    await field.fill(await totpFor(page, key));
    await row.first().getByTestId("factor-remove-confirm").click();
  }
  await expect(row, "factor left behind").toHaveCount(0, { timeout: 10_000 });
}

test("pressing delete does not shrink the row's icon", async ({ page }) => {
  test.setTimeout(180_000);
  await openDemo(page);
  await page.goto(SEC);
  const name = `icon-${Date.now().toString(36)}`;
  const key = await enrol(page, name);

  const row = page.getByTestId("factor-row").filter({ hasText: name });
  const shield = row.locator("svg").first();
  const before = await shield.boundingBox();

  await row.getByTestId("factor-remove").click();
  await expect(row.getByTestId("factor-remove-code")).toBeVisible({ timeout: 5_000 });
  await sleep(200); // wait out transitions
  const after = await shield.boundingBox();

  // Without flex-none the svg can shrink once the row holds an input and buttons.
  expect(before, "shield has a box").not.toBeNull();
  expect(after!.width, `icon shrank: ${before!.width} → ${after!.width}`).toBeCloseTo(before!.width, 0);
  expect(after!.height, "height").toBeCloseTo(before!.height, 0);
  expect(after!.width, "icon keeps its size").toBeGreaterThan(12);
  await page.reload();
  await removeFactor(page, name, key);
});

test("a factor can be renamed, and the new name outlives a reload", async ({ page }) => {
  test.setTimeout(180_000);
  await openDemo(page);
  await page.goto(SEC);
  const name = `rn-${Date.now().toString(36)}`;
  const key = await enrol(page, name);

  const row = page.getByTestId("factor-row").filter({ hasText: name });
  await row.getByTestId("factor-rename").click();
  const renamed = `${name}-2`;
  await page.getByTestId("factor-rename-input").fill(renamed);
  await page.getByTestId("factor-rename-save").click();
  await expect(page.getByTestId("factor-row").filter({ hasText: renamed })).toBeVisible({ timeout: 10_000 });

  // Reload to check the name was saved on the server.
  await page.reload();
  await expect(page.getByTestId("factor-row").filter({ hasText: renamed }), "new name not persisted")
    .toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("factor-row").filter({ hasText: new RegExp(`${name}$`) }), "the old name is gone")
    .toHaveCount(0);
  await removeFactor(page, renamed, key);
});

test("renaming asks for no code", async ({ page }) => {
  test.setTimeout(180_000);
  await openDemo(page);
  await page.goto(SEC);
  const name = `nc-${Date.now().toString(36)}`;
  const key = await enrol(page, name);

  const row = page.getByTestId("factor-row").filter({ hasText: name });
  await row.getByTestId("factor-rename").click();
  // Unlike removal, renaming needs no code.
  await expect(row.getByTestId("factor-remove-code"), "rename asked for a code").toHaveCount(0);
  await page.getByTestId("factor-rename-input").fill(`${name}-ok`);
  await page.getByTestId("factor-rename-save").click();
  await expect(page.getByTestId("factor-row").filter({ hasText: `${name}-ok` })).toBeVisible({ timeout: 10_000 });
  await removeFactor(page, `${name}-ok`, key);
});

test("Japanese labels use consistent wording", async ({ page }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => { try { localStorage.setItem("wks.lang", "ja"); } catch { /* private mode */ } });
  await openDemo(page);
  await page.goto(SEC);
  await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
  // Read the whole page: the title and description are outside `second-factor-panel`.
  const text = await page.locator("body").innerText();

  // The old phrasings must be absent.
  expect(text, "old wording: 2 段階のサインイン").not.toContain("2 段階のサインイン");
  expect(text, "old wording: コードを聞きます").not.toContain("コードを聞きます");
  expect(text, "old wording: 動くことを確かめます").not.toContain("動くことを確かめます");

  // One screen must not mix the two Japanese verbs for removal.
  const name = `ja-${Date.now().toString(36)}`;
  const key = await enrol(page, name);
  const after = await page.locator("body").innerText();
  expect(after.includes("外す") && after.includes("削除"), "both 外す and 削除 on one screen").toBe(false);

  await page.getByTestId("factor-add").click();
  await expect(page.getByTestId("factor-secret-value")).toBeVisible({ timeout: 15_000 });
  await page.reload();
  const mark = page.getByTestId("factor-pending-mark").first();
  await expect(mark).toBeVisible({ timeout: 20_000 });
  expect((await mark.innerText()).trim(), "label is still 未完了").not.toBe("未完了");
  // Remove pending rows. They need no code.
  const pending = page.getByTestId("factor-row").filter({ hasText: /確認待ち/ });
  while (await pending.count()) {
    await pending.first().getByTestId("factor-remove").click();
    await sleep(400);
  }
  await removeFactor(page, name, key);
  // Remove leftovers from a retried enrolment.
  for (const stray of await page.getByTestId("factor-row").all()) {
    await stray.getByTestId("factor-remove").click();
    const f = stray.getByTestId("factor-remove-code");
    if (await f.count()) { await f.fill(await totpFor(page, key)); await stray.getByTestId("factor-remove-confirm").click(); }
    await sleep(400);
  }
  // The member is shared with other factor specs, so nothing may be left behind.
  await page.reload();
  // toHaveCount(0) also passes before the panel renders.
  await expect(page.getByTestId("second-factor-panel")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("factor-add"), "panel loaded").toBeVisible();
  await expect(page.getByTestId("factor-row"), "factors left behind")
    .toHaveCount(0, { timeout: 15_000 });
});
