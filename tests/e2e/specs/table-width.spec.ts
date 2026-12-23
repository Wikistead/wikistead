import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, expect, type Browser, type Page } from "@playwright/test";
import { API, enterEdit, openScratch, publishAndWait, setPublicSurface, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Table width: tables wrap to fit the text column, and only a table with too many columns scrolls in
// its own box. TABLE_WIDTH_OUT=<dir> also saves the measurements and screenshots.
const OUT = process.env.TABLE_WIDTH_OUT;
if (OUT) mkdirSync(OUT, { recursive: true });

const LONG_JA = "この設定を有効にすると、共有リンクを受け取った人がアカウントを作らずにページを開いて同時に編集できるようになります。無効に戻すと、開いている編集画面もすぐに閲覧専用へ切り替わります。";
const URL_LONG = "https://example.com/docs/administration/authentication/openid-connect/configuration-reference-for-self-hosted?section=redirect-uris";
const IDENT = "WIKISTEAD_EXPERIMENTAL_COLLABORATION_SNAPSHOT_INTERVAL_SECONDS";
const TEN = Array.from({ length: 10 }, (_, i) => i + 1);

// Every table is found by the text of its first cell.
const DOC = [
  "three columns",
  "",
  "| T3 | 説明 | 参照 |",
  "| --- | --- | --- |",
  `| 匿名編集 | ${LONG_JA} | ${URL_LONG} |`,
  `| 保存間隔 | ${LONG_JA} | \`${IDENT}\` |`,
  "",
  "two columns",
  "",
  "| T2 | 内容 |",
  "| --- | --- |",
  `| ${IDENT} | ${LONG_JA} |`,
  "",
  "ten columns",
  "",
  `| T10 | ${TEN.slice(1).map((n) => `見出し${n}`).join(" | ")} |`,
  `| ${TEN.map(() => "---").join(" | ")} |`,
  `| ${TEN.map((n) => `${n}番目の列に入る少し長めの説明文です`).join(" | ")} |`,
  "",
  "short",
  "",
  "| TS | B |",
  "| --- | --- |",
  "| 1 | 2 |",
  "",
  "short columns beside a long one",
  "",
  "| TD | 日付 | 金額 | 要否 | 備考 |",
  "| --- | --- | --- | --- | --- |",
  `| a | 2026-12-22 | 1,234,567 | はい | ${LONG_JA}${LONG_JA} |`,
  "",
  "author-set widths",
  "",
  ":::table",
  `<table><tr><th style="width:60px">TW</th><th style="width:300px">固定</th><th>自由</th></tr><tr><td>細い列の文章</td><td>短い</td><td>${LONG_JA}</td></tr></table>`,
  ":::",
  "",
  "wider than the page on purpose",
  "",
  ":::table",
  `<table><tr><th style="width:900px">TF</th><th>内容</th></tr><tr><td>a</td><td>b</td></tr></table>`,
  ":::",
  "",
  "wide html table",
  "",
  ":::table{align=center}",
  `<table><tr><th>TM</th><th>内容</th></tr><tr><td colspan="2">${URL_LONG}</td></tr><tr><td>${IDENT}</td><td>${LONG_JA}</td></tr></table>`,
  ":::",
  "",
  ":::info",
  "in a callout",
  "",
  "| TC | 内容 |",
  "| --- | --- |",
  `| 2026-12-22 | ${LONG_JA} ${URL_LONG} |`,
  "",
  ":::",
  "",
  "::::columns",
  ":::column",
  "| TK | 内容 |",
  "| --- | --- |",
  `| はい | ${LONG_JA} ${URL_LONG} |`,
  "",
  ":::",
  ":::column",
  "right side",
  ":::",
  "::::",
  "",
  "- a list item",
  "",
  "  | TL | 内容 |",
  "  | --- | --- |",
  `  | はい | ${LONG_JA} ${URL_LONG} |`,
  "",
  "the end",
  "",
].join("\n");

type Measured = { name: string; boxW: number; tableW: number; over: number; cols: number[]; height: number; brokenShort: string[]; tableLeft: number; boxLeft: number };

async function measure(page: Page, root: string): Promise<Record<string, Measured>> {
  const list = await page.evaluate((rootSel) => {
    const lineCount = (el: HTMLElement) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      return new Set([...r.getClientRects()].filter((x) => x.width > 1).map((x) => Math.round(x.bottom / 6))).size;
    };
    return [...document.querySelectorAll<HTMLTableElement>(`${rootSel} table`)].map((t) => {
      const box = t.parentElement!;
      const cells = [...t.rows].flatMap((r) => [...r.cells]);
      return {
        name: (t.rows[0]?.cells[0]?.textContent ?? "").trim(),
        boxW: Math.round(box.clientWidth),
        tableW: Math.round(t.getBoundingClientRect().width),
        over: box.scrollWidth - box.clientWidth,
        cols: [...t.rows[0]!.cells].map((c) => Math.round(c.getBoundingClientRect().width)),
        height: Math.round(t.getBoundingClientRect().height),
        brokenShort: cells.filter((c) => /^(2026-12-22|1,234,567|はい|匿名編集|保存間隔)$/.test(c.textContent!.trim()) && lineCount(c) > 1).map((c) => c.textContent!.trim()),
        tableLeft: Math.round(t.getBoundingClientRect().left),
        boxLeft: Math.round(box.getBoundingClientRect().left),
      };
    });
  }, root);
  return Object.fromEntries(list.map((m) => [m.name, m]));
}

