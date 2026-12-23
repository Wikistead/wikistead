import { test, expect, request as pwRequest } from "@playwright/test";
import { API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The sidebar's first paint arrives with the body. The fixture publishes most pages, makes a band
// private, adds share links and a space grant, so the authz paths have real cost. Back-to-back cold
// opens are measured and the worst run is checked, since an abandoned fan-out from a previous open can
// still be loading the checker. The relative bound (sidebar vs body) is the main check. The absolute
// one has margin for a busy machine.
const PAGES = 197;
const RUNS = 3;
const SIDEBAR_WALL_MS = 3500;
const SIDEBAR_LAG_MS = 2000;

test("a realistic 197-page space's sidebar arrives with the body — on back-to-back cold opens", async ({ browser }) => {
  test.setTimeout(420_000);

  // Build the big space through the API.
  const api = await pwRequest.newContext({ baseURL: API, extraHTTPHeaders: { Authorization: "Bearer dev-token", Host: "dev.localhost" } });
  const created = await api.post(`/spaces`, { data: { name: `sidebar-first-paint-${Date.now()}` } });
  expect(created.ok()).toBe(true);
  const spaceId = ((await created.json()) as { id: string }).id;
  const pageIds: string[] = [];
  for (let i = 0; i < PAGES; i++) {
    const r = await api.post(`/spaces/${spaceId}/pages`, { data: { title: `Page ${String(i).padStart(3, "0")}` } });
    // include the body so a fixture failure explains itself
    expect(r.ok(), `page ${i}: ${r.status()} ${await r.text()}`).toBe(true);
    pageIds.push(((await r.json()) as { id: string }).id);
  }
  // Tuples that give authz real cost: published bulk, a private band (lock badges and cascade
  // markers), share links and one space grant.
  for (let i = 0; i < PAGES; i += 2) await api.post(`/pages/${pageIds[i]}/publish`);
  for (let i = 1; i < 60; i += 2) await api.post(`/pages/${pageIds[i]}/private`);
  for (let i = 0; i < 10; i++) {
    await api.post(`/share-links`, { data: { resource: { type: "page", id: pageIds[i * 2] }, capability: "view" } });
  }
  await api.post(`/spaces/${spaceId}/access`, { data: { grantee: "user:sidebar-first-paint-extra", relation: "view" } }).catch(() => undefined);

  const firstPageId = pageIds[0];
  // Sidebar arrival is when the first tree row paints.
  async function coldOpen(browserRef: import("@playwright/test").Browser, sid: string, target: string) {
    const ctx = await newContext(browserRef);
    const page = await ctx.newPage();
    await page.addInitScript((v) => { try { localStorage.setItem("wks.activeSpace", v) } catch { /* private mode */ } }, sid);
    const t0 = Date.now();
    await page.goto(`/p/${target}`);
    let sidebarAt = -1;
    let cmAt = -1;
    for (let k = 0; k < 600; k++) {
      if (cmAt < 0 && (await page.$(".cm-content"))) cmAt = Date.now() - t0;
      if (sidebarAt < 0 && (await page.$("[data-testid=sidebar] [data-testid=tree-page]"))) sidebarAt = Date.now() - t0;
      if (sidebarAt >= 0 && cmAt >= 0) break;
      await page.waitForTimeout(50);
    }
    await ctx.close();
    return { cmAt, sidebarAt };
  }

  const results: { run: number; cmAt: number; sidebarAt: number }[] = [];
  for (let run = 1; run <= RUNS; run++) {
    // Runs are back-to-back so the previous context's in-flight dictionary can interfere.
    const r = await coldOpen(browser, spaceId, firstPageId);
    expect(r.sidebarAt, `run ${run}: the sidebar content appeared`).toBeGreaterThan(0);
    expect(r.cmAt, `run ${run}: the body appeared`).toBeGreaterThan(0);
    results.push({ run, ...r });
  }

  // Check the worst run.
  const detail = results.map((r) => `run${r.run}: body=${r.cmAt}ms sidebar=${r.sidebarAt}ms lag=${r.sidebarAt - r.cmAt}ms`).join(" | ");
  for (const r of results) {
    expect(r.sidebarAt, `worst-run wall clock: ${detail}`).toBeLessThan(SIDEBAR_WALL_MS);
    expect(r.sidebarAt - r.cmAt, `worst-run lag: ${detail}`).toBeLessThan(SIDEBAR_LAG_MS);
  }

  // Main check: open a 5-page space and the big space alternately and compare sidebar arrival. The
  // ratio is independent of machine load. Without a progressive first paint the big space pays ~7ms
  // per page in confirms before the first row.
  const smallCreated = await api.post(`/spaces`, { data: { name: `sidebar-fp-${Date.now()}` } });
  expect(smallCreated.ok()).toBe(true);
  const smallId = ((await smallCreated.json()) as { id: string }).id;
  const smallPages: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await api.post(`/spaces/${smallId}/pages`, { data: { title: `S${i}` } });
    smallPages.push(((await r.json()) as { id: string }).id);
  }
  const pairs: { big: number; small: number }[] = [];
  for (let run = 1; run <= 2; run++) {
    const small = await coldOpen(browser, smallId, smallPages[0]!);
    const big = await coldOpen(browser, spaceId, firstPageId);
    expect(small.sidebarAt).toBeGreaterThan(0);
    expect(big.sidebarAt).toBeGreaterThan(0);
    pairs.push({ big: big.sidebarAt, small: small.sidebarAt });
  }
  const ratioDetail = pairs.map((p, i) => `pair${i + 1}: big=${p.big}ms small=${p.small}ms ratio=${(p.big / p.small).toFixed(2)}`).join(" | ");
  const bestRatio = Math.min(...pairs.map((p) => p.big / p.small));
  // Best ratio across pairs, since a load spike hits one open of a pair. Without progressive paint the
  // ratio is ~6×; the bound is 2.
  expect(bestRatio, `big/small sidebar ratio: ${ratioDetail}`).toBeLessThanOrEqual(2);

  // Delete the spaces so repeated runs do not accumulate.
  await api.delete(`/spaces/${spaceId}`).catch(() => undefined);
  await api.delete(`/spaces/${smallId}`).catch(() => undefined);
});
