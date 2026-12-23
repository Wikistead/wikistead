import { test, expect } from "@playwright/test";
import { openScratch, sleep } from "../helpers";
import postgres from "postgres";
import { E2E } from "../fixtures";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The same user shows the same initials on every surface, derived from the display name.
// Returns the current value so a test can restore exactly what it overwrote.
async function seededDisplayName(sql: ReturnType<typeof postgres>): Promise<string | null> {
  const [row] = await sql<{ display_name: string | null }[]>`
    SELECT display_name FROM members WHERE tenant_id = 'tenant_dev' AND sub = 'dev-user'`;
  if (!row) throw new Error("the seeded dev-user member row is missing (broken shared fixture)");
  return row.display_name;
}

test("header initials come from the display name, not the sub", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  // PATCH /me/settings refuses an IdP-managed name, so set it on the members row.
  const sql = postgres(E2E.pgAdmin);
  // Restore the previous value: the seed, the issuer (`name: sub`) and this file disagree on it.
  const before = await seededDisplayName(sql);
  await sql`UPDATE members SET display_name = 'Canonical Name' WHERE sub = 'dev-user'`;
  try {
    await page.goto("/p/demo");
    await page.waitForSelector("[data-testid=user-menu]");
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector("[data-testid=user-menu]");
    await expect
      .poll(async () => (await page.getByTestId("user-menu").innerText()).trim(), { timeout: 8000 })
      .toBe("CN"); // "CN" for "Canonical Name" (the sub fallback would read "DE")
  } finally {
    await sql`UPDATE members SET display_name = ${before} WHERE sub = 'dev-user'`;
    await sql.end();
  }
});

// The created/updated meta resolves authors through the shared identity hook, which answers only for
// customized members. For the caller's own sub it uses the session, so meta and header agree.
test("the created/updated meta avatar matches the header for the same (un-customized) user", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  // Make display_name differ from the sub with no override, so a sub-derived label ("DE") and a
  // name-derived one ("DU") differ. The e2e login writes `name: sub`, so the write is required.
  const sql = postgres(E2E.pgAdmin);
  const before = await seededDisplayName(sql);
  await sql`UPDATE members SET display_name = 'Dev User' WHERE sub = 'dev-user'`;
  try {
  // a page authored by dev-user, since the seeded demo page has no byline
  await openScratch(page, `avatar-meta-${Date.now().toString(36)}`);
  await page.waitForSelector("[data-testid=user-menu]");
  await page.waitForSelector("[data-testid=page-meta]", { timeout: 8000 });

  const headerAvatar = page.getByTestId("user-avatar");
  const header = (await headerAvatar.innerText()).trim();
  const metaAvatars = page.getByTestId("page-meta").getByTestId("comment-avatar");
  await expect(metaAvatars.first()).toBeVisible({ timeout: 8000 });
  const metaInitials = (await metaAvatars.first().innerText()).trim();

  // same initials in header and meta
  expect(metaInitials, `meta initials must match the header (header=${header})`).toBe(header);

  // colour is seeded by the sub and must be shared
  const headerColor = await headerAvatar.evaluate((el) => getComputedStyle(el).backgroundColor);
  const metaColor = await metaAvatars.first().evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(metaColor, "same colour").toBe(headerColor);
  // a sub-derived label would read "DE"
  expect(metaInitials, "resolved from the display name, not the sub").not.toBe("DE");
  } finally {
    await sql`UPDATE members SET display_name = ${before} WHERE sub = 'dev-user'`;
    await sql.end();
  }
});
