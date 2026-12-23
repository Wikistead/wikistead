import { test, expect, type Page } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { API, FGA, sleep, enterEdit, publishAndWait, setPublicSurface } from "../helpers";
import { newContext, closeContexts } from "../contexts";

// Phone page layout at 375x667 and tablet portrait at 768x1024:
//   - the title band scrolls away with the body on a phone (member page, guest share view, public page)
//   - no scroll-peek TOC overlay on a phone. The TOC button opens a sheet and a pick jumps there
//   - a right panel does not follow to the next page or survive a reload on a phone. On a tablet it
//     overlays the body instead of squeezing it
//   - settings on a phone has one top bar
// Measurements are also written to MOBILE_LAYOUT_OUT when it is set.

test.afterEach(closeContexts);

const PHONE = { width: 375, height: 667 };
const TABLET = { width: 768, height: 1024 };
const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };
const SECTIONS = 8;
const CONTENT = Array.from({ length: SECTIONS }, (_, i) =>
  [`## Section ${i + 1}`, "", ...Array.from({ length: 8 }, (_, j) => `Paragraph ${i + 1}.${j + 1} with enough words in it to be a real line of prose.`), ""].join("\n"),
).join("\n") + "\nLast line.";
const TITLE = "A page title long enough to wrap onto two lines on a phone screen";

const measured: Record<string, unknown> = {};
const record = (key: string, value: unknown) => {
  measured[key] = value;
  console.log(`[1805] ${key} ${JSON.stringify(value)}`);
  const out = process.env.MOBILE_LAYOUT_OUT;
  if (!out) return;
  // Merge with the existing file: a failed case restarts the worker, which resets `measured`.
  const prior = (() => { try { return JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>; } catch { return {}; } })();
  writeFileSync(out, JSON.stringify({ ...prior, ...measured }, null, 1));
};

let pageId = "";
let otherId = "";
let shareId = "";

async function api(path: string, method: string, body?: unknown): Promise<unknown> {
  const r = await fetch(`${API}${path}`, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
  expect(r.ok, `${method} ${path} → ${r.status}`).toBe(true);
  return r.json();
}

const phoneCtx = (browser: import("@playwright/test").Browser) =>
  newContext(browser, { viewport: PHONE, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

// Scroll the page's top-level CodeMirror scroller and measure the band against the text under it.
async function bandAfterScroll(page: Page, bandSel: string, bodySel: string) {
  return page.evaluate(async ({ bandSel, bodySel }) => {
    const sc = document.querySelector<HTMLElement>(`${bodySel} .lp-editor-host > .cm-editor > .cm-scroller`)!;
    const band = document.querySelector<HTMLElement>(bandSel)!;
    const at = () => {
      const s = sc.getBoundingClientRect();
      const b = band.getBoundingClientRect();
      // The band's bottom pb-6 is a transparent fade, so text is hidden only above it.
      const opaqueBottom = b.bottom - 24;
      const covered = [...sc.querySelectorAll<HTMLElement>(".cm-line")].filter((l) => {
        const r = l.getBoundingClientRect();
        return (l.textContent ?? "").trim() !== "" && r.bottom > s.top + 1 && r.top < opaqueBottom - 1;
      }).length;
      return { scrollerTop: Math.round(s.top), bandBottom: Math.round(b.bottom), pinnedTop: Math.round(Math.max(s.top, b.bottom)), coveredLines: covered };
    };
    const rest = at();
    sc.scrollTop = 600;
    await new Promise((r) => setTimeout(r, 400));
    const scrolled = at();
    return { innerHeight: window.innerHeight, rest, scrolled, pinnedShare: Math.round((scrolled.pinnedTop / window.innerHeight) * 100) };
  }, { bandSel, bodySel });
}

// A long titled page with sections, a neighbour page, a share link and a public flag. Built in beforeAll
// because a failed test restarts the worker.
test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  pageId = ((await api(`/spaces/demo_space/pages`, "POST", { title: TITLE })) as { id: string }).id;
  otherId = ((await api(`/spaces/demo_space/pages`, "POST", { title: "Mobile layout neighbour" })) as { id: string }).id;
  const desk = await (await newContext(browser, { viewport: { width: 1280, height: 900 } })).newPage();
  await desk.goto(`/p/${pageId}`);
  await desk.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(500);
  await enterEdit(desk);
  await desk.click("[data-pane=preview] .cm-content");
  await desk.keyboard.insertText(CONTENT);
  await sleep(2500);
  await publishAndWait(desk, pageId, "Last line.", 30_000);
  await publishAndWait(desk, otherId, "", 10_000);
  shareId = ((await api(`/share-links`, "POST", { resource: { type: "page", id: pageId }, capability: "view" })) as { id: string }).id;
  const env = readFileSync(fileURLToPath(new URL("../../../.env.e2e.local", import.meta.url)), "utf8");
  const store = /OPENFGA_STORE_ID=(.+)/.exec(env)![1]!.trim();
  const model = /OPENFGA_MODEL_ID=(.+)/.exec(env)![1]!.trim();
  const w = await fetch(`${FGA}/stores/${store}/write`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ writes: { tuple_keys: [{ user: "user:*", relation: "view_base", object: `page:${pageId}` }] }, authorization_model_id: model }),
  });
  expect(w.ok).toBe(true);
  await setPublicSurface(desk, true);
});

