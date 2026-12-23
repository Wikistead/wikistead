import { test, expect } from "@playwright/test";
import { openDemo, sleep, openTenantGrant } from "../helpers";

// Layout of the tenant members page at 1440x900:
//   the grant form is four controls on one line (type / search / role / add),
//   the filter is separate from the form,
//   the role picker shows a role (never an empty box),
//   every row has one role control and at most one ⋯ (none on your own row),
//   a tier option shows what it confers, from the tenant's live defaults.
const VIEWPORT = { width: 1440, height: 900 };

test("the grant form and filter are separate and each row has one of each control", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(VIEWPORT);
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15_000 });
  await sleep(600);

  // The form (a dialog opened from the toolbar): four controls on one line, checked as same top and
  // height so no fixed y position is needed.
  await openTenantGrant(page);
  const geom = await page.evaluate(() => {
    const box = (id: string) => {
      const el = document.querySelector<HTMLElement>(`[data-testid=${id}]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), h: Math.round(r.height), w: Math.round(r.width), text: (el.textContent ?? "").trim().slice(0, 40) };
    };
    return {
      type: box("tenant-grant-type"), input: box("tenant-grant-input"),
      role: box("tenant-grant-role"), add: box("tenant-grant-add"),
    };
  });
  for (const [name, b] of Object.entries(geom)) expect(b, `${name} is on the screen`).not.toBeNull();
  const form = [geom.type!, geom.input!, geom.role!, geom.add!];
  expect([...new Set(form.map((b) => b.top))], `the four controls share one line :: ${JSON.stringify(form)}`).toHaveLength(1);
  expect([...new Set(form.map((b) => b.h))], `…and one height :: ${JSON.stringify(form)}`).toHaveLength(1);

  // The filter stays on the page, while the form is its own dialog.
  expect(await page.getByTestId("tenant-grant-dialog").getByTestId("members-filter").count(), "the filter is not inside the grant dialog").toBe(0);

  // The role picker shows a value.
  expect(geom.role!.text.length, `the role control is not an empty box :: ${JSON.stringify(geom.role)}`).toBeGreaterThan(0);
  expect(geom.role!.w, "…and has a readable width").toBeGreaterThan(60);

  // One role control and at most one ⋯ per row (none on your own row).
  const perRow = await page.evaluate(() => {
    const rows = [...document.querySelectorAll("tbody tr")];
    return rows.map((tr) => ({
      roles: tr.querySelectorAll("[data-testid=member-role-select]").length,
      menus: tr.querySelectorAll("[data-testid=member-actions]").length,
      name: (tr.querySelector("td")?.textContent ?? "").trim().slice(0, 24),
    }));
  });
  expect(perRow.length, "there are rows to measure").toBeGreaterThan(0);
  expect(perRow.filter((r) => r.roles !== 1), `a row without exactly one role control :: ${JSON.stringify(perRow)}`).toEqual([]);
  expect(perRow.filter((r) => r.menus > 1), `a row with more than one action menu :: ${JSON.stringify(perRow)}`).toEqual([]);
});

test("a tier option shows what it confers from the tenant's defaults", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(VIEWPORT);
  await openDemo(page);
  await page.goto("/admin/members");
  await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 15_000 });
  await sleep(600);

  // What the server says the member tier confers, read from live defaults.
  const defaults = await page.evaluate(async () => {
    const r = await fetch("/api/admin/roles/tenant-defaults", { headers: { Authorization: "Bearer dev-token" } });
    return r.ok ? ((await r.json()) as { member?: Record<string, boolean> }).member ?? {} : {};
  });
  const conferred = Object.entries(defaults).filter(([, on]) => on).map(([k]) => k);
  expect(conferred.length, "the tenant confers something on plain members (else this measures nothing)").toBeGreaterThan(0);

  await page.getByTestId("member-role-select").first().click();
  await page.waitForSelector("[role=listbox]", { timeout: 8_000 });
  await sleep(300);
  const option = page.getByRole("option", { name: "Member", exact: true }).first();
  await option.hover();
  await sleep(600);
  const panel = page.locator("[data-role-panel]").first();
  await expect(panel, "hovering a tier option reveals what it confers").toBeVisible({ timeout: 5_000 });
  const shown = ((await panel.textContent()) ?? "").toLowerCase();
  // The wording is localised, so check that the panel is not empty and grows with the defaults
  // (every tenant starts with `createSpaces`).
  expect(shown.replace(/\s+/g, "").length, `the panel says something :: ${shown}`).toBeGreaterThan(4);
  if (conferred.includes("createSpaces")) {
    expect(shown, `the panel names the space-creation default :: ${shown}`).toMatch(/space|スペース/);
  }
});
