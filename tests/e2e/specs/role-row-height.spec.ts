import { test, expect } from "@playwright/test";
import { openDemo, sleep } from "../helpers";

// Built-in and custom role rows have the same height. Only custom rows have IconButtons, so the row needs
// its own fixed box. Rows are collected generically and compared with each other.
async function rowHeights(page: import("@playwright/test").Page, listTestId: string): Promise<number[]> {
  return page.evaluate((id) => {
    const list = document.querySelector(`[data-testid=${id}]`)!;
    // A row is a direct child of the list and its header is the first element child.
    return Array.from(list.children)
      .map((row) => row.firstElementChild)
      .filter((el): el is Element => el != null)
      .map((el) => Math.round(el.getBoundingClientRect().height));
  }, listTestId);
}

test("every role row is the same height, built-in or custom", async ({ page }) => {
  await openDemo(page);
  await page.goto("/admin/roles");
  await expect(page.getByTestId("roles-list-resource")).toBeVisible({ timeout: 10_000 });
  await sleep(500);

  for (const list of ["roles-list-tenant", "roles-list-resource"]) {
    const heights = await rowHeights(page, list);
    // Enough rows to compare (the mix of kinds is checked on the page below).
    expect(heights.length, `${list}: rows were found`).toBeGreaterThanOrEqual(2);
    expect(
      [...new Set(heights)],
      `${list}: rows must share one height, got ${heights.join(", ")}`,
    ).toHaveLength(1);
  }

  // The list has both kinds of row.
  const builtIns = await page.locator("[data-testid^='builtin-role-']").count();
  const customs = await page.getByTestId("custom-role-row").count();
  expect(builtIns, "built-in rows are present").toBeGreaterThan(2);
  expect(customs, "custom rows are present, so the two kinds are mixed").toBeGreaterThan(0);
});
