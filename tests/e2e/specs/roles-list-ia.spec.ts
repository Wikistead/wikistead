import { test, expect } from "@playwright/test";

// The roles list's two scope groups are separate panels, with no per-row scope words and a box that stops
// growing.
test("the two scope groups are separate surfaces, bounded, without per-row scope words", async ({ page, request }) => {
  await page.goto("/admin/roles");
  await expect(page.getByTestId("admin-roles")).toBeVisible({ timeout: 10_000 });

  // 1. Each group is its own panel.
  const tenantBox = page.getByTestId("roles-list-tenant");
  const resourceBox = page.getByTestId("roles-list-resource");
  await expect(tenantBox).toBeVisible();
  await expect(resourceBox).toBeVisible();
  const borders = await tenantBox.evaluate((el) => {
    const card = el.closest("section")!;
    const cs = getComputedStyle(card);
    const head = card.querySelector("h3")!;
    return { cardBorder: parseFloat(cs.borderTopWidth), headBorder: parseFloat(getComputedStyle(head).borderBottomWidth) };
  });
  expect(borders.cardBorder, "the group is a surface with an edge").toBeGreaterThan(0);
  expect(borders.headBorder, "its heading is a bar, not floating text").toBeGreaterThan(0);

  // 2. No row repeats its group's scope.
  await expect(page.getByTestId("roles-list").getByTestId("role-scope-badge")).toHaveCount(0);
  await expect(page.getByTestId("role-builtin-badge").first(), "BUILT-IN stays — position does not imply it").toBeVisible();

  // 3. Both boxes are capped and scroll internally.
  for (const box of [tenantBox, resourceBox]) {
    const m = await box.evaluate((el) => ({
      maxH: parseFloat(getComputedStyle(el).maxHeight),
      overflow: getComputedStyle(el).overflowY,
      height: el.getBoundingClientRect().height,
    }));
    expect(m.overflow).toBe("auto");
    expect(m.maxH, "the same 26rem the other three lists use").toBeGreaterThan(300);
    expect(m.height).toBeLessThanOrEqual(m.maxH + 1);
  }

  // 4. With enough roles to overflow, the page does not grow and the box scrolls.
  const made: string[] = [];
  try {
    for (let i = 0; i < 12; i++) {
      const res = await request.post("/api/admin/roles", {
        headers: { authorization: "Bearer dev-token", "content-type": "application/json" },
        data: { name: `e2e-roles-list-${Date.now()}-${i}`, capabilities: ["view"], scope: "resource" },
      });
      if (res.status() === 201) made.push((await res.json()).id);
    }
    await page.reload();
    await expect(page.getByTestId("roles-list-resource")).toBeVisible({ timeout: 10_000 });
    const after = await resourceBox.evaluate((el) => ({
      height: el.getBoundingClientRect().height,
      maxH: parseFloat(getComputedStyle(el).maxHeight),
      scrollable: el.scrollHeight > el.clientHeight + 1,
    }));
    expect(after.height, "twelve more roles do not stretch the page").toBeLessThanOrEqual(after.maxH + 1);
    expect(after.scrollable, "they are reachable by scrolling inside the box").toBe(true);

    // A custom row inside the box still has its controls (in the space/page section).
    const row = resourceBox.getByTestId("custom-role-row").first();
    await expect(row.getByTestId("role-delete")).toBeVisible();
    await row.scrollIntoViewIfNeeded();
    await row.getByTestId("role-edit-caps").click(); // the edit button opens the grid
    await expect(row.getByTestId("custom-cap-view")).toBeChecked();
  } finally {
    for (const id of made) {
      await request.delete(`/api/admin/roles/${id}`, { headers: { authorization: "Bearer dev-token" } }).catch(() => {});
    }
  }
});