async function pageOverflow(page: Page): Promise<string[]> {
  return page.evaluate(() => ["html", "body", ".cm-scroller", ".cm-content", "[data-testid=public-body]", "main.wks-export-doc"]
    .flatMap((s) => [...document.querySelectorAll<HTMLElement>(s)].filter((el) => el.scrollWidth - el.clientWidth > 1).map((el) => `${s}:${el.scrollWidth - el.clientWidth}`)));
}

async function record(page: Page, name: string, m: Record<string, Measured>) {
  if (!OUT) return;
  writeFileSync(join(OUT, `${name}.json`), JSON.stringify(m, null, 1));
  await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });
}

const ALL = ["T3", "T2", "T10", "TS", "TD", "TW", "TM", "TC", "TK"];
// Half of a phone is 156px, less than two readable columns, so the table inside :::columns scrolls there.
const PHONE_FITS = ["T3", "T2", "TS", "TM", "TC"];
// tall enough that CodeMirror draws the whole document at once
const DESKTOP = { width: 1280, height: 3600 };
const PHONE = { width: 390, height: 6000 };

function expectFits(m: Record<string, Measured>, surface: string, names: string[]) {
  for (const n of names) {
    expect(m[n], `${surface}: table ${n} is on the page`).toBeTruthy();
    expect(m[n]!.over, `${surface}: ${n} fits its box ${JSON.stringify(m[n])}`).toBeLessThanOrEqual(1);
  }
}
function expectReadable(m: Record<string, Measured>, surface: string) {
  for (const t of Object.values(m)) {
    expect(t.brokenShort, `${surface}: ${t.name} keeps short values on one line`).toEqual([]);
    if (t.name !== "TW") expect(Math.min(...t.cols), `${surface}: ${t.name} has no sliver column ${t.cols}`).toBeGreaterThanOrEqual(70);
  }
}
// Ten columns of sentences: each keeps a readable width and the table scrolls.
function expectScrolls(m: Record<string, Measured>, surface: string) {
  expect(Math.min(...m.T10!.cols), `${surface}: ten long columns stay readable, got ${m.T10!.cols}`).toBeGreaterThanOrEqual(100);
  expect(m.T10!.over, `${surface}: so they scroll in their own box`).toBeGreaterThan(50);
}
function expectAuthored(m: Record<string, Measured>, surface: string) {
  expect(Math.abs(m.TF!.cols[0]! - 900), `${surface}: the 900px column is 900px, got ${m.TF!.cols}`).toBeLessThanOrEqual(2);
  expect(Math.abs(m.TW!.cols[0]! - 60), `${surface}: the 60px column is 60px, got ${m.TW!.cols}`).toBeLessThanOrEqual(2);
  expect(Math.abs(m.TW!.cols[1]! - 300), `${surface}: the 300px column is 300px, got ${m.TW!.cols}`).toBeLessThanOrEqual(2);
}

