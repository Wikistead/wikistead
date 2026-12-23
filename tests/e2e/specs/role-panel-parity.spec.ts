import { test, expect, type Page } from "@playwright/test";
import { PAGE_API } from "../helpers";

// The floating role explanation panels animate alike, keep their text inside the fill and stay on
// screen. Two implementations are covered: Radix-positioned panels (the badge tooltip) and panels
// placed by `panel-placement` (the Select hint and the group-roles list).
const SCREENS = [
  { name: "roles", url: "/admin/roles" },
  { name: "space members", url: "/spaces/demo_space/settings/members" },
  { name: "tenant members", url: "/admin/members" },
];

type Panel = {
  testid: string | null;
  /** which implementation put it there: `radix` positions itself, `placed` goes through panel-placement */
  host: "radix" | "placed";
  overflow: number;
  inViewport: boolean;
  escape: string;
  animation: string;
  where: string;
};

/** Hover each `cursor: help` trigger on the page and report every panel that appears. */
async function walkPanels(page: Page, where: string): Promise<Panel[]> {
  // Hover the group marks first, then the rest up to the cap. The members screen has dozens of
  // `cursor-help` triggers, and hovering is slow. `group-role-name` only exists once a panel is open.
  const marks = page.locator("[data-testid=group-roles-mark]");
  const rest = page.locator("css=[class*=cursor-help]");
  const triggers = [
    ...Array.from({ length: await marks.count() }, (_, i) => marks.nth(i)),
    ...Array.from({ length: Math.min(await rest.count(), 8) }, (_, i) => rest.nth(i)),
  ];
  const seen: Panel[] = [];
  for (const t of triggers) {
    if (!(await t.isVisible().catch(() => false))) continue;
    // In a short window most rows start below the fold, so scroll each trigger into view.
    await t.scrollIntoViewIfNeeded().catch(() => {});
    const box = await t.boundingBox();
    if (!box) continue;
    // Progressive movement: a teleporting pointer does not trigger hover reliably.
    await page.mouse.move(box.x - 30, box.y + box.height / 2);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
    await page.waitForTimeout(400);
    seen.push(...await page.evaluate((w) => {
      // The family is marked by `data-role-panel`. Radix renders tooltip content twice, and the screen
      // reader copy is clipped to rect(0,0,0,0) and would report false overflow, so skip it.
      const visible = (e: HTMLElement) => !e.closest('[role=tooltip][style*="clip"]');
      return [...document.querySelectorAll<HTMLElement>("[data-role-panel]")]
        .filter(visible)
        .map((content) => {
          const tip = content.closest("[data-slot=tooltip-content]") as HTMLElement | null;
          return { content, box: tip ?? content, host: (tip ? "radix" : "placed") as "radix" | "placed" };
        })
        .filter(({ box }) => box.getBoundingClientRect().width > 0)
        .map(({ content, box: p, host }) => {
          const r = p.getBoundingClientRect();
          return {
            testid: content.getAttribute("data-testid") ?? p.getAttribute("data-slot"),
            host,
            // Measure overflow on the content. The box auto-sizes around the fixed-width panel.
            overflow: content.scrollWidth - content.clientWidth,
            inViewport: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
            // record the direction so a failure says what to fix
            escape: [r.left < 0 && `left ${Math.round(r.left)}`, r.top < 0 && `top ${Math.round(r.top)}`,
              r.right > window.innerWidth && `right +${Math.round(r.right - window.innerWidth)}`,
              r.bottom > window.innerHeight && `bottom +${Math.round(r.bottom - window.innerHeight)}`,
            ].filter(Boolean).join(" ") + ` [box ${Math.round(r.width)}x${Math.round(r.height)} @${Math.round(r.left)},${Math.round(r.top)} vp ${window.innerWidth}x${window.innerHeight}]`,
            animation: getComputedStyle(p).animationName,
            where: w,
          };
        });
    }, where));
    await page.mouse.move(4, 4);
    await page.waitForTimeout(200);
  }
  return seen;
}

// The group-roles panel only appears when a group confers a role, so this fixture creates one with a
// 60-character unbreakable name. Unique per run, since role names are unique per tenant and a crashed
// run may skip cleanup.
const LONG_ROLE = `e2erole${Date.now().toString(36)}${"0123456789abcdef".repeat(3)}0123`.slice(0, 60);
const GROUP = "wiki Editors"; // the group the e2e fixture's dev-user carries

async function grantGroupRole(page: Page): Promise<string | null> {
  await page.goto("/admin/members");
  const roleId = await page.evaluate(async ({ api, name }) => {
    const r = await fetch(`${api}/admin/roles`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ name, capabilities: ["createSpaces"], scope: "tenant" }),
    });
    return r.ok ? ((await r.json()) as { id: string }).id : `ERR ${r.status} ${(await r.text()).slice(0, 200)}`;
  }, { api: PAGE_API, name: LONG_ROLE });
  // Assert on the reason so a 409 reports that the name is taken.
  expect(roleId ?? "", "the fixture role was created").not.toMatch(/^ERR/);
  const granted = await page.evaluate(async ({ api, id, group }) => {
    const me = await fetch(`${api}/auth/me`, { headers: { Authorization: "Bearer dev-token" } });
    const tid = me.ok ? ((await me.json()) as { tenantId?: string }).tenantId ?? "tenant_dev" : "tenant_dev";
    const r = await fetch(`${api}/admin/roles/${id}/assignments`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ resourceType: "tenant", resourceId: tid, groupName: group }),
    });
    return r.ok;
  }, { api: PAGE_API, id: roleId, group: GROUP });
  expect(granted, "the group was given the long-named role").toBe(true);
  return roleId;
}

