import { test, expect, request as pwRequest } from "@playwright/test";
import { API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// While the opened page's space is resolving, the space switcher shows its skeleton. "No space" must not flash.
// `/spaces` is forced to resolve before the delayed page response (as in
// sidebar-first-paint-corrects-network.spec.ts), which opens a real pending window in which
// `Sidebar.tsx` must pass `pending` to the switcher.
test("the space switcher never shows \"No space\" while the space is resolving", async ({ browser }) => {
  test.setTimeout(120_000);
  const api = await pwRequest.newContext({ baseURL: API, extraHTTPHeaders: { Authorization: "Bearer dev-token", Host: "dev.localhost" } });

  // A decoy created first and never opened: with zero spaces the tenant would take the `{kind:"none"}`
  // path, where "No space" is correct.
  const decoy = await api.post(`/spaces`, { data: { name: `sidebar-switcher-decoy-${Date.now()}` } });
  expect(decoy.ok(), `decoy space create: ${decoy.status()}`).toBe(true);
  const decoySpaceId = ((await decoy.json()) as { id: string }).id;

  const targetName = `sidebar-switcher-target-${Date.now()}`;
  const target = await api.post(`/spaces`, { data: { name: targetName } });
  expect(target.ok(), `target space create: ${target.status()}`).toBe(true);
  const targetSpaceId = ((await target.json()) as { id: string }).id;
  const page1 = await api.post(`/spaces/${targetSpaceId}/pages`, { data: { title: "Target page" } });
  expect(page1.ok(), `target page create: ${page1.status()}`).toBe(true);
  const targetPageId = ((await page1.json()) as { id: string }).id;

  const ctx = await newContext(browser); // fresh, no wks.activeSpace set
  const page = await ctx.newPage();

  let spacesRespondedAt = 0;
  let pageRespondedAt = 0;
  page.on("response", (r) => {
    const url = r.url();
    if (r.request().method() === "GET" && /\/spaces(\?|$)/.test(url) && spacesRespondedAt === 0) spacesRespondedAt = Date.now();
    if (url.endsWith(`/pages/${targetPageId}`) && pageRespondedAt === 0) pageRespondedAt = Date.now();
  });
  await page.route(`**/pages/${targetPageId}`, async (route) => {
    await new Promise((r) => setTimeout(r, 600));
    await route.continue();
  });

  await page.goto(`/p/${targetPageId}`);

  // Sample the switcher until shortly after the page response, recording from one DOM snapshot whether
  // the label reads "No space" and whether the skeleton shows. Under load the switcher may not mount
  // before the response, so `pendingSamples` is asserted below.
  const seenNoSpace: number[] = [];
  let pendingSamples = 0;
  const start = Date.now();
  const maxWait = 20_000;
  const sample = async () => {
    const snap = await page
      .evaluate(() => ({
        text: document.querySelector("[data-testid=space-switcher]")?.textContent ?? "",
        pending: document.querySelector("[data-testid=space-switcher-pending]") !== null,
      }))
      .catch(() => ({ text: "", pending: false }));
    // `includes` so a variant like "No space." still matches.
    if (snap.text.includes("No space")) seenNoSpace.push(Date.now() - start);
    if (snap.pending) pendingSamples++;
  };
  while (pageRespondedAt === 0 && Date.now() - start < maxWait) {
    await sample();
    await page.waitForTimeout(25);
  }
  // A short settle window after the page response, since the flash can land just after it.
  const settleUntil = Date.now() + 300;
  while (Date.now() < settleUntil) {
    await sample();
    await page.waitForTimeout(25);
  }

  await page.waitForSelector("[data-testid=sidebar] [data-testid=tree-page]", { timeout: 20_000 });

  // Check that the forced ordering held.
  expect(spacesRespondedAt, "spaces response must have been observed").toBeGreaterThan(0);
  expect(pageRespondedAt, "page response must have been observed").toBeGreaterThan(0);
  expect(pageRespondedAt, "the forced ordering must hold: /spaces resolves before /pages/:id").toBeGreaterThan(spacesRespondedAt);

  expect(seenNoSpace, `"No space" observed at (ms from goto): ${JSON.stringify(seenNoSpace)}`).toEqual([]);

  // The pending window must have been sampled at least once. Under heavy load this can fail with the
  // wiring intact.
  expect(
    pendingSamples,
    "no sample saw the switcher's pending skeleton: either the pending wiring in Sidebar.tsx is missing or the machine was too loaded to sample the ~600ms window",
  ).toBeGreaterThan(0);

  // The resolved space's name shows (a switcher stuck on its skeleton would also lack "No space").
  await expect(page.locator("[data-testid=space-switcher]")).toContainText(targetName);

  await ctx.close();
  await api.delete(`/spaces/${decoySpaceId}`).catch(() => undefined);
  await api.delete(`/spaces/${targetSpaceId}`).catch(() => undefined);
});