async function author(browser: Browser, title: string): Promise<{ page: Page; id: string }> {
  const page = await (await newContext(browser, { viewport: DESKTOP })).newPage();
  const id = await openScratch(page, title);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(DOC);
  await sleep(600);
  return { page, id };
}
const PANE = "[data-pane=preview]";

test("edit and view surfaces fit the text column, desktop and phone, both themes", async ({ browser }) => {
  test.setTimeout(150_000);
  const { page, id } = await author(browser, "table-width");
  const edit = await measure(page, PANE);
  await record(page, "edit-desktop", edit);
  expectFits(edit, "edit", ALL.filter((n) => n !== "T10"));
  expectReadable(edit, "edit");
  expectAuthored(edit, "edit");
  expectScrolls(edit, "edit");
  expect(edit.TS!.tableW, "a short table stays narrow").toBeLessThan(edit.TS!.boxW / 2);
  expect(await pageOverflow(page), "nothing but a table box scrolls sideways").toEqual([]);

  await publishAndWait(page, id, "the end");
  for (const theme of ["light", "dark"] as const) {
    for (const [label, viewport] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
      const ctx = await newContext(browser, { viewport });
      await ctx.addInitScript((t) => { localStorage.setItem("wks.theme", t); }, theme);
      const reader = await ctx.newPage();
      await reader.goto(`/p/${id}`);
      await reader.waitForSelector(`${PANE} table`, { timeout: 15000 });
      await sleep(900);
      const m = await measure(reader, PANE);
      const surface = `view-${label}-${theme}`;
      await record(reader, surface, m);
      expectFits(m, surface, label === "phone" ? PHONE_FITS : ALL.filter((n) => n !== "T10"));
      expectReadable(m, surface);
      expectAuthored(m, surface);
      expectScrolls(m, surface);
      expect(await pageOverflow(reader), `${surface}: the page does not scroll sideways`).toEqual([]);
    }
  }
});

