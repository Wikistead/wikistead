import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// A space manager sets a space-only banned word and shrink limit in the moderation tab. The policy rules
// and the moderate check are tested server-side (space-abuse-policy.test.ts).
const H = { authorization: "Bearer dev-token", "content-type": "application/json" };

test("a manager sets a space-only banned word in the Patrol tab and it takes effect", async ({ page }) => {
  await openDemo(page);
  const spaceId = await page.evaluate(async ({ h }) => {
    const r = await fetch("/api/spaces", { method: "POST", headers: h, body: JSON.stringify({ name: `abuse-words-${Date.now().toString(36)}` }) });
    return (await r.json()).id as string;
  }, { h: H });

  await page.goto(`/spaces/${spaceId}/settings/moderation`);
  await expect(page.getByTestId("space-abuse-filter")).toBeVisible({ timeout: 10000 });

  // a fresh space has no edit share link, and the tab says so
  await expect(page.getByTestId("moderation-no-edit-link")).toBeVisible();

  // 50% is stored as a ratio of 0.5
  await page.getByTestId("space-abuse-shrink-percent").fill("50");
  await page.getByTestId("space-abuse-words").fill("banana\nvandalism");
  await page.getByTestId("space-abuse-save").click();
  await sleep(600);

  // the word persists and the effective policy counts it
  await page.reload();
  await expect(page.getByTestId("space-abuse-words")).toHaveValue(/banana/, { timeout: 10000 });
  await expect(page.getByTestId("space-abuse-effective")).toContainText(/2/);

  const eff = await page.evaluate(async ({ id, h }) => {
    const r = await fetch(`/api/spaces/${id}/abuse-filter`, { headers: { authorization: h.authorization } });
    return (await r.json()) as { effective: { bannedWords: string[] }; space: { bannedWords: string[] } };
  }, { id: spaceId, h: H });
  expect(eff.space.bannedWords).toEqual(expect.arrayContaining(["banana", "vandalism"]));
  expect(eff.effective.bannedWords).toEqual(expect.arrayContaining(["banana", "vandalism"]));
  expect((eff as unknown as { space: { shrinkRatio: number | null } }).space.shrinkRatio).toBe(0.5);
  await expect(page.getByTestId("space-abuse-shrink-percent")).toHaveValue("50");

  // once an edit link exists, the note is gone
  const link = await page.evaluate(async ({ id, h }) => {
    const r = await fetch("/api/share-links", { method: "POST", headers: h, body: JSON.stringify({ resource: { type: "space", id }, capability: "edit" }) });
    return r.status;
  }, { id: spaceId, h: H });
  expect(link).toBe(201);
  await page.reload();
  await expect(page.getByTestId("space-abuse-filter")).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId("moderation-no-edit-link")).toHaveCount(0);
});
