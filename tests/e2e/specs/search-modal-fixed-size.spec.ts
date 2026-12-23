import { test, expect, type Browser, type Page } from "@playwright/test";
import { openDemo, publishAndWait, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

// The search modal's size depends on the viewport, never its content (SearchModal.tsx, WIDE_SIZE /
// NARROW_SIZE), so its bottom edge does not move between short and long previews. Results are stubbed to
// avoid waiting on Meili indexing. The previews are real.

test.afterEach(closeContexts);

const TAG = `SZPIN${Date.now().toString(36)}`;
const SHORT = `${TAG} short`;
const TALL = `${TAG} tall`;

async function authorPage(page: Page, title: string, lines: number): Promise<string> {
  const id = await page.evaluate(async ({ api, title }) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
    return ((await r.json()) as { id: string }).id;
  }, { api: PAGE_API, title });
  await page.goto(`/p/${id}?edit=1`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(Array.from({ length: lines }, (_, i) => `${title} line ${i}`).join("\n\n"));
  await publishAndWait(page, id, `${title} line 0`);
  return id;
}

type Box = { width: number; height: number; bottom: number };

async function openModal(browser: Browser, width: number, height: number, hits: { id: string; title: string }[]) {
  const page = await (await newContext(browser, { viewport: { width, height } })).newPage();
  await page.route(/\/api\/search\?/, async (route) => {
    const q = new URL(route.request().url()).searchParams.get("q") ?? "";
    const results = q === TAG ? hits.map((h) => ({ id: h.id, title: h.title, spaceId: "demo_space", snippet: "" })) : [];
    await route.fulfill({ json: { results, nextCursor: null } });
  });
  await openDemo(page);
  await page.getByTestId("search-trigger").click();
  const dialog = page.getByTestId("search-dialog");
  await expect(dialog).toBeVisible();
  // Wait for the open animation (zoom-in-95) to finish.
  await expect.poll(() => dialog.evaluate((el) => el.getAnimations().length)).toBe(0);
  const box = async (): Promise<Box> => {
    const b = (await dialog.boundingBox())!;
    return { width: b.width, height: b.height, bottom: b.y + b.height };
  };
  return { page, dialog, box };
}

async function selectHit(page: Page, title: string, withPreview: boolean) {
  await page.getByTestId("search-item").filter({ hasText: title }).hover();
  if (withPreview) await expect(page.getByTestId("search-preview-body")).toContainText(`${title} line 0`, { timeout: 15_000 });
}

test("the search modal keeps one box as the selection moves, and grows with the screen", async ({ browser, page }) => {
  test.setTimeout(180_000);
  await openDemo(page);
  const hits = [
    { id: await authorPage(page, SHORT, 1), title: SHORT },
    { id: await authorPage(page, TALL, 80), title: TALL },
  ];

  const sizes: Record<string, Box> = {};
  for (const [width, height] of [[1280, 800], [1920, 1080], [390, 844]] as const) {
    const vp = `${width}x${height}`;
    const wide = width >= 1100;
    const { page: p, box } = await openModal(browser, width, height, hits);
    const seen: { state: string; box: Box }[] = [{ state: "empty query", box: await box() }];
    await p.getByTestId("search-input").fill(TAG);
    await expect(p.getByTestId("search-item")).toHaveCount(2, { timeout: 10_000 });
    for (const title of [SHORT, TALL, SHORT]) {
      await selectHit(p, title, wide);
      seen.push({ state: `selected ${title}`, box: await box() });
      if (wide && title === TALL) {
        // The long preview scrolls inside its own pane instead of stretching the modal.
        const pane = p.getByTestId("search-preview");
        expect(await pane.evaluate((el) => el.scrollHeight > el.clientHeight + 1), `${vp}: the tall preview scrolls in its pane`).toBe(true);
      }
    }
    await p.getByTestId("search-input").fill("QQ-NO-MATCH-QQ");
    await expect(p.getByTestId("search-item")).toHaveCount(0);
    await expect(p.locator("[cmdk-empty]")).toBeVisible();
    seen.push({ state: "no results", box: await box() });

    const first = seen[0]!.box;
    for (const s of seen) {
      expect(Math.abs(s.box.height - first.height), `${vp} ${s.state}: height ${s.box.height} vs ${first.height}`).toBeLessThanOrEqual(0.5);
      expect(Math.abs(s.box.bottom - first.bottom), `${vp} ${s.state}: bottom edge ${s.box.bottom} vs ${first.bottom}`).toBeLessThanOrEqual(0.5);
    }
    sizes[vp] = first;
  }

  const [s1280, s1920] = [sizes["1280x800"]!, sizes["1920x1080"]!];
  expect(s1920.width, `width at 1920 (${s1920.width}) > width at 1280 (${s1280.width})`).toBeGreaterThan(s1280.width);
  expect(s1920.height, `height at 1920 (${s1920.height}) > height at 1280 (${s1280.height})`).toBeGreaterThan(s1280.height);
});
