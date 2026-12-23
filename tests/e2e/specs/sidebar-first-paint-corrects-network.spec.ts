import { test, expect, request as pwRequest } from "@playwright/test";
import { API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The page response usually arrives before `/spaces`, so the active space is known before any guess.
// This spec delays the page fetch so `/spaces` wins. A fallback to `spaces[0]` would then paint the wrong
// space, 404 on the ancestor path and repaint. The sidebar waits while the page query is pending, so it
// paints once, at the right space.
test("with the page response delayed, a page outside spaces[0] paints once with no 404", async ({ browser }) => {
  test.setTimeout(120_000);
  const api = await pwRequest.newContext({ baseURL: API, extraHTTPHeaders: { Authorization: "Bearer dev-token", Host: "dev.localhost" } });

  // spaces[0]: created first, never opened. Without it a fallback would paint once anyway.
  const decoy = await api.post(`/spaces`, { data: { name: `sidebar-paint-decoy-${Date.now()}` } });
  expect(decoy.ok(), `decoy space create: ${decoy.status()}`).toBe(true);
  const decoySpaceId = ((await decoy.json()) as { id: string }).id;

  // The opened space, created second so it is not spaces[0].
  const target = await api.post(`/spaces`, { data: { name: `sidebar-paint-target-${Date.now()}` } });
  expect(target.ok(), `target space create: ${target.status()}`).toBe(true);
  const targetSpaceId = ((await target.json()) as { id: string }).id;
  const page1 = await api.post(`/spaces/${targetSpaceId}/pages`, { data: { title: "Target page" } });
  expect(page1.ok(), `target page create: ${page1.status()}`).toBe(true);
  const targetPageId = ((await page1.json()) as { id: string }).id;

  const ctx = await newContext(browser); // fresh, with no stored wks.activeSpace
  const page = await ctx.newPage();

  // Make `/spaces` win. The route names the exact page id, so it does not also match
  // `/pages/:id/path` or `/spaces/:id/pages/paint`.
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

  const paintCalls: string[] = [];
  const path404s: string[] = [];
  page.on("request", (r) => { if (r.url().includes("/pages/paint")) paintCalls.push(r.url()); });
  page.on("response", (r) => {
    if (/\/pages\/[^/]+\/path/.test(r.url()) && r.status() === 404) path404s.push(r.url());
  });

  await page.goto(`/p/${targetPageId}`);
  await page.waitForSelector("[data-testid=sidebar] [data-testid=tree-page]", { timeout: 20_000 });
  // Leave time for a correcting second paint to arrive.
  await page.waitForTimeout(1_500);

  // Check that the forced ordering held.
  expect(spacesRespondedAt, "spaces response must have been observed").toBeGreaterThan(0);
  expect(pageRespondedAt, "page response must have been observed").toBeGreaterThan(0);
  expect(pageRespondedAt, "/spaces resolves before /pages/:id").toBeGreaterThan(spacesRespondedAt);

  expect(paintCalls.length, `paint requests: ${JSON.stringify(paintCalls)}`).toBe(1);
  expect(paintCalls[0], "the paint targets the opened page's space").toContain(targetSpaceId);
  expect(path404s.length, `path 404s: ${JSON.stringify(path404s)}`).toBe(0);

  await ctx.close();
  await api.delete(`/spaces/${decoySpaceId}`).catch(() => undefined);
  await api.delete(`/spaces/${targetSpaceId}`).catch(() => undefined);
});
