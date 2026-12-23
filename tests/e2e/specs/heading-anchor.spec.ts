import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { enterEdit, FGA, openScratch, setPublicSurface, sleep, WEB } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Heading anchor links and #<slug> deep links, with a real clipboard, on three surfaces: the member CM
// surface, the /p/:id#slug landing, and the public page. Slugs are GitHub-style and keep Unicode, so
// Japanese headings get distinct anchors.

const repoEnv = readFileSync(fileURLToPath(new URL("../../../.env.e2e.local", import.meta.url)), "utf8");
const STORE = /OPENFGA_STORE_ID=(.+)/.exec(repoEnv)![1]!.trim();
const MODEL = /OPENFGA_MODEL_ID=(.+)/.exec(repoEnv)![1]!.trim();

async function makePublic(pageId: string) {
  const res = await fetch(`${FGA}/stores/${STORE}/write`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      writes: { tuple_keys: [{ user: "user:*", relation: "view_base", object: `page:${pageId}` }] },
      authorization_model_id: MODEL,
    }),
  });
  if (!res.ok) throw new Error(`fga write failed: ${res.status} ${await res.text()}`);
}

const FILLER = Array.from({ length: 30 }, (_, i) => `filler paragraph ${i}`).join("\n\n");
const DOC = `# Top Title\n\n${FILLER}\n\n## 対象見出し\n\ntarget body\n\n${FILLER}\n`;
const SLUG = "対象見出し";

// A jumped-to heading must sit below the editor content's padding-top (--wks-band-h).
async function cmBandPx(page: Page): Promise<number> {
  return page.evaluate(() => parseFloat(getComputedStyle(document.querySelector("[data-pane=preview] .cm-content")!).paddingTop) || 0);
}

async function authorAndPublish(page: Page, title: string): Promise<string> {
  const id = await openScratch(page, title);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(DOC);
  await sleep(400);
  await page.getByTestId("publish-page").click();
  await sleep(800); // publish flush
  return id;
}

test("hovering a heading as a member reveals 🔗, which copies /p/:id#slug with a Unicode slug", async ({ browser }) => {
  const ctx = await newContext(browser, { permissions: ["clipboard-read", "clipboard-write"] });
  const page = await ctx.newPage();
  const id = await authorAndPublish(page, "anchor-copy");

  // On the read-only view, hovering the top heading reveals the anchor button (a deep line may be
  // outside CM's rendered viewport).
  const line = page.locator(".cm-line", { hasText: "Top Title" }).first();
  const btn = line.locator("[data-testid=heading-anchor-copy]");
  await expect(btn).toHaveCount(1);
  await expect.poll(async () => btn.evaluate((el) => getComputedStyle(el).opacity)).toBe("0"); // hidden until hover
  await line.hover();
  await expect.poll(async () => btn.evaluate((el) => getComputedStyle(el).opacity)).toBe("1"); // revealed on line hover

  await btn.click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(`${WEB}/p/${id}#top-title`);
  // Never the transient query (?edit=1 / ?diff=): an anchor must not force a mode on the recipient.
  expect(copied).not.toContain("?");
});

// The anchor icon scales with the heading's font size (an h1's icon is larger than an h3's).
test("the anchor icon scales with the heading level (h1 icon > h3 icon)", async ({ browser }) => {
  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  await openScratch(page, "anchor-icon-size");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Big Heading\n\nprose\n\n### Small Heading\n\nprose\n");
  await sleep(400);

  const iconMetrics = async (text: string) => {
    const line = page.locator(".cm-line", { hasText: text }).first();
    const svg = line.locator("[data-testid=heading-anchor-copy] svg");
    await expect(svg).toHaveCount(1);
    const height = (await svg.boundingBox())!.height;
    const fontSize = await svg.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)); // inherited heading size
    return { height, fontSize };
  };
  // The icon must stay on the text: below its top, above the baseline, and close on the right.
  // Measured against a Range over the heading text. Both surfaces use vertical-align: baseline.
  const geom = await page.evaluate(() => {
    const line = [...document.querySelectorAll(".cm-line")].find((l) => l.textContent?.includes("Big Heading"))!;
    const svg = line.querySelector("[data-testid=heading-anchor-copy] svg")!.getBoundingClientRect();
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    let node: Node | null = null; while ((node = walker.nextNode())) { if (node.textContent?.includes("Big Heading")) break; }
    const r = document.createRange(); r.selectNodeContents(node!); const tr = r.getBoundingClientRect();
    const fs = parseFloat(getComputedStyle(line as Element).fontSize);
    return { svg: { top: svg.top, bottom: svg.bottom, left: svg.left }, text: { top: tr.top, right: tr.right }, fs };
  });
  // The icon top does not rise above the text box.
  expect(geom.svg.top, `icon top ${geom.svg.top} ≥ text top ${geom.text.top}`).toBeGreaterThanOrEqual(geom.text.top - 0.5);
  // The icon bottom rests at or above the baseline (text.top + font-size).
  expect(geom.svg.bottom, `icon bottom ${geom.svg.bottom} ≤ baseline≈${geom.text.top + geom.fs}`).toBeLessThanOrEqual(geom.text.top + geom.fs);
  // The gap from the last glyph to the icon is at most 0.2em.
  expect(geom.svg.left - geom.text.right, `right gap ${(geom.svg.left - geom.text.right).toFixed(1)}px ≤ 0.2em (${(geom.fs * 0.2).toFixed(1)}px)`).toBeLessThanOrEqual(geom.fs * 0.2);
  const h1 = await iconMetrics("Big Heading");
  const h3 = await iconMetrics("Small Heading");
  expect(h1.height, `h1 icon ${h1.height}px should be larger than a fixed 14px`).toBeGreaterThan(20);
  expect(h1.height, `h1 icon ${h1.height}px vs h3 icon ${h3.height}px`).toBeGreaterThan(h3.height * 1.2);
  // The icon is at most cap height (font-size × 0.85), smaller than a 1em square.
  expect(h1.height, `h1 icon ${h1.height}px ≤ cap (font-size ${h1.fontSize}px × 0.85)`).toBeLessThanOrEqual(h1.fontSize * 0.85);
  expect(h3.height, `h3 icon ${h3.height}px ≤ cap (font-size ${h3.fontSize}px × 0.85)`).toBeLessThanOrEqual(h3.fontSize * 0.85);
});