test("public reader, print and the exported file follow the same rules", async ({ browser }) => {
  test.setTimeout(150_000);
  const { page, id } = await author(browser, `table-width-pub-${Date.now().toString(36)}`);
  await publishAndWait(page, id, "the end");
  await setPublicSurface(page, true);
  const r = await fetch(`${API}/pages/${id}/public`, {
    method: "POST",
    headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
    body: JSON.stringify({ public: true }),
  });
  expect(r.ok, `make public: ${r.status}`).toBe(true);
  for (const [label, viewport] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
    const anon = await (await newContext(browser, { viewport })).newPage();
    await anon.goto(`/pub/${id}`);
    await anon.waitForSelector("[data-testid=public-body] table", { timeout: 15000 });
    await sleep(900);
    const m = await measure(anon, "[data-testid=public-body]");
    await record(anon, `public-${label}`, m);
    expectFits(m, `public ${label}`, label === "phone" ? PHONE_FITS : ALL.filter((n) => n !== "T10"));
    expectReadable(m, `public ${label}`);
    expectAuthored(m, `public ${label}`);
    expect(await pageOverflow(anon), `public ${label}: the page does not scroll sideways`).toEqual([]);
  }

  // the exported file, opened with the app gone, on screen and then on paper
  const member = await (await newContext(browser, { viewport: { width: 1280, height: 900 } })).newPage();
  await member.goto(`/p/${id}`);
  await member.waitForSelector(`${PANE} table`, { timeout: 15000 });
  await sleep(600);
  await member.click("[data-testid=page-overflow-trigger]");
  await member.getByTestId("export-menu").click();
  const dl = member.waitForEvent("download");
  await member.getByTestId("export-page-html").click();
  const file = join(mkdtempSync(join(tmpdir(), "wks-table-width-")), "export.html");
  await (await dl).saveAs(file);
  // A4 less the 14mm margins is 688px. Chrome's print layout uses the page width, so size the window to it.
  for (const [label, width, media] of [["screen", 1280, "screen"], ["paper", 688, "print"]] as const) {
    const opened = await (await newContext(browser, { viewport: { width, height: 900 } })).newPage();
    await opened.emulateMedia({ media });
    await opened.goto(pathToFileURL(file).href);
    await sleep(400);
    const m = await measure(opened, "main.wks-export-doc");
    await record(opened, `export-${label}`, m);
    if (OUT && media === "print") await opened.pdf({ path: join(OUT, "export.pdf"), format: "A4", preferCSSPageSize: true });
    expectFits(m, `export ${label}`, media === "print" ? [...ALL, "TL", "TF"] : [...ALL, "TL"].filter((n) => n !== "T10"));
    expect(m.T3!.brokenShort.concat(m.TD!.brokenShort), `export ${label}: short values stay whole`).toEqual([]);
    expect(await pageOverflow(opened), `export ${label}`).toEqual([]);
  }

  // the server-rendered export has bare tables with their own rules
  const html = await (await fetch(`${API}/pages/${id}/export.html`, { headers: { Authorization: "Bearer dev-token" } })).text();
  const serverFile = join(mkdtempSync(join(tmpdir(), "wks-table-width-")), "server.html");
  writeFileSync(serverFile, html);
  const opened = await (await newContext(browser, { viewport: PHONE })).newPage();
  await opened.goto(pathToFileURL(serverFile).href);
  const over = await opened.evaluate(() => ({ scrolling: [...document.querySelectorAll("table")].filter((t) => t.scrollWidth > t.clientWidth + 1).map((t) => t.rows[0]!.cells[0]!.textContent), page: document.documentElement.scrollWidth - window.innerWidth, tables: [...document.querySelectorAll("table")].map((t) => t.getBoundingClientRect().right - window.innerWidth) }));
  if (OUT) await opened.screenshot({ path: join(OUT, "server-export-phone.png"), fullPage: true });
  expect(over.page, "the server export does not scroll sideways").toBeLessThanOrEqual(1);
  expect(over.tables.length).toBeGreaterThan(5);
  expect(over.scrolling, "long text and URLs wrap; only the many-column tables scroll").toEqual(["T10", "TD"]);
  expect(Math.max(...over.tables), "every table ends inside the page").toBeLessThanOrEqual(0);
});

// Wrapped tables get tall and their height depends on the window, so CodeMirror's height map must keep
// up. Several in a row, so a small per-widget error adds up to a visible one.
const headLine = (page: Page) => page.evaluate(() => (window as unknown as { __lpHeadLine: number }).__lpHeadLine);
const TALL = (n: number) => [`| 表${n} | 説明 | 参照 |`, "| --- | --- | --- |", `| a | ${LONG_JA}${LONG_JA} | ${URL_LONG} |`, `| b | ${LONG_JA} | \`${IDENT}\` |`];
const MOTION = ["top", "", ...TALL(1), "", "after one", "", ...TALL(2), "", "after two", "", ...TALL(3), "", ":::table", `<table><tr><td style="background:#ffeeee">${LONG_JA}${LONG_JA}</td><td>${URL_LONG}</td></tr></table>`, ":::", "", "after all", "last"];