for (const surface of ["member", "guest", "public"] as const) {
  test(`phone ${surface} — the title band scrolls away and never covers the body`, async ({ browser }) => {
    const page = await (await phoneCtx(browser)).newPage();
    const url = surface === "member" ? `/p/${pageId}` : surface === "guest" ? `/share/${shareId}` : `/pub/${pageId}`;
    const bandSel = surface === "member" ? "[data-testid=page-band]" : surface === "guest" ? "[data-testid=guest-band]" : "[data-testid=public-band]";
    const bodySel = surface === "public" ? "[data-testid=public-body]" : "[data-pane=preview]";
    await page.goto(url);
    await page.waitForSelector(`${bodySel} .cm-line`, { timeout: 20_000 });
    await expect(page.locator(bodySel).getByText("Paragraph 2.1", { exact: false })).toBeAttached({ timeout: 15_000 });
    await sleep(800);
    const m = await bandAfterScroll(page, bandSel, bodySel);
    record(`${surface}-band-375x667`, m);
    await page.screenshot({ path: test.info().outputPath(`${surface}-scrolled.png`) });
    expect.soft(m.rest.coveredLines, "at rest the first line already clears the band").toBe(0);
    expect.soft(m.scrolled.coveredLines, "scrolled: no line of text sits under the band").toBe(0);
    expect.soft(m.scrolled.pinnedTop, "scrolled: only the bars above the body stay pinned").toBeLessThanOrEqual(m.scrolled.scrollerTop + 1);
  });
}

test("a phone has no scroll-peek TOC and picking a heading in the TOC sheet jumps to it", async ({ browser }) => {
  const page = await (await phoneCtx(browser)).newPage();
  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-line");
  await sleep(800);
  const sc = page.locator("[data-pane=preview] .lp-editor-host > .cm-editor > .cm-scroller");
  await sc.hover();
  await page.mouse.wheel(0, 400);
  await sleep(250);
  const peek = await page.evaluate(() => {
    const nav = document.querySelector<HTMLElement>("[data-testid=toc][data-variant=overlay]");
    return nav ? { present: true, opacity: getComputedStyle(nav).opacity } : { present: false, opacity: null };
  });
  await page.getByTestId("toc-toggle").click();
  await sleep(400);
  const sheet = page.getByTestId("toc-sheet");
  const sheetShown = await sheet.isVisible();
  const items = sheetShown ? await sheet.getByTestId("toc-item").count() : 0;
  let landing: number | null = null;
  if (sheetShown) {
    await sheet.getByTestId("toc-item").filter({ hasText: "Section 6" }).click();
    await sleep(900);
    landing = await page.evaluate(() => {
      const s = document.querySelector("[data-pane=preview] .lp-editor-host > .cm-editor > .cm-scroller")!.getBoundingClientRect();
      const line = [...document.querySelectorAll<HTMLElement>("[data-pane=preview] .cm-line")].find((l) => l.textContent?.includes("Section 6"));
      return line ? Math.round(line.getBoundingClientRect().top - s.top) : null;
    });
  }
  record("toc-375x667", { peek, sheetShown, items, sectionSixTopInScroller: landing });
  expect.soft(peek.present && peek.opacity !== "0", "no overlay floats over the body while scrolling").toBe(false);
  expect.soft(sheetShown, "the TOC button opens the sheet").toBe(true);
  expect.soft(items, "the sheet lists the sections").toBe(SECTIONS);
  await expect.soft(sheet, "picking a heading closes the sheet").toHaveCount(0);
  expect.soft(landing, "the heading lands at the top of the body").not.toBeNull();
  expect.soft(landing ?? 999, "the heading is not a band's height below the top").toBeLessThan(60);
  expect.soft(landing ?? -1).toBeGreaterThanOrEqual(-2);
});

