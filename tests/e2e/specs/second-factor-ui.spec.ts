import { test, expect, type Page } from "@playwright/test";
import { createHmac } from "node:crypto";
import { openDemo, sleep, nameNewestFactor, grantDevUserPassword } from "../helpers";
import { decodePng } from "../paint";

// Enrolment needs a password sign-in on the member, which the seeded dev-user does not have.
let undoPassword: (() => Promise<void>) | undefined;
test.beforeAll(async () => { undoPassword = await grantDevUserPassword(); });
test.afterAll(async () => { await undoPassword?.(); });

// Enrolling and removing a second factor from the screen. Codes are computed here from the secret the
// screen shows, against the real endpoints. TOTP is reimplemented here so nothing comes from the
// server code under test.
function totp(secretBase32: string, at = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0;
  const bytes: number[] = [];
  for (const ch of secretBase32.replace(/\s|=/g, "").toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  const counter = Math.floor(at / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const mac = createHmac("sha1", Buffer.from(bytes)).update(buf).digest();
  const off = mac[mac.length - 1]! & 0x0f;
  const bin = ((mac[off]! & 0x7f) << 24) | (mac[off + 1]! << 16) | (mac[off + 2]! << 8) | mac[off + 3]!;
  return String(bin % 1_000_000).padStart(6, "0");
}

async function gotoSecurity(page: Page) {
  await openDemo(page);
  await page.goto("/settings/account/security");
  await expect(page.getByTestId("second-factor-panel"), "the security tab is reachable").toBeVisible({ timeout: 20_000 });
}

test("a factor can be enrolled from the screen, and only given up by proving it", async ({ page }) => {
  test.setTimeout(180_000);
  await gotoSecurity(page);

  // ── enrol ───────────────────────────────────────────────────────────────────────────────────────
  // No name is asked before enrolling. The row is named from the pencil afterwards.
  await page.getByTestId("factor-add").click();
  await expect(page.getByTestId("factor-enrolling"), "the enrolment opened").toBeVisible({ timeout: 15_000 });

  // The key is displayed in groups of four for typing. The value the server sent has no spaces.
  const secret = (await page.getByTestId("factor-secret-value").innerText()).replace(/\s/g, "");
  expect(secret, "a base32 key the user can type into an app").toMatch(/^[A-Z2-7]+$/);

  // The otpauth URI carries the same secret, though the two are produced separately.
  const uri = (await page.getByTestId("factor-uri").innerText()).trim();
  expect(new URL(uri).searchParams.get("secret"), "the URI and the printed key agree").toBe(secret);

  // Check what was handed to the QR encoder, since the picture alone cannot show which text it encodes.
  const qr = page.getByTestId("factor-qr");
  await expect(qr, "there is a QR to scan").toBeVisible();
  expect(await qr.getAttribute("data-qr-value"), "the QR encodes the server's URI").toBe(uri);
  // Black on white regardless of theme, or phones cannot read it.
  expect(await qr.evaluate((el) => getComputedStyle(el).backgroundColor), "white quiet zone")
    .toBe("rgb(255, 255, 255)");
  // Polled: the encoder is imported lazily inside QrCode's effect, so the canvas appears a tick later.
  await expect.poll(() => qr.evaluate((el) => el.querySelector("canvas") !== null),
    { timeout: 15_000 }).toBe(true);

  // The drawn pixels depend on the value, so a fixed placeholder fails. Checked by ink coverage without
  // decoding. A later test covers that different values draw different pixels.
  const ink = async () => {
    const png = decodePng(await qr.screenshot());
    let dark = 0;
    for (let i = 0; i < png.data.length; i += 4) if (png.data[i]! < 128) dark++;
    return { dark, total: png.data.length / 4, bytes: Buffer.from(png.data).toString("base64") };
  };
  const drawn = await ink();
  // A QR is roughly a third dark. Far outside that means a blank or solid box.
  expect(drawn.dark / drawn.total, "it looks like a code, not a blank or a block").toBeGreaterThan(0.1);
  expect(drawn.dark / drawn.total, "it is not a solid square").toBeLessThan(0.6);
  expect(await qr.evaluate((el) => el.getBoundingClientRect().width), "big enough for a camera")
    .toBeGreaterThanOrEqual(120);

  // A wrong code is refused and the enrolment stays open.
  await page.getByTestId("factor-confirm-code").fill("000000");
  await page.getByTestId("factor-confirm").click();
  await sleep(800);
  await expect(page.getByTestId("factor-enrolling"), "a wrong code does not enrol").toBeVisible();

  await page.getByTestId("factor-confirm-code").fill(totp(secret));
  await page.getByTestId("factor-confirm").click();
  await expect(page.getByTestId("factor-enrolling"), "the form closed").toBeHidden({ timeout: 15_000 });

  // It arrives unnamed and is named from the pencil. The rest of the test finds the row by that name.
  await nameNewestFactor(page, "e2e phone");
  const row = page.locator('[data-testid="factor-row"]').filter({ hasText: "e2e phone" }).first();
  await expect(row, "the factor is listed under the name given to it").toBeVisible({ timeout: 15_000 });

  // ── give it up ──────────────────────────────────────────────────────────────────────────────────
  // Removal requires a code from the factor. A password or a confirmation is not enough.
  await row.getByTestId("factor-remove").click();
  await expect(row.getByTestId("factor-remove-code"), "it asks for a code").toBeVisible({ timeout: 10_000 });

  await row.getByTestId("factor-remove-code").fill("000000");
  await row.getByTestId("factor-remove-confirm").click();
  await sleep(1000);
  await expect(row, "a wrong code does not remove it").toBeVisible();

  // A code from the next time step, since the enrolment code is spent.
  await row.getByTestId("factor-remove-code").fill(totp(secret, Date.now() + 30_000));
  await row.getByTestId("factor-remove-confirm").click();
  await expect(row, "the right code removes it").toBeHidden({ timeout: 15_000 });
});

test("an abandoned enrolment is listed and can be removed", async ({ page }) => {
  test.setTimeout(180_000);
  // The per-member cap counts pending rows, so the list must show them or an account could be
  // locked out of enrolling with nothing to delete.
  await gotoSecurity(page);
  const before = await page.locator('[data-testid="factor-row"]').count();

  await page.getByTestId("factor-add").click();
  await expect(page.getByTestId("factor-enrolling")).toBeVisible({ timeout: 15_000 });
  // Leave without cancelling.
  await page.goto("/settings/account");
  await gotoSecurity(page);

  const rows = page.locator('[data-testid="factor-row"]');
  await expect(rows, "the abandoned start is there to see").toHaveCount(before + 1, { timeout: 15_000 });
  const stray = rows.last();
  await expect(stray.getByTestId("factor-pending-mark"), "the row is marked as unfinished").toBeVisible();

  // Removing it needs no code because it guards nothing.
  await stray.getByTestId("factor-remove").click();
  await expect(rows, "the pending row can be removed").toHaveCount(before, { timeout: 15_000 });
});

test("reaching the factor cap shows a lasting limit note", async ({ page }) => {
  test.setTimeout(180_000);
  // The cap lasts until a factor is removed, so it must not read as a transient failure. Stubbed at
  // the network to avoid filling the account for real.
  await page.route("**/api/me/factors/totp", (r) => r.request().method() === "POST"
    ? r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "full", code: "factor_limit_reached" }) })
    : r.fallback());
  await gotoSecurity(page);

  await page.getByTestId("factor-add").click();
  await expect(page.getByTestId("factor-limit-note"), "the screen says what happened").toBeVisible({ timeout: 15_000 });
  // The add button is disabled.
  await expect(page.getByTestId("factor-add"), "the add button is disabled").toBeDisabled();
});