test("caret motion and clicks stay exact around several tall wrapped tables, also after a resize", async ({ browser }) => {
  test.setTimeout(150_000);
  const page = await (await newContext(browser, { viewport: { width: 1280, height: 900 } })).newPage();
  await openScratch(page, "table-width-motion");
  await enterEdit(page);
  await page.click(`${PANE} .cm-content`);
  await page.keyboard.insertText(MOTION.join("\n"));
  await sleep(600);

  const clickText = async (text: string) => {
    const line = page.locator(`${PANE} .cm-line`, { hasText: new RegExp(`^${text}$`) });
    await line.scrollIntoViewIfNeeded();
    await sleep(250);
    const b = (await line.boundingBox())!;
    await page.mouse.click(b.x + 20, b.y + b.height / 2);
    await sleep(150);
    expect(await headLine(page), `a click on "${text}" lands on its line`).toBe(MOTION.indexOf(text) + 1);
  };
  const clicks = async () => { for (const t of ["after one", "after all", "after two", "top", "last"]) await clickText(t); };
  await clicks();

  // Narrower window: every table gets taller with no edit.
  const tableHeight = () => page.locator(`${PANE} .cm-lp-table-wrap`).first().evaluate((el) => el.getBoundingClientRect().height);
  await clickText("top");
  const wide = await tableHeight();
  await page.setViewportSize({ width: 820, height: 900 });
  await sleep(700);
  expect(await tableHeight(), "the narrower table is taller").toBeGreaterThan(wide + 40);
  await clicks();

  // Arrow keys walk down and back up without going backwards or skipping past a table.
  await clickText("top");
  const walk = async (key: string, end: number) => {
    const seq = [await headLine(page)];
    for (let i = 0; i < 160 && seq[seq.length - 1] !== end; i++) { await page.keyboard.press(key); await sleep(40); seq.push(await headLine(page)); }
    return seq;
  };
  const down = await walk("ArrowDown", MOTION.length);
  expect(down[down.length - 1], `ArrowDown reaches the end: ${down}`).toBe(MOTION.length);
  for (let i = 1; i < down.length; i++) expect(down[i]! - down[i - 1]!, `ArrowDown skipped or went back: ${down}`).toBeGreaterThanOrEqual(0);
  for (const t of ["after one", "after two", "after all"]) expect(down, `ArrowDown stops on "${t}"`).toContain(MOTION.indexOf(t) + 1);
  const up = await walk("ArrowUp", 1);
  expect(up[up.length - 1], `ArrowUp reaches the top: ${up}`).toBe(1);
  for (let i = 1; i < up.length; i++) expect(up[i - 1]! - up[i]!, `ArrowUp skipped or went back: ${up}`).toBeGreaterThanOrEqual(0);
  for (const t of ["after one", "after two", "after all"]) expect(up, `ArrowUp stops on "${t}"`).toContain(MOTION.indexOf(t) + 1);

  // vim: j and k move by doc line across the pipe tables.
  await page.setViewportSize({ width: 1280, height: 900 }); // the toggle folds away in a narrow window
  await sleep(700);
  await page.getByTestId("vim-toggle").click();
  await page.click(`${PANE} .cm-content`);
  await page.keyboard.press("Escape");
  await page.keyboard.press("g"); await page.keyboard.press("g"); await sleep(150);
  const upTo = MOTION.indexOf(":::table") - 1;
  const j = [await headLine(page)];
  for (let i = 1; i < upTo; i++) { await page.keyboard.press("j"); await sleep(60); j.push(await headLine(page)); }
  expect(j).toEqual(Array.from({ length: upTo }, (_, i) => i + 1));
  const k = [await headLine(page)];
  for (let i = 1; i < upTo; i++) { await page.keyboard.press("k"); await sleep(60); k.push(await headLine(page)); }
  expect(k).toEqual(Array.from({ length: upTo }, (_, i) => upTo - i));
});

