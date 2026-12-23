import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Rows in the API key space picker show each space's icon (an image, or initials), and the list keeps
// its maximum height.
const N = 40;
const WITH_IMAGE = "s-07";
const ICON_PATH = "/space-icon-stub.svg";
const ICON_SVG = "<svg xmlns='http://www.w3.org/2000/svg' width='8' height='8'><rect width='8' height='8' fill='#c33'/></svg>";
const SPACES = Array.from({ length: N }, (_, i) => {
  const id = `s-${String(i).padStart(2, "0")}`;
  return {
    id,
    tenantId: "tenant_dev",
    name: i === 7 ? "Marketing" : `Space ${String(i).padStart(2, "0")}`,
    createdAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
    capability: "manage",
    // One space has an uploaded icon. The path is relative and stubbed: `assetUrl` prefixes the API
    // base, and `Avatar` falls back to initials on a load error.
    iconImageUrl: id === WITH_IMAGE ? ICON_PATH : null,
  };
});

async function openNarrow(page: import("@playwright/test").Page) {
  // Match paths exactly so the page tree route is not stubbed too.
  await page.route((url) => url.pathname === `/api${ICON_PATH}`, (route) =>
    route.fulfill({ status: 200, contentType: "image/svg+xml", body: ICON_SVG }));
  // The client reads the `{ spaces, nextCursor }` shape.
  await page.route((url) => url.pathname === "/api/spaces", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ spaces: SPACES, nextCursor: null }) })
      : route.fallback());
  await openDemo(page);
  await page.goto("/admin/api");
  const toggle = page.getByTestId("api-key-narrow-toggle");
  await expect(toggle, "the create form is on screen").toBeVisible({ timeout: 20_000 });
  await toggle.click();
  await expect(page.getByTestId("api-key-space-list")).toBeVisible({ timeout: 10_000 });
  // wait for rows, since an empty list is also visible
  await expect(page.getByTestId("api-key-space-option").first(), "rows are drawn").toBeVisible({ timeout: 10_000 });
  await sleep(300);
}

test("every row shows its space icon and the list does not grow", async ({ page }) => {
  test.setTimeout(120_000);
  await openNarrow(page);

  const rows = page.getByTestId("api-key-space-option");
  expect(await rows.count(), "all stubbed spaces are listed").toBe(N);

  // 1. every row draws an icon
  const drawn = await rows.evaluateAll((els) =>
    els.map((el) => {
      const img = el.querySelector("img");
      if (img) return `img:${img.getAttribute("src") ?? ""}`;
      // the initials fallback is a painted chip
      const chip = [...el.querySelectorAll("span, div")].find((n) => {
        const cs = getComputedStyle(n as Element);
        return cs.backgroundColor !== "rgba(0, 0, 0, 0)" && (n.textContent ?? "").trim().length > 0
          && (n.textContent ?? "").trim().length <= 3;
      });
      return chip ? `initials:${(chip.textContent ?? "").trim()}` : "none";
    }),
  );
  expect(drawn.filter((d) => d === "none"), `every row has an icon :: ${drawn.slice(0, 4).join(" | ")}`).toEqual([]);

  // 2. the uploaded image is used
  const withImage = page.locator('[data-testid="api-key-space-option"]', { hasText: "Marketing" });
  await expect(withImage.locator("img"), "the configured icon is the one shown").toHaveCount(1);
  // the others are initials
  expect(drawn.filter((d) => d.startsWith("initials:")).length, "the others fall back to initials").toBeGreaterThan(N - 5);

  // 3. rows got taller, the list did not
  const box = await page.getByTestId("api-key-space-list").evaluate((el) => ({
    client: (el as HTMLElement).clientHeight,
    scroll: (el as HTMLElement).scrollHeight,
    overflow: getComputedStyle(el as Element).overflowY,
  }));
  expect(box.scroll, "forty rows overflow the box").toBeGreaterThan(box.client);
  expect(box.overflow, "it scrolls inside itself").toMatch(/auto|scroll/);
  expect(box.client, `the list keeps its max height :: ${JSON.stringify(box)}`).toBeLessThan(500);

  // 4. a ticked space survives a filter that excludes it
  await page.getByTestId(`api-key-space-${WITH_IMAGE}`).check();
  await page.getByTestId("api-key-space-filter").fill("Space 33");
  await sleep(250);
  await expect(
    page.getByTestId(`api-key-space-${WITH_IMAGE}`),
    "a ticked space survives a filter that excludes it",
  ).toBeVisible();
});
