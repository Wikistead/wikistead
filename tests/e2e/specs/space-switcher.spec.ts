import { test, expect } from "@playwright/test";
import { openDemo, sleep, PAGE_API } from "../helpers";
// The space switcher: a bounded default list, search over all viewable spaces, and "show all".
test("the switcher searches spaces and selects a match", async ({ page }) => {
  await openDemo(page);
  const tag = Date.now().toString(36);
  const mk = (name: string) =>
    page.evaluate(async ({ api, name }) => {
      const r = await fetch(`${api}/spaces`, {
        method: "POST",
        headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
      return ((await r.json()) as { id: string }).id;
    }, { api: PAGE_API, name });
  await mk(`Zephyr-${tag}`);
  await mk(`Quokka-${tag}`);
  await page.reload();
  await page.waitForSelector("[data-testid=space-switcher]");
  await sleep(400);

  await page.click("[data-testid=space-switcher]");
  await expect(page.getByTestId("space-menu")).toBeVisible();
  await expect(page.getByTestId("space-search")).toBeVisible();

  await page.getByTestId("space-search").fill("quokka");
  await sleep(200);
  const options = page.locator("[data-testid=space-menu] [data-testid=space-option]");
  await expect(options).toHaveCount(1);
  await expect(options.first()).toContainText(`Quokka-${tag}`);
  await expect(page.locator("[data-testid=space-menu]", { hasText: `Zephyr-${tag}` })).toHaveCount(0);

  await options.first().click();
  await sleep(400);
  await expect(page.getByTestId("space-switcher")).toContainText(`Quokka-${tag}`);
});

const mkSpace = (page: import("@playwright/test").Page, name: string) =>
  page.evaluate(async ({ api, name }) => {
    const r = await fetch(`${api}/spaces`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    return ((await r.json()) as { id: string }).id;
  }, { api: PAGE_API, name });

// Opening the switcher must not shift the header. In a narrow sidebar the menu's autofocus can scroll
// the overflow-hidden sidebar sideways.
test("opening the switcher does not shift the trigger (narrow sidebar)", async ({ page }) => {
  await openDemo(page);
  await page.evaluate(() => localStorage.setItem("wks.sidebarW", "180px"));
  await page.reload();
  await page.waitForSelector("[data-testid=space-switcher]");
  await sleep(400);

  const trigger = page.getByTestId("space-switcher");
  const before = (await trigger.boundingBox())!;
  await trigger.click();
  await expect(page.getByTestId("space-menu")).toBeVisible();
  await sleep(250); // let any scroll-into-view settle
  const after = (await trigger.boundingBox())!;
  expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(2);

  // the menu stays within the sidebar width
  const menu = (await page.getByTestId("space-menu").boundingBox())!;
  const sidebar = (await page.getByTestId("sidebar").boundingBox())!;
  expect(menu.x + menu.width).toBeLessThanOrEqual(sidebar.x + sidebar.width + 1);
});

// A capped list shows a "show all" entry instead of truncating silently.
test("a truncation hint appears when spaces exceed the default cap, and hides on search", async ({ page }) => {
  await openDemo(page);
  const tag = Date.now().toString(36);
  for (let i = 0; i < 10; i++) await mkSpace(page, `Cap-${tag}-${i}`); // past the cap of 8
  await page.reload();
  await page.waitForSelector("[data-testid=space-switcher]");
  await sleep(400);

  await page.click("[data-testid=space-switcher]");
  await expect(page.getByTestId("space-menu")).toBeVisible();
  await expect(page.locator("[data-testid=space-menu] [data-testid=space-option]")).toHaveCount(8);
  await expect(page.getByTestId("space-show-all")).toBeVisible();

  // search covers all spaces, so the entry disappears
  await page.getByTestId("space-search").fill(`Cap-${tag}-3`);
  await sleep(200);
  await expect(page.getByTestId("space-show-all")).toHaveCount(0);
});

test("'show all' reveals every viewable space (name-sorted), and one can be selected", async ({ page }) => {
  await openDemo(page);
  const tag = Date.now().toString(36);
  // sorts last, so it is not in the default list (current plus recent)
  const zebraName = `Zzz-showall-${tag}`;
  await mkSpace(page, zebraName);
  for (let i = 0; i < 9; i++) await mkSpace(page, `Fill-${tag}-${i}`);
  await page.reload();
  await page.waitForSelector("[data-testid=space-switcher]");
  await sleep(400);

  await page.click("[data-testid=space-switcher]");
  await expect(page.getByTestId("space-menu")).toBeVisible();
  const options = page.locator("[data-testid=space-menu] [data-testid=space-option]");
  await expect(options).toHaveCount(8);
  await expect(page.locator("[data-testid=space-menu]", { hasText: zebraName })).toHaveCount(0);

  await page.getByTestId("space-show-all").click();
  await sleep(200);
  expect(await options.count()).toBeGreaterThan(8);
  const zebra = options.filter({ hasText: zebraName }).first();
  await expect(zebra).toBeVisible();

  await zebra.click();
  await sleep(400);
  await expect(page.getByTestId("space-switcher")).toContainText(zebraName);
});

// cmdk's <CommandEmpty> never fires here because the rename/new items are always present, so the empty
// message is rendered explicitly.
test("only a non-matching space search shows the empty message", async ({ page }) => {
  await openDemo(page);
  await page.waitForSelector("[data-testid=space-switcher]");
  await sleep(300);
  await page.click("[data-testid=space-switcher]");
  await expect(page.getByTestId("space-menu")).toBeVisible();

  await page.getByTestId("space-search").fill("zzz-no-such-space-zzz");
  await sleep(200);
  await expect(page.locator("[data-testid=space-menu] [data-testid=space-option]")).toHaveCount(0);
  await expect(page.getByTestId("space-empty")).toBeVisible();

  await page.getByTestId("space-search").fill("");
  await sleep(200);
  await expect(page.getByTestId("space-empty")).toHaveCount(0);
});