async function openHistory(page: Page) {
  const direct = page.locator("[data-testid=page-header-actions] [data-testid=history-toggle]:visible");
  if (await direct.count()) await direct.first().click();
  else { await page.getByTestId("page-overflow-trigger").click(); await page.locator("[data-testid=history-toggle]").first().click(); }
  await expect(page.getByTestId("history-panel")).toBeVisible({ timeout: 10_000 });
}

test("phone — the history sheet closes on navigation and is not restored on reload", async ({ browser }) => {
  const page = await (await phoneCtx(browser)).newPage();
  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-line");
  await sleep(500);
  await openHistory(page);
  // A client-side navigation, as from a link or tree row (PageRoute is not remounted).
  await page.evaluate((id) => { history.pushState({}, "", `/p/${id}`); dispatchEvent(new PopStateEvent("popstate")); }, otherId);
  await page.waitForFunction((id) => location.pathname === `/p/${id}`, otherId);
  await sleep(800);
  const afterNav = await page.getByTestId("history-panel").count();
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-line");
  await sleep(800);
  const afterReload = await page.getByTestId("history-panel").count();
  record("panel-375x667", { openAfterNavigation: afterNav, openAfterReload: afterReload });
  expect.soft(afterNav, "the sheet belonged to the previous page").toBe(0);
  expect.soft(afterReload, "a phone does not restore the sheet over the next page load").toBe(0);
});

test("tablet — an open panel overlays the body instead of squeezing it", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: TABLET, hasTouch: true })).newPage();
  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-line");
  await sleep(500);
  const body = () => page.evaluate(() => {
    const sc = document.querySelector<HTMLElement>("[data-pane=preview] .lp-editor-host > .cm-editor > .cm-scroller")!;
    return { bodyWidth: Math.round(sc.getBoundingClientRect().width), sideways: sc.scrollWidth - sc.clientWidth };
  });
  const before = await body();
  await openHistory(page);
  await sleep(400);
  const open = await body();
  const panelW = await page.getByTestId("history-panel").evaluate((el) => Math.round(el.getBoundingClientRect().width));
  await page.screenshot({ path: test.info().outputPath("tablet-history.png") });
  record("panel-768x1024", { closed: before, open, panelWidth: panelW });
  expect.soft(panelW, "the panel keeps its --panel-w").toBe(340);
  expect.soft(open.bodyWidth, "the body keeps a readable width under the panel").toBeGreaterThanOrEqual(320);
  expect.soft(open.sideways, "the body does not scroll sideways").toBeLessThanOrEqual(1);
});

test("desktop — a docked panel still persists across a reload", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1280, height: 900 } })).newPage();
  await page.goto(`/p/${pageId}`);
  await page.waitForSelector("[data-pane=preview] .cm-line");
  await sleep(500);
  await openHistory(page);
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-line");
  await expect(page.getByTestId("history-panel"), "lg+: the open panel is a preference and comes back").toBeVisible({ timeout: 10_000 });
  await page.getByTestId("history-close").click();
});

for (const path of ["/admin/members", "/spaces/demo_space/settings/general"]) {
  test(`phone ${path} — one top bar, not two`, async ({ browser }) => {
    const page = await (await phoneCtx(browser)).newPage();
    await page.goto(path);
    await page.waitForSelector("[data-testid=settings-content]", { timeout: 20_000 });
    await sleep(600);
    const m = await page.evaluate(() => {
      const content = document.querySelector("[data-testid=settings-content]")!.getBoundingClientRect();
      const toggle = document.querySelector("[data-testid=settings-nav-toggle]");
      const title = toggle?.nextElementSibling as HTMLElement | null;
      return {
        contentTop: Math.round(content.top),
        toggleInAppHeader: !!toggle?.closest("header"),
        titleVisibleWidth: title ? Math.round(title.getBoundingClientRect().width) : 0,
      };
    });
    record(`settings-375x667${path}`, m);
    await page.screenshot({ path: test.info().outputPath(`settings-${path.replace(/\//g, "_")}.png`) });
    expect.soft(m.toggleInAppHeader, "the nav toggle rides the app header").toBe(true);
    expect.soft(m.contentTop, "the screen starts under one 40px bar").toBeLessThanOrEqual(41);
    expect.soft(m.titleVisibleWidth, "the screen title is still shown").toBeGreaterThan(60);
    await page.getByTestId("settings-nav-toggle").click();
    await expect(page.getByTestId("settings-mobile-nav"), "the toggle still opens the nav drawer").toBeVisible();
  });
}
