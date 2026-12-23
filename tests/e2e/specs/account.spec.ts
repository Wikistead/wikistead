import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep, PAGE_API } from "../helpers";

// Personal account settings (Profile / Editor / Theme): save persists, keymap syncs, theme switches,
// avatar uploads. Cleans up the shared dev-user row afterwards.
const settings = (p: Page) =>
  p.evaluate(async (api) => {
    const r = await fetch(`${api}/me/settings`, { headers: { Authorization: "Bearer dev-token" } });
    return r.json() as Promise<{ displayName: string | null; displayNameOverride: string | null; editorKeymap: string; hasAvatar: boolean }>;
  }, PAGE_API);
const reset = (p: Page) =>
  p.evaluate(async (api) => {
    await fetch(`${api}/me/settings`, { method: "PATCH", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" }, body: JSON.stringify({ displayNameOverride: null, editorKeymap: "default" }) });
    await fetch(`${api}/me/avatar`, { method: "DELETE", headers: { Authorization: "Bearer dev-token" } });
  }, PAGE_API);

test.afterEach(async ({ page }) => { await reset(page); });

test("account settings show a read-only IdP name and save keymap, theme and avatar", async ({ page }) => {
  await openDemo(page);

  // open via the header user menu
  await page.click("[data-testid=user-menu]");
  await page.click("[data-testid=user-menu-account]");
  await expect(page.getByTestId("account-profile")).toBeVisible();

  // The display name of an OIDC user is managed by the identity provider and read-only.
  // The editable field for local users is covered by the account-settings unit tests.
  await expect(page.getByTestId("account-name-readonly"), "the IdP-managed name is shown").toBeVisible();
  await expect(page.getByTestId("account-name-input"), "the name cannot be edited here").toHaveCount(0);
  await expect(page.getByTestId("account-name-save")).toHaveCount(0);

  // Editor: switching the keymap is persisted (server-synced)
  await page.click("[data-testid=settings-tab-editor]");
  await page.click("[data-testid=account-keymap-vim]");
  await expect.poll(() => settings(page).then((s) => s.editorKeymap), { timeout: 5000 }).toBe("vim");
  await page.click("[data-testid=account-displaymode-source]");
  await expect.poll(() => settings(page).then((s) => s.editorDisplayMode), { timeout: 5000 }).toBe("source");
  await page.click("[data-testid=account-displaymode-local]"); // reset so the shared e2e database is not left in 'source'
  await expect.poll(() => settings(page).then((s) => s.editorDisplayMode), { timeout: 5000 }).toBe("local");

  // Theme is reflected on <html data-theme>
  await page.click("[data-testid=settings-tab-theme]");
  await page.click("[data-testid=account-theme-dark]");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.click("[data-testid=account-theme-system]");

  // Avatar: a PNG upload registers server-side
  await page.click("[data-testid=settings-tab-profile]");
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 9)]);
  await page.setInputFiles("[data-testid=account-avatar-input]", { name: "a.png", mimeType: "image/png", buffer: png });
  await expect.poll(() => settings(page).then((s) => s.hasAvatar), { timeout: 5000 }).toBe(true);
  await sleep(100);
});

// The heatmap renders its month/year/weekday labels, and hovering a cell shows a date tooltip.
test("the heatmap shows month/year labels and a hover tooltip", async ({ page }) => {
  await page.goto("/settings/account");
  await page.click("[data-testid=settings-tab-profile]");
  const map = page.getByTestId("activity-heatmap");
  await expect(map).toBeVisible({ timeout: 10_000 });

  // at least 12 month labels across a ~53-week grid, one of them carrying a 4-digit year
  const labels = page.getByTestId("activity-month-label");
  expect(await labels.count()).toBeGreaterThanOrEqual(12);
  const texts = await labels.allTextContents();
  expect(texts.some((s) => /\d{4}/.test(s)), `a year is readable in the band (${texts.join(", ")})`).toBe(true);
  // weekday gutter
  expect(await page.getByTestId("activity-weekday-label").count()).toBe(3);

  // hover a cell: the tooltip shows a formatted date
  await page.getByTestId("activity-cell").first().hover();
  const tip = page.getByTestId("activity-tooltip");
  await expect(tip).toBeVisible();
  expect(await tip.textContent(), "the tooltip carries a formatted date").toMatch(/\d{4}/);
});
