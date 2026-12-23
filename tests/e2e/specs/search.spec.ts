import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep, publishAndWait, PAGE_API } from "../helpers";
import { STALE_TITLE } from "../fixtures";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);
async function typeSearch(page: Page, q: string) {
  // Search is a modal opened from the header trigger (or Ctrl-K).
  if ((await page.getByTestId("search-input").count()) === 0) await page.getByTestId("search-trigger").click();
  const input = page.locator("[data-testid=search-input]");
  await input.fill("");
  await input.fill(q);
  await sleep(700); // debounce + query
}
const resultsText = (page: Page) => page.$eval("[data-testid=search-results]", (el) => el.innerText).catch(() => "");

test("search finds by title, hides an FGA-excluded title, handles no results and the keyboard", async ({ page }) => {
  await openDemo(page);

  // Create an indexed page via the API. The title is unique per run: the e2e Meili index keeps docs
  // across runs, and old docs whose FGA grants are gone could fill the 20-result limit.
  const title = `SEARCHME-${Date.now().toString(36)}`;
  await page.evaluate(async ({ api, title }) => {
    await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
  }, { api: PAGE_API, title });
  // (1) Found by title. (2) Selecting navigates. Indexing is async (outbox → Meili), so poll the API
  // (retyping the query in the UI would hit the react-query cache) until the page is indexed.
  await expect
    .poll(
      () => page.evaluate(async ({ api, q }) => {
        const r = await fetch(`${api}/search?q=${encodeURIComponent(q)}`, { headers: { Authorization: "Bearer dev-token" } });
        return ((await r.json()) as { results: unknown[] }).results.length;
      }, { api: PAGE_API, q: title }),
      { timeout: 20_000, intervals: [500, 1000, 1000] },
    )
    .toBeGreaterThan(0);
  await typeSearch(page, title);
  await page.waitForSelector("[data-testid=search-item]", { timeout: 5000 });
  expect(await resultsText(page)).toContain(title);
  await page.locator("[data-testid=search-item]").first().click();
  await sleep(500);
  expect(page.url()).toMatch(/\/p\/[0-9a-f-]{36}$/);

  // (3) A title present in Meili but without an FGA grant must not appear.
  await typeSearch(page, STALE_TITLE);
  await sleep(400);
  expect(await page.locator("[data-testid=search-item]").count()).toBe(0);
  expect(await resultsText(page)).toMatch(/no results/i);

  // (4) No match.
  await typeSearch(page, "QQ-NO-MATCH-QQ");
  expect(await resultsText(page)).toMatch(/no results/i);

  // (5) ArrowDown + Enter opens a result.
  await typeSearch(page, title);
  await page.waitForSelector("[data-testid=search-item]", { timeout: 5000 });
  await page.locator("[data-testid=search-input]").press("ArrowDown");
  await page.locator("[data-testid=search-input]").press("Enter");
  await sleep(500);
  expect(page.url()).toMatch(/\/p\/[0-9a-f-]{36}$/);
});

