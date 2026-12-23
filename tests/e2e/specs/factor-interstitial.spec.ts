import { test, expect } from "@playwright/test";
import { createHmac } from "node:crypto";
import { sleep } from "../helpers";

// The second-factor step of password sign-in, with the server stubbed at the network.
// The TOTP code is computed from the secret the stub returns, so wrong fields or ids fail.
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

const SECRET = "JBSWY3DPEHPK3PXP";
// The recovery screen always shows the password form; /login shows it only if the tenant selected it.
const RECOVERY = "/login/recovery";
const json = (body: unknown, status = 200) =>
  ({ status, contentType: "application/json", body: JSON.stringify(body) });

test.describe("the sign-in screen's second step", () => {
  test("asks for a code when the member already holds a factor", async ({ page }) => {
    test.setTimeout(120_000);
    await page.route("**/api/auth/local/login", (r) => r.fulfill(json({ ok: false, factor: "required" })));
    let presented: unknown = null;
    await page.route("**/api/auth/local/factor", async (r) => {
      presented = JSON.parse(r.request().postData() ?? "{}");
      await r.fulfill(json({ ok: true, returnTo: "/" }));
    });

    await page.goto(RECOVERY);
    await expect(page.getByTestId("login-local"), "password form visible").toBeVisible({ timeout: 20_000 });
    await page.getByTestId("login-local-identifier").fill("someone@example.test");
    await page.getByTestId("login-local-password").fill("hunter2");
    await page.getByTestId("login-local-submit").click();

    // The password form is removed so the user is not asked to retype it.
    await expect(page.getByTestId("login-factor-step")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("login-local"), "password step hidden").toBeHidden();
    await expect(page.getByTestId("login-factor-enrol-start"), "no enrolment offered").toHaveCount(0);

    const code = totp(SECRET);
    await page.getByTestId("login-factor-code").fill(code);
    await page.getByTestId("login-factor-submit").click();
    await sleep(600);
    expect(presented, "the code is sent to the server").toMatchObject({ code });
  });

  test("offers enrolment when there is nothing to present, and the key leads somewhere", async ({ page }) => {
    test.setTimeout(120_000);
    // Policy on but never enrolled: without this path the member can never sign in.
    await page.route("**/api/auth/local/login", (r) => r.fulfill(json({ ok: false, factor: "enrolment-required" })));
    await page.route("**/api/auth/local/factor/enrol", (r) =>
      r.fulfill(json({ factorId: "f-new", secret: SECRET, uri: `otpauth://totp/W:a?secret=${SECRET}` }, 201)));
    let confirmed: { url: string; body: unknown } | null = null;
    await page.route("**/api/auth/local/factor/enrol/*/confirm", async (r) => {
      confirmed = { url: r.request().url(), body: JSON.parse(r.request().postData() ?? "{}") };
      await r.fulfill(json({ ok: true, returnTo: "/" }));
    });

    await page.goto(RECOVERY);
    await page.getByTestId("login-local-identifier").fill("newcomer@example.test");
    await page.getByTestId("login-local-password").fill("hunter2");
    await page.getByTestId("login-local-submit").click();

    // No code box for someone with no authenticator.
    await expect(page.getByTestId("login-factor-enrol-start")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("login-factor-code"), "no code box yet").toHaveCount(0);

    await page.getByTestId("login-factor-enrol-start").click();
    // The key is displayed in groups of four. The spaces are presentation only.
  const key = (await page.getByTestId("login-factor-secret-value").innerText()).replace(/\s/g, "");
    expect(key, "the secret key").toBe(SECRET);
    await expect(page.getByTestId("login-factor-secret-copy"), "copy button").toBeVisible();

    // The QR must encode the server's uri, because a component given `undefined` still renders an empty box.
    const qr = page.getByTestId("login-factor-qr");
    await expect(qr, "QR code shown").toBeVisible();
    expect(await qr.getAttribute("data-qr-value"), "QR encodes the server uri")
      .toBe((await page.getByTestId("login-factor-uri").innerText()).trim());
    // QrCode imports its encoder lazily, so the canvas appears a tick later.
    await expect.poll(() => qr.evaluate((el) => el.querySelector("canvas") !== null),
      { timeout: 15_000 }).toBe(true);
    expect(await qr.evaluate((el) => el.getBoundingClientRect().width), "QR large enough to scan")
      .toBeGreaterThanOrEqual(120);

    const code = totp(SECRET);
    await page.getByTestId("login-factor-enrol-code").fill(code);
    await page.getByTestId("login-factor-enrol-submit").click();
    await sleep(600);
    expect(confirmed, "confirmation sent").not.toBeNull();
    expect(confirmed!.url, "confirms the started enrolment").toContain("/f-new/confirm");
    expect(confirmed!.body).toMatchObject({ code });
  });

  test("a wrong code says so and stays on the step", async ({ page }) => {
    test.setTimeout(120_000);
    await page.route("**/api/auth/local/login", (r) => r.fulfill(json({ ok: false, factor: "required" })));
    await page.route("**/api/auth/local/factor", (r) =>
      r.fulfill(json({ error: "that code did not match", code: "factor_code_invalid" }, 401)));

    await page.goto(RECOVERY);
    await page.getByTestId("login-local-identifier").fill("someone@example.test");
    await page.getByTestId("login-local-password").fill("hunter2");
    await page.getByTestId("login-local-submit").click();
    await expect(page.getByTestId("login-factor-step")).toBeVisible({ timeout: 15_000 });

    await page.getByTestId("login-factor-code").fill("000000");
    await page.getByTestId("login-factor-submit").click();
    await expect(page.getByTestId("login-factor-error"), "error shown").toBeVisible({ timeout: 10_000 });
    // The code box stays so the user can retry.
    await expect(page.getByTestId("login-factor-code")).toBeVisible();
  });
});

