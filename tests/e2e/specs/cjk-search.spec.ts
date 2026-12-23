import { test, expect } from "@playwright/test";
import { openDemo, sleep, PAGE_API } from "../helpers";
import { E2E } from "../fixtures";

// Searching a mid-text Japanese keyword shows a body snippet cropped around the match,
// without mojibake.
async function meiliUpsert(doc: Record<string, unknown>) {
  await fetch(`${E2E.meili}/indexes/${E2E.index}/documents`, {
    method: "POST",
    headers: { Authorization: `Bearer ${E2E.meiliKey}`, "content-type": "application/json" },
    body: JSON.stringify([doc]),
  });
}

async function meiliDoc(id: string): Promise<Record<string, unknown> | null> {
  const r = await fetch(`${E2E.meili}/indexes/${E2E.index}/documents/${id}`, {
    headers: { Authorization: `Bearer ${E2E.meiliKey}` },
  });
  return r.ok ? ((await r.json()) as Record<string, unknown>) : null;
}

// createPage queues an async reindex with an empty body that would overwrite our manual
// upsert, so wait for it, upsert, then confirm the upsert stuck.
async function poll(pred: () => Promise<boolean>, tries = 40, gap = 250) {
  for (let i = 0; i < tries; i++) {
    if (await pred()) return;
    await sleep(gap);
  }
  throw new Error("poll: condition never became true");
}

test("searching Japanese shows a correct body snippet", async ({ page }) => {
  await openDemo(page);

  // the creator can view their own draft
  const id = await page.evaluate(async ({ api }) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title: "CJKSNIPPETPAGE" }),
    });
    return (await r.json()).id as string;
  }, { api: PAGE_API });

  // a Latin title makes the query match the body only
  const JP_BODY = "新宿区にある東京都庁についてのまとめwiki本文スニペット表示テストです。";
  // generous timeout for a busy stack
  await poll(async () => (await meiliDoc(id)) !== null, 60);
  await meiliUpsert({
    id, tenantId: E2E.tenant, spaceId: "demo_space", title: "CJKSNIPPETPAGE",
    body: JP_BODY,
    viewerUsers: ["user:dev-user"], viewerGroups: [], isPublic: false, updatedAt: Date.now(),
  });
  await poll(async () => (await meiliDoc(id))?.body === JP_BODY, 60);

  await page.getByTestId("search-trigger").click();
  const input = page.locator("[data-testid=search-input]");
  // each query change fetches once and never retries, so re-type until a hit appears
  await expect
    .poll(async () => {
      await input.fill("");
      await input.fill("東京都");
      return page.getByTestId("search-item").count();
    }, { timeout: 20_000, intervals: [600, 800, 1000, 1000] })
    .toBeGreaterThan(0);

  const snippet = page.locator("[data-testid=search-snippet]").first();
  await expect(snippet).toBeVisible();
  await expect(snippet).toContainText("東京都庁", { timeout: 8000 });
});
