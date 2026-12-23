import { test, expect } from "@playwright/test";
import { PAGE_API, openDemo } from "../helpers";

// The tab title follows the workspace name. The default name equals the static <title>, so the test
// renames the workspace first.
const NAME = `Tab Check ${Date.now().toString(36)}`;

test("the tab title follows the workspace name, not the static shell", async ({ page }) => {
  await openDemo(page);
  const before = await page.evaluate(async (api) => {
    const r = await fetch(`${api}/branding`, { headers: { Authorization: "Bearer dev-token" } });
    return ((await r.json()) as { displayName: string | null }).displayName;
  }, PAGE_API);
  try {
    await page.evaluate(async ({ api, name }) => {
      await fetch(`${api}/admin/branding`, {
        method: "PATCH", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify({ displayName: name }),
      });
    }, { api: PAGE_API, name: NAME });
    await page.reload();
    await expect.poll(async () => await page.title(), { timeout: 10_000 }).toBe(NAME);
  } finally {
    await page.evaluate(async ({ api, name }) => {
      await fetch(`${api}/admin/branding`, {
        method: "PATCH", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify({ displayName: name }),
      });
    }, { api: PAGE_API, name: before });
  }
});