// A browser without WebAuthn under a passkey-only policy gets a specific explanation.
test.describe("a browser without WebAuthn", () => {
  const enrolmentRequired = (kinds: string[]) => async (page: import("@playwright/test").Page) => {
    await page.route("**/api/auth/local/login", (r) =>
      r.fulfill(json({ ok: false, factor: "enrolment-required", kinds })));
    await page.goto(RECOVERY);
    await page.getByTestId("login-local-identifier").fill("nowebauthn@example.test");
    await page.getByTestId("login-local-password").fill("hunter2");
    await page.getByTestId("login-local-submit").click();
    await expect(page.getByTestId("login-factor-step")).toBeVisible({ timeout: 20_000 });
  };

  test("passkey-only without WebAuthn explains the problem", async ({ page }) => {
    await page.addInitScript(() => { Reflect.deleteProperty(window, "PublicKeyCredential"); });
    await enrolmentRequired(["passkey"])(page);

    const said = page.getByTestId("login-factor-unsupported");
    await expect(said, "no explanation shown without WebAuthn").toBeVisible({ timeout: 10_000 });
    const text = (await said.innerText()).trim();
    // The message must name the cause (this browser).
    expect(text.length, "the message is empty").toBeGreaterThan(20);
    expect(text, "the message does not name the browser").toMatch(/ブラウザ|browser/i);

    // Nothing is offered that cannot work.
    await expect(page.getByTestId("login-factor-enrol-passkey"), "passkey button offered").toHaveCount(0);
    await expect(page.getByTestId("login-factor-enrol-start"), "authenticator button offered")
      .toHaveCount(0);
  });

  test("no message when an authenticator app is also accepted", async ({ page }) => {
    // TOTP is also accepted here, so the browser is not a blocker.
    await page.addInitScript(() => { Reflect.deleteProperty(window, "PublicKeyCredential"); });
    await enrolmentRequired(["totp", "passkey"])(page);

    await expect(page.getByTestId("login-factor-unsupported"),
      "unsupported message shown although TOTP is accepted").toHaveCount(0);
    await expect(page.getByTestId("login-factor-enrol-start"), "TOTP enrolment offered")
      .toBeVisible({ timeout: 10_000 });
  });

  test("no message when the browser supports WebAuthn", async ({ page }) => {
    await enrolmentRequired(["passkey"])(page);
    await expect(page.getByTestId("login-factor-unsupported")).toHaveCount(0);
    await expect(page.getByTestId("login-factor-enrol-passkey"), "passkey enrolment offered")
      .toBeVisible({ timeout: 10_000 });
  });
});