test("a /p/:id#slug deep link lands below the band and an unknown slug stays at top", async ({ browser }) => {
  const ctx = await newContext(browser);
  const author = await ctx.newPage();
  const id = await authorAndPublish(author, "anchor-landing");

  // A fresh load of the anchor URL scrolls to the heading.
  const page = await ctx.newPage();
  await page.goto(`/p/${id}#${encodeURIComponent(SLUG)}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await expect.poll(() => page.evaluate(() => document.querySelector("[data-pane=preview] .cm-scroller")!.scrollTop), { timeout: 8000 }).toBeGreaterThan(100);
  const bandH = await cmBandPx(page);
  const line = page.locator(".cm-line", { hasText: "対象見出し" }).first();
  const top = (await line.boundingBox())!.y;
  const boxTop = (await page.locator("[data-pane=preview] .cm-scroller").boundingBox())!.y;
  expect(top, "heading under the frosted band").toBeGreaterThanOrEqual(boxTop + bandH - 8);
  expect(top, "heading near the viewport top (landed)").toBeLessThanOrEqual(boxTop + bandH + 120);

  // An unknown slug is not an error. The page stays at the top.
  const page2 = await ctx.newPage();
  await page2.goto(`/p/${id}#no-such-anchor`);
  await page2.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(1200);
  expect(await page2.evaluate(() => document.querySelector("[data-pane=preview] .cm-scroller")!.scrollTop)).toBe(0);

  // A fragment navigation (hashchange only, no reload) lands too.
  await page2.goto(`/p/${id}#${encodeURIComponent(SLUG)}`);
  await expect.poll(() => page2.evaluate(() => document.querySelector("[data-pane=preview] .cm-scroller")!.scrollTop), { timeout: 8000 }).toBeGreaterThan(100);
});

test("TOC click reflects the heading in the URL hash (replaceState, no history spam)", async ({ browser }) => {
  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  const id = await authorAndPublish(page, "anchor-toc-hash");
  // Wide enough for the TOC rail, which has clickable items. The rail's fit depends on the container,
  // not the viewport (`railFitsIn` needs ≥1224px), and the overlay variant below that is opacity 0
  // until scrolling. 1900 matches `toc-rail-fit`.
  await page.setViewportSize({ width: 1900, height: 900 });
  await page.goto(`/p/${id}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.getByTestId("toc-item").filter({ hasText: "対象見出し" }).first().click();
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(`#${encodeURIComponent(SLUG)}`);
});

test("the public reader heading 🔗 copies /pub/:id#slug and the anchor works anonymously", async ({ browser }) => {
  const authed = await (await newContext(browser)).newPage();
  const id = await authorAndPublish(authed, "anchor-public");
  await makePublic(id);
  await setPublicSurface(authed, true);

  const anonCtx = await newContext(browser, { permissions: ["clipboard-read", "clipboard-write"] });
  const anon = await anonCtx.newPage();

  // Copy from the public page heading: `headingAnchors` puts the button on the heading line, and
  // headingAnchorUrl uses origin + pathname, giving /pub/:id#slug.
  await anon.goto(`/pub/${id}`);
  await anon.waitForSelector("[data-testid=public-body] .cm-content");
  // The read surface virtualizes and this heading is deep in the doc, so scroll until it mounts.
  const scroller = anon.locator("[data-testid=public-body] .cm-scroller");
  const h2 = anon.getByTestId("public-body").locator(".cm-lp-h2", { hasText: "対象見出し" });
  await expect.poll(async () => {
    await scroller.evaluate((el) => { el.scrollTop = Math.min(el.scrollTop + 500, el.scrollHeight); });
    return h2.count();
  }, { timeout: 10000 }).toBeGreaterThan(0);
  await expect(h2).toBeVisible();
  const btn = h2.locator("[data-testid=heading-anchor-copy]");
  await expect(btn).toHaveCount(1);
  await h2.hover();
  await expect.poll(async () => btn.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  await btn.click();
  expect(await anon.evaluate(() => navigator.clipboard.readText())).toBe(`${WEB}/pub/${id}#${encodeURIComponent(SLUG)}`);

  // The anchor URL lands an anonymous visitor below the public band (scroll-margin-top).
  const anon2 = await (await newContext(browser)).newPage();
  await anon2.goto(`/pub/${id}#${encodeURIComponent(SLUG)}`);
  await expect(anon2.getByTestId("public-body")).toBeVisible();
  await expect.poll(async () => (await anon2.getByTestId("public-body").locator(".cm-lp-h2", { hasText: "対象見出し" }).boundingBox())!.y, { timeout: 8000 }).toBeLessThan(400);
  const bandBottom = await anon2.evaluate(() => document.querySelector("[data-testid=public-band]")!.getBoundingClientRect().bottom);
  const hTop = (await anon2.getByTestId("public-body").locator(".cm-lp-h2", { hasText: "対象見出し" }).boundingBox())!.y;
  expect(hTop, "public heading under the band").toBeGreaterThanOrEqual(bandBottom - 40); // pb-6 fade zone overlaps a little
});