async function removeGroupRole(page: Page, roleId: string | null): Promise<void> {
  await page.evaluate(async ({ api, id }) => {
    if (!id) return;
    const me = await fetch(`${api}/auth/me`, { headers: { Authorization: "Bearer dev-token" } });
    const tid = me.ok ? ((await me.json()) as { tenantId?: string }).tenantId ?? "tenant_dev" : "tenant_dev";
    const list = await fetch(`${api}/admin/roles/assignments?resourceType=tenant&resourceId=${tid}`, { headers: { Authorization: "Bearer dev-token" } });
    if (list.ok) {
      const body = (await list.json()) as { assignments?: { id: string; roleId: string | null }[] } | { id: string; roleId: string | null }[];
      const all = Array.isArray(body) ? body : (body.assignments ?? []);
      for (const a of all.filter((x) => x.roleId === id)) {
        await fetch(`${api}/admin/roles/assignments/${a.id}`, { method: "DELETE", headers: { Authorization: "Bearer dev-token" } });
      }
    }
    await fetch(`${api}/admin/roles/${id}`, { method: "DELETE", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, id: roleId });
}

/** Both implementations were reached. */
function assertBothHosts(all: Panel[]): void {
  const hosts = [...new Set(all.map((p) => p.host))].sort();
  expect(hosts, `only one implementation was reached: ${JSON.stringify(all.map((p) => [p.where, p.host, p.testid]))}`)
    .toEqual(["placed", "radix"]);
}

test("every role panel agrees on animation, and its text stays in the fill", async ({ page }) => {
  test.setTimeout(180_000);
  const roleId = await grantGroupRole(page);
  try {
    const all: Panel[] = [];
    for (const s of SCREENS) {
      await page.goto(s.url);
      await page.waitForTimeout(1200);
      all.push(...await walkPanels(page, s.name));
    }
    assertBothHosts(all);

    // all panels share the same animation
    const animations = [...new Set(all.map((p) => p.animation))];
    expect(animations, `panels disagree on animation: ${JSON.stringify(all.map((p) => [p.where, p.host, p.animation]))}`).toHaveLength(1);

    // no text outside the fill
    const spilling = all.filter((p) => p.overflow > 0);
    expect(spilling, `text outside the panel: ${JSON.stringify(spilling)}`).toEqual([]);
  } finally {
    await removeGroupRole(page, roleId);
  }
});

// Panels opened near an edge stay on screen. A short window makes a tall list on a low row escape.
test("no role panel leaves a small window", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 420 });
  const roleId = await grantGroupRole(page);
  try {
    const all: Panel[] = [];
    for (const s of SCREENS) {
      await page.goto(s.url);
      await page.waitForTimeout(1200);
      all.push(...await walkPanels(page, s.name));
    }
    assertBothHosts(all);
    const escaped = all.filter((p) => !p.inViewport);
    expect(escaped, `a panel opened outside the window: ${JSON.stringify(escaped)}`).toEqual([]);
  } finally {
    await removeGroupRole(page, roleId);
  }
});

// The panel that prints a user-chosen name keeps an unbreakable name inside the fill.
test("an unbreakable name stays inside the panel", async ({ page }) => {
  test.setTimeout(120_000);
  const roleId = await grantGroupRole(page);
  try {
    await page.goto("/admin/members");
    await expect(page.getByTestId("members-filter")).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(600);
    await page.getByTestId("group-roles-mark").first().hover();
    const list = page.getByTestId("group-roles-list");
    await expect(list).toBeVisible({ timeout: 5_000 });
    await expect(list, "the panel prints the unbreakable name").toContainText(LONG_ROLE.slice(0, 40));

    const spill = await page.evaluate(() => {
      const p = document.querySelector<HTMLElement>("[data-testid=group-roles-list]")!;
      // compare the widest descendant with the panel's content box
      const inner = Math.max(...[...p.querySelectorAll("*")].map((k) => k.getBoundingClientRect().width));
      return { overflow: p.scrollWidth - p.clientWidth, inner: Math.round(inner), fill: p.clientWidth };
    });
    expect(spill.overflow, `the panel scrolls to reach its own text: ${JSON.stringify(spill)}`).toBe(0);
    expect(spill.inner, `text reaches ${spill.inner - spill.fill}px past the fill: ${JSON.stringify(spill)}`)
      .toBeLessThanOrEqual(spill.fill);
  } finally {
    await removeGroupRole(page, roleId);
  }
});
