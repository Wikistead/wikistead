import { test, expect, type Page } from "@playwright/test";
import { API, createScratchSpace } from "../helpers";

// Opening a page deep in a large space must not leave a blank row-height band in the sidebar.
// react-arborist gives every row a fixed height, so MoreRow always renders a textless skeleton, and
// the member tree fetches a gap as soon as its row mounts. A gap above the opened page sits outside
// the viewport, so nothing the user does would otherwise trigger the fetch.

const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };

async function createPage(spaceId: string, title: string, parentId: string | null): Promise<string> {
  const r = await fetch(`${API}/spaces/${spaceId}/pages`, {
    method: "POST", headers: H, body: JSON.stringify({ title, parentId }),
  });
  if (!r.ok) throw new Error(`create failed: ${r.status} ${await r.text()}`);
  return ((await r.json()) as { id: string }).id;
}

async function publish(pageId: string): Promise<void> {
  // This route takes no body, and a JSON content-type with an empty body makes Fastify return 400.
  const r = await fetch(`${API}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  if (!r.ok) throw new Error(`publish failed: ${r.status} ${await r.text()}`);
}

// Publish is much heavier than create. Firing dozens concurrently exhausts the e2e Postgres pool
// (max 20) and times out unrelated requests, so throttle.
async function publishThrottled(ids: string[], concurrency = 4): Promise<void> {
  let i = 0;
  async function worker() {
    while (i < ids.length) await publish(ids[i++]!);
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
}

const ROOT_COUNT = 120;
const PARENT_INDEXES = [15, 40, 65, 100, 110]; // 5 top-level pages get children, for nesting
// PAINT_LIMIT is 30, so rank 90 is exactly where the reached window starts and the aligned scroll to
// the selected row puts the `more:` row at or inside the viewport edge.
const TARGET_INDEX = 90;

async function buildFixture(page: Page): Promise<{ spaceId: string; targetId: string }> {
  const spaceId = await createScratchSpace(page, `blank-band ${Date.now().toString(36)}`);
  const rootIds: string[] = [];
  const BATCH = 10;
  for (let i = 0; i < ROOT_COUNT; i += BATCH) {
    const slice = Array.from({ length: Math.min(BATCH, ROOT_COUNT - i) }, (_, j) => i + j);
    rootIds.push(...(await Promise.all(slice.map((idx) => createPage(spaceId, `Root ${idx}`, null)))));
  }
  await publishThrottled(rootIds.filter((_, i) => i % 2 === 0)); // published/draft mix
  for (const idx of PARENT_INDEXES) {
    const kids = await Promise.all(Array.from({ length: 4 }, (_, k) => createPage(spaceId, `Child ${idx}.${k}`, rootIds[idx]!)));
    await publishThrottled(kids.filter((_, k) => k % 2 === 0));
  }
  return { spaceId, targetId: rootIds[TARGET_INDEX]! };
}

test.describe.configure({ mode: "serial" });

test("a mounted more:/ph-more: row is never blank", async ({ page }) => {
  test.setTimeout(120_000);
  const { targetId } = await buildFixture(page);

  // Hold the eager loadMore open so the pending state can be measured.
  let heldRequestSeen = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route((u) => {
    const parsed = new URL(u);
    return /\/pages\/branch$/.test(parsed.pathname) && !parsed.searchParams.has("limit");
  }, async (route) => {
    heldRequestSeen = true;
    await held;
    await route.continue();
  });

  await page.goto(`/p/${targetId}`);
  await page.waitForSelector("[data-testid=page-tree]", { timeout: 20_000 });
  await expect.poll(() => heldRequestSeen, {
    timeout: 10_000,
    message: "the eager loadMore for the primary/reached gap never fired",
  }).toBe(true);

  // Measure every mounted `more:`/`ph-more:` row's computed layout while the fetch is pending.
  const measured = await page.evaluate(() => {
    const host = document.querySelector("[data-testid=page-tree]");
    if (!host) return [];
    return [...host.querySelectorAll<HTMLElement>("[data-testid=tree-branch-more]")].map((row) => {
      const rect = row.getBoundingClientRect();
      const status = row.querySelector('[role="status"]');
      const statusRect = status?.getBoundingClientRect();
      return {
        rowHeight: Math.round(rect.height),
        text: (row.textContent ?? "").trim(),
        hasStatus: !!status,
        statusHeight: statusRect ? Math.round(statusRect.height) : 0,
      };
    });
  });
  release();

  expect(measured.length, "no more:/ph-more: row was mounted to measure; widen the fixture").toBeGreaterThan(0);
  for (const row of measured) {
    // The row has a fixed height, so whatever is inside must have real height.
    expect(row.hasStatus, `a ${row.rowHeight}px row rendered with no status/skeleton child`).toBe(true);
    expect(row.statusHeight, "the status/skeleton child has zero height").toBeGreaterThan(0);
    expect(row.text, "a visible text label leaked into a synthetic row").toBe("");
  }
});

test("the gap fills in the background without scrolling and rows do not flicker", async ({ page }) => {
  test.setTimeout(120_000);
  const { targetId } = await buildFixture(page);

  const branchFetches: string[] = [];
  const loadMoreResponses: { pages: { title: string }[]; nextCursor: string | null }[] = [];
  page.on("request", (req) => {
    const u = new URL(req.url());
    if (/\/pages\/branch$/.test(u.pathname)) branchFetches.push(u.search);
  });
  page.on("response", async (res) => {
    const u = new URL(res.url());
    if (/\/pages\/branch$/.test(u.pathname) && !u.searchParams.has("limit")) {
      try { loadMoreResponses.push(await res.json()); } catch { /* not JSON / already consumed */ }
    }
  });

  await page.goto(`/p/${targetId}`);
  await page.waitForSelector("[data-testid=page-tree]", { timeout: 20_000 });

  // Watch the open (selected) row: align-to-selection keeps it in view. Matched exactly, since
  // `hasText` is a substring match.
  const anchorText = `Root ${TARGET_INDEX}`;
  await expect(page.locator('[data-testid="tree-page"]', { hasText: new RegExp(`^${anchorText}$`) })).toBeVisible({ timeout: 10_000 });
  const readAnchorRect = (text: string) => page.evaluate((t) => {
    const el = [...document.querySelectorAll<HTMLElement>('[data-testid="tree-page"]')]
      .find((e) => e.textContent?.trim() === t);
    const r = el?.getBoundingClientRect();
    return r ? { top: Math.round(r.top), height: Math.round(r.height) } : null;
  }, text);
  const before = await readAnchorRect(anchorText);
  expect(before, "the anchor (selected) row was not found before the fill").not.toBeNull();

  // No scrolling or input. Poll the anchor row while the gap fills. When the gap closes, the selected
  // row changes position and react-arborist re-keys it once, which can drop one sample, so fail only on
  // two or more consecutive misses (a visible flicker).
  const samples: ({ top: number; height: number } | null)[] = [];
  for (let i = 0; i < 30; i++) {
    samples.push(await readAnchorRect(anchorText));
    await page.waitForTimeout(150);
  }
  let consecutiveMisses = 0;
  let worstRun = 0;
  for (const s of samples) {
    consecutiveMisses = s === null ? consecutiveMisses + 1 : 0;
    worstRun = Math.max(worstRun, consecutiveMisses);
  }
  expect(worstRun, `the anchor row vanished for ${worstRun} consecutive samples; samples: ${JSON.stringify(samples)}`).toBeLessThan(2);
  for (const s of samples) if (s) expect(s.height, "the anchor row's own row height changed mid-fill").toBe(before!.height);

  // The gap (ranks 30..89) fits in one loadMore page (BRANCH_PAGE_LIMIT=100), so check the response
  // body. Row visibility depends on scroll position.
  const loadMoreCursorCount = () => branchFetches.filter((s) => !s.includes("limit=")).length;
  expect(loadMoreCursorCount(), "a background loadMore fired without scrolling").toBeGreaterThan(0);
  await expect.poll(() => loadMoreResponses.length, { timeout: 10_000 }).toBeGreaterThan(0);
  const titles = loadMoreResponses.flatMap((r) => r.pages.map((p) => p.title));
  expect(titles, "the eager loadMore response includes rank 50").toContain("Root 50");
});
