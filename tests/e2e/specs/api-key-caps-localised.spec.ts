import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Permission labels in the API key form are localised: no raw wire word (`pages`, `read`, ...) is
// shown, which is what i18next's fallback paints when a locale key is missing.
const WIRE_WORDS = [
  "pages", "page_publishing", "page_lifecycle", "page_sharing", "page_moderation", "comments",
  "attachments", "search", "recent", "spaces", "space_settings", "space_publishing", "space_lifecycle",
  "space_sharing", "space_moderation", "members", "roles", "tenant_settings", "webhooks", "analytics",
  "audit", "read", "write", "none",
];

async function permLabels(page: import("@playwright/test").Page, lang: string): Promise<string[]> {
  await page.addInitScript((l) => { try { localStorage.setItem("wks.lang", l); } catch { /* private */ } }, lang);
  await openDemo(page);
  await page.goto("/admin/api");
  const toggle = page.getByTestId("api-key-narrow-toggle");
  await expect(toggle, "the create form is on screen").toBeVisible({ timeout: 20_000 });
  await toggle.click();
  await expect(page.getByTestId("api-key-perm-list")).toBeVisible({ timeout: 10_000 });
  await sleep(300);
  // the type name and the three action labels
  return (await page.getByTestId("api-key-perm-row").allInnerTexts())
    .flatMap((row) => row.split(/\s+/))
    .map((s) => s.trim())
    .filter(Boolean);
}

test("a Japanese admin sees the permission labels in Japanese", async ({ page }) => {
  test.setTimeout(120_000);
  const ja = await permLabels(page, "ja");
  expect(ja.length, "the table is populated").toBeGreaterThan(20);

  const raw = ja.filter((l) => WIRE_WORDS.includes(l.toLowerCase()));
  expect(raw, `raw wire words on the Japanese screen :: ${JSON.stringify(raw)}`).toEqual([]);

  // and it is in Japanese script (no romanisation or English fallback)
  expect(ja.some((l) => /[ぁ-んァ-ン一-龯]/.test(l)), `no Japanese text :: ${JSON.stringify(ja.slice(0, 8))}`).toBe(true);
});

test("the English screen shows no raw wire identifiers", async ({ page }) => {
  test.setTimeout(120_000);
  const en = await permLabels(page, "en");
  expect(en.length, "the table is populated").toBeGreaterThan(20);
  // `pages` or `tenant_settings` look like English, so identifiers are checked too
  const raw = en.filter((l) => WIRE_WORDS.includes(l.toLowerCase()) && /[_]/.test(l));
  expect(raw, `raw wire identifiers on the English screen :: ${JSON.stringify(raw)}`).toEqual([]);
});