// The selected hit drives a preview pane fed by view-gated routes (never Meili data): title, metadata,
// a plain-text excerpt, and a draft badge from the view-gated `published` flag.
test("the search modal shows a preview pane (meta + body excerpt + draft badge)", async ({ page }) => {
  await openDemo(page);
  const title = `PREVIEWME-${Date.now().toString(36)}`;
  const id = await page.evaluate(async ({ api, title }) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
    return ((await r.json()) as { id: string }).id;
  }, { api: PAGE_API, title });
  // Author and publish so the preview has body text and no draft badge.
  await page.goto(`/p/${id}?edit=1`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("preview body unique text");
  await publishAndWait(page, id, "preview body unique text"); // poll the published body
  await expect
    .poll(
      () => page.evaluate(async ({ api, q }) => {
        const r = await fetch(`${api}/search?q=${encodeURIComponent(q)}`, { headers: { Authorization: "Bearer dev-token" } });
        return ((await r.json()) as { results: unknown[] }).results.length;
      }, { api: PAGE_API, q: title }),
      { timeout: 20_000, intervals: [500, 1000, 1000] },
    )
    .toBeGreaterThan(0);

  // Reload: the raw-fetch publish bypassed query invalidation, so the cached page still says unpublished.
  await page.reload();
  await page.waitForSelector("[data-testid=search-trigger]");
  await typeSearch(page, title);
  await page.waitForSelector("[data-testid=search-item]", { timeout: 5000 });
  // cmdk highlights the first hit and the preview follows. Wait until the first item is this title, since
  // under load the list may still show the previous query's hit.
  const preview = page.getByTestId("search-preview");
  await expect(page.getByTestId("search-item").first()).toContainText(title, { timeout: 8000 });
  // Under load cmdk may not move the highlight on a query change, so hover the item to select it (a
  // click would open the page).
  await page.getByTestId("search-item").first().hover();
  await expect(preview).toContainText(title, { timeout: 12_000 });
  await expect(preview.getByTestId("page-meta")).toBeVisible(); // metadata row
  await expect(preview.getByTestId("search-preview-body")).toContainText("preview body unique text");
  // The body renders through the member read engine (mountPublishedView).
  await expect(preview.getByTestId("search-preview-rendered").locator(".cm-content")).toBeVisible();
  await expect(preview.getByTestId("search-preview-draft")).toHaveCount(0); // published → no draft badge
  // Each result row shows a space icon.
  await expect(page.getByTestId("search-item-space").first()).toBeVisible();

  // An unpublished page shows the draft badge (from the view-gated `published` flag).
  const draftTitle = `DRAFTME-${Date.now().toString(36)}`;
  await page.evaluate(async ({ api, title }) => {
    await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
  }, { api: PAGE_API, title: draftTitle });
  await expect
    .poll(
      () => page.evaluate(async ({ api, q }) => {
        const r = await fetch(`${api}/search?q=${encodeURIComponent(q)}`, { headers: { Authorization: "Bearer dev-token" } });
        return ((await r.json()) as { results: unknown[] }).results.length;
      }, { api: PAGE_API, q: draftTitle }),
      { timeout: 20_000, intervals: [500, 1000, 1000] },
    )
    .toBeGreaterThan(0);
  await typeSearch(page, draftTitle);
  await page.waitForSelector("[data-testid=search-item]", { timeout: 5000 });
  // Wait for the first item to become the draft title, so the preview is not stale.
  await expect(page.getByTestId("search-item").first()).toContainText(draftTitle, { timeout: 8000 });
  await page.getByTestId("search-item").first().hover(); // deterministically drive cmdk's preview selection
  await expect(preview).toContainText(draftTitle, { timeout: 12_000 });
  await expect(preview.getByTestId("search-preview-draft")).toBeVisible();
  // A draft with no published body shows a placeholder.
  await expect(preview.getByTestId("search-preview-unpublished")).toBeVisible();
});

// The two-pane modal uses max-w-5xl, since max-w-3xl (768px) is too cramped.
test("the search modal is wide enough for the 2-pane layout", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1440, height: 900 } })).newPage();
  await openDemo(page);
  await typeSearch(page, "the");
  const dialog = page.locator("[data-slot=dialog-content]");
  await expect(dialog).toBeVisible();
  const w = (await dialog.boundingBox())!.width;
  expect(w, `search modal width ${w}px should be the wide 2-pane size (>900px)`).toBeGreaterThan(900);
});

// Between 640 and 1024px a plain `sm:max-w-5xl` would override the 2rem gutter. The min() cap keeps it
// until about 66rem. Checked at two intermediate widths.
for (const width of [900, 640]) {
  test(`the search modal keeps a side gutter at ${width}px`, async ({ browser }) => {
    const page = await (await newContext(browser, { viewport: { width, height: 800 } })).newPage();
    await openDemo(page);
    await typeSearch(page, "the");
    const dialog = page.locator("[data-slot=dialog-content]");
    await expect(dialog).toBeVisible();
    const box = (await dialog.boundingBox())!;
    const leftGutter = box.x;
    const rightGutter = width - (box.x + box.width);
    expect(leftGutter, `left gutter ${leftGutter}px at ${width}px viewport should be ≥12px`).toBeGreaterThanOrEqual(12);
    expect(rightGutter, `right gutter ${rightGutter}px at ${width}px viewport should be ≥12px`).toBeGreaterThanOrEqual(12);
  });
}
