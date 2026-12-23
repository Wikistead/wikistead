import { test, expect } from "@playwright/test";
import { openDemo, enterSplit, enterEdit, resetDoc, paneText, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);
// A space edit share link lets an anonymous guest co-edit the space's published, non-private pages.
test("a space edit link lets an anonymous guest edit a published page in the space", async ({ browser }) => {
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  await enterSplit(member);
  await resetDoc(member);

  // The ShareDialog UI path is covered by share.spec.
  const link = await member.evaluate(async (api) => {
    const res = await fetch(`${api}/share-links`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "Content-Type": "application/json" },
      body: JSON.stringify({ resource: { type: "space", id: "demo_space" }, capability: "edit", expiresInSeconds: null }),
    });
    return { status: res.status, body: await res.json() };
  }, PAGE_API);
  expect(link.status).toBe(201);
  expect(link.body.capability).toBe("edit");

  const guest = await (await newContext(browser)).newPage();
  await guest.goto(`/share/${link.body.id}`);
  await expect(guest.getByTestId("guest-sidebar")).toBeVisible({ timeout: 15000 });
  // `demo` is the space home, which has its own Home entry and is not a tree row.
  await guest.getByTestId("guest-sidebar-home").click();
  await guest.waitForSelector("[data-pane=preview] .cm-content", { timeout: 10000 });
  await sleep(800);

  await enterEdit(guest);
  expect(await guest.$eval("[data-pane=preview] .cm-content", (el) => el.getAttribute("contenteditable"))).toBe("true");
  await guest.click("[data-pane=preview] .cm-content");
  await guest.keyboard.type("from-space-guest");
  await sleep(800);
  expect(await paneText(member, "preview")).toContain("from-space-guest");

  // The guest creates a page with the same control as a member. It opens straight in edit mode.
  await guest.getByTestId("guest-sidebar").getByTestId("new-page").click();
  await guest.waitForSelector("[data-pane=preview] .cm-content", { timeout: 10000 });
  await expect
    .poll(async () => guest.$eval("[data-pane=preview] .cm-content", (el) => el.getAttribute("contenteditable")), { timeout: 10000 })
    .toBe("true");
  const band = guest.getByTestId("guest-title-band");
  await band.locator("button[data-testid=page-title]").click();
  await band.getByTestId("page-title-input").fill("Guest Wiki Page");
  await guest.keyboard.press("Enter");
  await expect(guest.getByTestId("guest-tree-page").filter({ hasText: "Guest Wiki Page" })).toBeVisible({ timeout: 10000 });

  const revoke = await member.evaluate(async ({ api, id }) => {
    const res = await fetch(`${api}/share-links/${id}`, { method: "DELETE", headers: { Authorization: "Bearer dev-token" } });
    return res.status;
  }, { api: PAGE_API, id: link.body.id });
  expect(revoke).toBe(204);
  await guest.reload();
  await sleep(1500);
  const revokedBody = await guest.locator("body").innerText();
  expect(revokedBody).not.toContain("from-space-guest");
});

test("a VIEW space link shows no create affordance", async ({ browser }) => {
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const link = await member.evaluate(async (api) => {
    const res = await fetch(`${api}/share-links`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "Content-Type": "application/json" },
      body: JSON.stringify({ resource: { type: "space", id: "demo_space" }, capability: "view", expiresInSeconds: null }),
    });
    return (await res.json()) as { id: string };
  }, PAGE_API);
  const guest = await (await newContext(browser)).newPage();
  await guest.goto(`/share/${link.id}`);
  await expect(guest.getByTestId("guest-sidebar")).toBeVisible({ timeout: 15000 });
  await expect(guest.getByTestId("guest-new-page")).toHaveCount(0);
});

// The space share dialog must say the link capability is selectable. Calling it view-only is wrong.
test("the space share dialog says the link capability is selectable", async ({ browser }) => {
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  await member.getByTestId("space-settings-open").click();
  await member.getByTestId("space-share").click();
  const warning = member.getByTestId("share-space-warning");
  await expect(warning).toBeVisible({ timeout: 8000 });
  const text = await warning.innerText();
  expect(text, "no view-only wording").not.toMatch(/view-only|閲覧専用/);
  expect(text, "the editable capability is mentioned").toMatch(/editable|編集可/i);
});

// A shell without a sidebar must not show a decorative panel icon that looks like a dead toggle.
test("the sidebar-less shell renders no dead sidebar-toggle icon", async ({ browser }) => {
  const member = await (await newContext(browser)).newPage();
  await member.goto("/settings/account");
  await member.waitForSelector("header", { timeout: 10000 });
  await expect(member.getByTestId("sidebar-toggle")).toHaveCount(0);
  await expect(member.locator("header svg.lucide-panel-left"), "no decorative panel icon").toHaveCount(0);
  await openDemo(member);
  await expect(member.getByTestId("sidebar-toggle")).toBeVisible({ timeout: 8000 });
});

// The guest TOC rail must clear the title band, and the selected tree row uses the accent highlight.
test("guest TOC rail clears the title band and the selected row uses the accent highlight", async ({ browser }) => {
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  // The home page is not a tree row, so use a separate page.
  const title = `toc-rail-guest-${Date.now().toString(36)}`;
  const { link, pageId } = await member.evaluate(async ({ api, title }) => {
    const H = { Authorization: "Bearer dev-token", "Content-Type": "application/json" };
    const created = await fetch(`${api}/spaces/demo_space/pages`, { method: "POST", headers: H, body: JSON.stringify({ title }) });
    const { id } = (await created.json()) as { id: string };
    await fetch(`${api}/pages/${id}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
    const res = await fetch(`${api}/share-links`, {
      method: "POST",
      headers: H,
      body: JSON.stringify({ resource: { type: "space", id: "demo_space" }, capability: "edit", expiresInSeconds: null }),
    });
    return { link: (await res.json()) as { id: string }, pageId: id };
  }, { api: PAGE_API, title });
  const guest = await (await newContext(browser, { viewport: { width: 1600, height: 900 } })).newPage();
  await guest.goto(`/share/${link.id}`);
  await expect(guest.getByTestId("guest-sidebar")).toBeVisible({ timeout: 15000 });
  await guest.getByTestId("guest-tree-page").filter({ hasText: title }).first().click();
  await guest.waitForSelector("[data-pane=preview] .cm-content", { timeout: 10000 });
  await sleep(1000);

  // Compare with the resolved --panel-2, the hover wash.
  const { bg, panel2 } = await guest.evaluate((pageId) => {
    const btn = document.querySelector(`[data-testid=guest-sidebar] [data-page-id="${pageId}"]`);
    const row = btn?.closest("div");
    const probe = document.createElement("div");
    probe.style.backgroundColor = "var(--panel-2)";
    document.body.appendChild(probe);
    const p2 = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { bg: row ? getComputedStyle(row).backgroundColor : null, panel2: p2 };
  }, pageId);
  expect(bg, "selected row painted").toBeTruthy();
  expect(bg, "accent mix, not the grey hover wash").not.toBe(panel2);

  const geom = await guest.evaluate(() => {
    const rail = document.querySelector("[data-testid=toc-rail]");
    if (!rail) return null;
    const bandH = parseFloat(getComputedStyle(rail.parentElement as Element).getPropertyValue("--wks-band-h")) || 0;
    return { top: parseFloat(getComputedStyle(rail).top), bandH };
  });
  if (geom) {
    expect(geom.bandH, "the guest shell publishes its band height").toBeGreaterThan(0);
    expect(geom.top, "rail top clears the title band").toBeGreaterThanOrEqual(geom.bandH);
  }
});