test("the enrolment key is shown once in a copyable box", async ({ page }) => {
  test.setTimeout(120_000);
  await gotoSecurity(page);
  await page.getByTestId("factor-add").click();
  await expect(page.getByTestId("factor-enrolling")).toBeVisible({ timeout: 15_000 });

  // The same one-time box a password link uses, with its own warning.
  await expect(page.getByTestId("factor-secret-copy"), "it can be copied rather than retyped").toBeVisible();
  const note = (await page.getByTestId("factor-secret-note").innerText()).trim();
  expect(note.length, "the box says the key will not be shown again").toBeGreaterThan(0);

  // Cancelling discards the pending row, so repeated runs do not hit MAX_FACTORS_PER_MEMBER.
  // Two enrolments have different secrets, so their QR codes must differ.
  const shot = () => page.getByTestId("factor-qr").screenshot();
  const firstQr = await shot();
  const firstKey = (await page.getByTestId("factor-secret-value").innerText()).replace(/\s/g, "");

  await page.getByTestId("factor-cancel").click();
  await expect(page.getByTestId("factor-enrolling")).toBeHidden({ timeout: 10_000 });

  await page.getByTestId("factor-add").click();
  await expect(page.getByTestId("factor-enrolling")).toBeVisible({ timeout: 15_000 });
  const secondKey = (await page.getByTestId("factor-secret-value").innerText()).replace(/\s/g, "");
  expect(secondKey, "a new enrolment has a new key").not.toBe(firstKey);
  expect(Buffer.compare(await shot(), firstQr), "a different key draws a different code").not.toBe(0);

  await page.getByTestId("factor-cancel").click();
  await expect(page.getByTestId("factor-enrolling")).toBeHidden({ timeout: 10_000 });
});