// A table can rewrap with no edit or resize (e.g. a late font). The document is taller than the window
// because CodeMirror 6 skips re-measuring when the content box is stretched to the viewport.
test("tables that rewrap on their own are re-measured", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1280, height: 1100 } })).newPage();
  await openScratch(page, "table-width-rewrap");
  await enterEdit(page);
  await page.click(`${PANE} .cm-content`);
  await page.keyboard.insertText(MOTION.join("\n"));
  await sleep(600);
  await page.keyboard.press("Control+Home");
  await sleep(400);
  const line = page.locator(`${PANE} .cm-line`, { hasText: /^after one$/ });
  const y0 = (await line.boundingBox())!.y;
  await page.evaluate(() => document.querySelectorAll<HTMLElement>(".cm-lp-table-wrap").forEach((w) => { w.style.width = "420px"; }));
  await sleep(400);
  const b = (await line.boundingBox())!;
  expect(b.y, "the table above it grew by several lines").toBeGreaterThan(y0 + 100);
  await page.mouse.click(b.x + 20, b.y + b.height / 2);
  await sleep(150);
  expect(await headLine(page), "the click lands on the line under the pointer").toBe(MOTION.indexOf("after one") + 1);
});

test("the grid editor fits too, and a dragged column keeps the width it was given", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1280, height: 1400 } })).newPage();
  await openScratch(page, "table-width-grid");
  await enterEdit(page);
  await page.click(`${PANE} .cm-content`);
  const dates = "| G | 日付 | 備考 |\n| --- | --- | --- |\n| a | 2026-12-22 | b |";
  await page.keyboard.insertText(`above\n\n:::table\n<table><tr><td>${IDENT}</td><td>${LONG_JA}</td><td>${URL_LONG}</td></tr></table>\n:::\n\nmid\n\n${dates}\n\nbelow\n`);
  await sleep(500);
  const grid = page.locator("[data-testid=table-edit]");
  const sizes = () => grid.evaluate((el) => {
    const box = el.querySelector<HTMLElement>(".cm-lp-table-scroll")!;
    return { over: box.scrollWidth - box.clientWidth, vOver: box.scrollHeight - box.clientHeight, cols: [...box.querySelector("tr")!.children].map((c) => Math.round(c.getBoundingClientRect().width)) };
  });

  await page.locator(`${PANE} [data-testid=macro-table]`).click(); // a click opens the editor of a :::table
  await expect(grid).toBeVisible();
  const wide = await sizes();
  expect(wide.over, `long text wraps in the grid ${JSON.stringify(wide)}`).toBeLessThanOrEqual(1);
  expect(wide.vOver, "and the resize handles do not add a scrollbar").toBeLessThanOrEqual(1);
  if (OUT) await page.screenshot({ path: join(OUT, "grid-editor.png") });
  await page.keyboard.press("Escape");
  await sleep(200);

  await page.locator(`${PANE} .cm-lp-table-wrap table`).click();
  await sleep(150);
  await page.keyboard.press("Control+Enter");
  await expect(grid).toBeVisible();
  const before = await sizes();
  expect([before.over <= 1, before.vOver <= 1], `a short table has no scrollbars ${JSON.stringify(before)}`).toEqual([true, true]);
  // narrower than the date it holds: the author's width wins over "short values stay on one line"
  const h = (await page.getByTestId("table-col-resize-1").boundingBox())!;
  const x = h.x + h.width / 2, y = h.y + h.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - (before.cols[1]! - 60), y, { steps: 6 });
  await sleep(60);
  const preview = await sizes();
  await page.mouse.up();
  await sleep(300);
  const after = await sizes();
  expect(Math.abs(preview.cols[1]! - 60), `the drag previews 60px ${preview.cols}`).toBeLessThanOrEqual(5);
  expect(after.cols[1], `and commits what it previewed ${after.cols}`).toBe(preview.cols[1]);
});
