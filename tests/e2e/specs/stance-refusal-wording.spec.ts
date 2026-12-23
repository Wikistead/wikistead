import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";
import { openDemo, sleep } from "../helpers";

// When "passkeys only" is refused (409) for an admin who holds only an authenticator app, the screen
// shows the server's sentence naming the passkey requirement, the option is disabled, and the API
// refuses the write too.
test.describe.configure({ mode: "serial" });

const TENANT = "tenant_dev";
const STAMP = Date.now().toString(36);
const ADMIN = "dev-user";

const dbUrl = (() => {
  if (process.env.DATABASE_ADMIN_URL) return process.env.DATABASE_ADMIN_URL;
  for (const f of [".env.e2e.local", ".env.e2e"]) {
    try {
      const line = readFileSync(resolve(import.meta.dirname, "../../..", f), "utf8")
        .split("\n").find((l) => l.startsWith("DATABASE_ADMIN_URL="));
      if (line) return line.slice("DATABASE_ADMIN_URL=".length).trim();
    } catch { /* try the next file */ }
  }
  throw new Error("no DATABASE_ADMIN_URL for the e2e stack");
})();
const sql = postgres(dbUrl);

type Prefs = { second_factor_required: boolean; second_factor_kinds: string; local_login_enabled: boolean };
let prior: Prefs | null = null;

const setStance = (kinds: string) => sql`
  INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds, local_login_enabled)
  VALUES (${TENANT}, ${kinds !== "off"}, ${kinds}, TRUE)
  ON CONFLICT (tenant_id) DO UPDATE
    SET second_factor_required = ${kinds !== "off"}, second_factor_kinds = ${kinds}, local_login_enabled = TRUE`;

const stanceInDb = async (): Promise<string> => {
  const [row] = await sql<{ v: string }[]>`
    SELECT second_factor_kinds AS v FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`;
  return row?.v ?? "off";
};

/** Remove the factors this file added to the shared tenant's admin. */
const clearMine = () =>
  sql`DELETE FROM member_factors WHERE tenant_id = ${TENANT} AND member_sub = ${ADMIN} AND label LIKE 'stance-wording-%'`
    .catch(() => {});

test.beforeAll(async () => {
  const [row] = await sql<Prefs[]>`
    SELECT second_factor_required, second_factor_kinds, local_login_enabled
    FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`;
  prior = row ?? null;
  await clearMine();
});

test.afterAll(async () => {
  await clearMine();
  if (prior) {
    await sql`
      UPDATE tenant_login_prefs
      SET second_factor_required = ${prior.second_factor_required},
          second_factor_kinds = ${prior.second_factor_kinds},
          local_login_enabled = ${prior.local_login_enabled}
      WHERE tenant_id = ${TENANT}`.catch(() => {});
  } else {
    // The seed writes no prefs row, so delete ours or "second factor required" leaks into later specs.
    await sql`DELETE FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`.catch(() => {});
  }
  await sql.end();
});

/** The admin holds an authenticator app and no passkey, so `any` is satisfied and `passkey` is not. */
async function adminHoldsOnlyAnApp(): Promise<void> {
  await clearMine();
  await sql`
    INSERT INTO member_factors (tenant_id, member_sub, kind, label, confirmed_at)
    VALUES (${TENANT}, ${ADMIN}, 'totp', ${`stance-wording-app-${STAMP}`}, now())`;
  await setStance("any");
}

/** The server's passkey minimum, which the screen prints. Read it so the test does not hardcode it. */
async function passkeyFloor(page: Page): Promise<number> {
  const got = await page.request.get("/api/admin/login-methods",
    { headers: { authorization: "Bearer dev-token" } });
  const body = await got.json() as { secondFactorRequired: { stanceFloors: Record<string, number> } };
  const floor = body.secondFactorRequired?.stanceFloors?.passkey;
  expect(floor, "the server reports a passkey minimum").toBeGreaterThan(0);
  return floor;
}

test("the refusal names two passkeys, not the factor the admin already has", async ({ page }) => {
  test.setTimeout(240_000);
  await adminHoldsOnlyAnApp();

  await page.addInitScript(() => { try { localStorage.setItem("wks.lang", "en"); } catch { /* private */ } });
  await openDemo(page);
  await page.goto("/admin/auth");
  await expect(page.getByTestId("second-factor-kinds")).toBeVisible({ timeout: 20_000 });
  await sleep(600);

  const said = (await page.getByTestId("stance-refused-passkey").innerText()).replace(/\s+/g, " ");
  // The sentence must say how many passkeys are needed.
  const floor = await passkeyFloor(page);
  expect(said, `the reason says how many passkeys: ${said}`)
    .toMatch(new RegExp(`\\b${floor}\\b.*passkeys`, "i"));
  // It must not tell an admin who already has a factor to enrol one.
  expect(said, `tells an enrolled admin to enrol: ${said}`)
    .not.toMatch(/enrol a second factor on an admin account/i);
});

test("an option that could only ever 409 is not offered as a choice", async ({ page }) => {
  test.setTimeout(240_000);
  await adminHoldsOnlyAnApp();

  await page.addInitScript(() => { try { localStorage.setItem("wks.lang", "en"); } catch { /* private */ } });
  await openDemo(page);
  await page.goto("/admin/auth");
  await expect(page.getByTestId("second-factor-kinds")).toBeVisible({ timeout: 20_000 });
  await sleep(600);

  await page.getByTestId("second-factor-kinds-select").click();
  const refused = page.getByRole("option", { name: /passkeys only/i });
  await expect(refused, "the unavailable option is disabled").toHaveAttribute("aria-disabled", "true");
  // the other options stay selectable (the admin holds an authenticator app)
  await expect(page.getByRole("option", { name: /authenticator apps only/i }),
    "an available option is still offered").not.toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("stance-refused-totp"),
    "an available option shows no refusal reason").toHaveCount(0);
});

test("the server refuses it too, for a caller who never saw the picker", async ({ request }) => {
  test.setTimeout(180_000);
  await adminHoldsOnlyAnApp();

  // the server enforces it regardless of the disabled option
  const res = await request.patch("/api/admin/login-methods", {
    data: { secondFactorKinds: "passkey" },
    headers: { authorization: "Bearer dev-token", "sec-fetch-site": "same-origin" },
  });
  expect(res.status(), "the write is refused").toBe(409);
  // Use `message`. Fastify's default serialiser puts the status name in `error`.
  const body = await res.json() as { code: string; message: string };
  expect(body.code, "the code names the unmet requirement").toBe("admin_passkey_floor");
  // the API's message states the same number
  const view = await (await request.get("/api/admin/login-methods",
    { headers: { authorization: "Bearer dev-token" } })).json() as
    { secondFactorRequired: { stanceFloors: Record<string, number> } };
  const floor = view.secondFactorRequired.stanceFloors.passkey;
  expect(floor, "the server reports a passkey minimum").toBeGreaterThan(0);
  expect(body.message).toMatch(new RegExp(`\\b${floor}\\b.*passkeys`, "i"));
  expect(await stanceInDb(), "nothing is written").toBe("any");
});