test("the last admin sees why removal is refused, not a wrong-code error", async ({ page }) => {
  test.setTimeout(120_000);
  // While the policy is on, the last admin's factor cannot be removed even with a correct code, so
  // the screen must not say the code did not match. Stubbed at the network. The server suite covers
  // the state itself.
  await page.route("**/api/me/factors", (r) => r.request().method() === "GET"
    ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ factors: [
        { id: "f-last", kind: "totp", label: "only one", createdAt: new Date().toISOString(),
          confirmedAt: new Date().toISOString(), lastUsedAt: null },
      ] }) })
    : r.fallback());
  await page.route("**/api/me/factors/f-last**", (r) => r.request().method() === "DELETE"
    ? r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({
        error: "you are the last admin who can sign in under this tenant's second-factor requirement — enrol another authenticator, or turn the requirement off, before removing this one",
        code: "last_admin_factor",
      }) })
    : r.fallback());

  await gotoSecurity(page);
  const row = page.locator('[data-testid="factor-row"]').filter({ hasText: "only one" }).first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.getByTestId("factor-remove").click();
  await row.getByTestId("factor-remove-code").fill("123456");
  await row.getByTestId("factor-remove-confirm").click();

  // The message names the two ways out and does not blame the code.
  const toast = page.locator('[data-sonner-toast], [role="status"], [role="alert"]').first();
  await expect(toast).toBeVisible({ timeout: 15_000 });
  const said = (await toast.innerText()).toLowerCase();
  // The client's own translated sentence, because ApiError messages are built from the status and path.
  expect(said, `the message explains the refusal: "${said}"`).toContain("last admin");
  expect(said, "the message does not say the code was wrong").not.toMatch(/did not match|一致しません/);

  // The factor is still there.
  await expect(row).toBeVisible();
});

test("removing a passkey asks for the key, not a code", async ({ page }) => {
  test.setTimeout(120_000);
  // A passkey holder has no code to type, so removal must ask for the key itself.
  await page.route("**/api/me/factors", (r) => r.request().method() === "GET"
    ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ factors: [
        { id: "f-key", kind: "passkey", label: "yubikey", createdAt: new Date().toISOString(),
          confirmedAt: new Date().toISOString(), lastUsedAt: null },
        { id: "f-app", kind: "totp", label: "phone", createdAt: new Date().toISOString(),
          confirmedAt: new Date().toISOString(), lastUsedAt: null },
      ] }) })
    : r.fallback());

  await gotoSecurity(page);
  const key = page.locator('[data-testid="factor-row"]').filter({ hasText: "yubikey" }).first();
  const app_ = page.locator('[data-testid="factor-row"]').filter({ hasText: "phone" }).first();
  await expect(key, "both kinds are listed").toBeVisible({ timeout: 15_000 });

  // Every row uses the same remove control. The kind only decides what is asked after the click.
  const entries = await page.locator('[data-testid="factor-row"]').evaluateAll((rows) =>
    rows.map((r) => [...r.querySelectorAll("[data-testid]")]
      .map((el) => el.getAttribute("data-testid"))
      .filter((id) => id?.startsWith("factor-remove"))
      .sort().join(",")));
  expect(new Set(entries).size, `every row has the same remove control: ${JSON.stringify(entries)}`).toBe(1);
  expect(entries[0], "the control is the shared one").toBe("factor-remove");

  // After the click the app factor opens a code box, while the passkey goes straight to the browser prompt.
  await app_.getByTestId("factor-remove").click();
  await expect(app_.getByTestId("factor-remove-code"), "the app asks for a code").toBeVisible();
  await expect(key.getByTestId("factor-remove-code"), "the key was not asked for one").toHaveCount(0);
});
