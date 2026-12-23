import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, expect, type Browser, type Locator, type Page } from "@playwright/test";
import { API, enterEdit, openScratch, publishAndWait, setPublicSurface, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Phones draw a scrollbar over the content, at the bottom of the box that scrolls, so a table that
// fills its scroll box to the last pixel would lose its bottom border under the bar. Playwright hides
// scrollbars by default. Without that flag Chromium's phone emulation draws the same overlay bar.
test.use({ launchOptions: { args: ["--no-sandbox"], ignoreDefaultArgs: ["--hide-scrollbars"] } });

const OUT = process.env.TABLE_WIDTH_OUT;
if (OUT) mkdirSync(OUT, { recursive: true });

const PANE = "[data-pane=preview]";
const COLS = Array.from({ length: 9 }, (_, i) => i + 1);
const row = (tag: string) => `<tr>${COLS.map((n) => `<${tag}>列${n}</${tag}>`).join("")}</tr>`;
const PIPE = [`| ${COLS.map((n) => `列${n}`).join(" | ")} |`, `| ${COLS.map(() => "---").join(" | ")} |`, `| ${COLS.join(" | ")} |`];
const DOC = ["above", "", ...PIPE, "", "after pipe", "", ":::table", `<table>${row("th")}${row("td")}</table>`, ":::", "", "after macro", "", ":::info", ...PIPE, "", ":::", "", "| S | T |", "| --- | --- |", "| 1 | 2 |", "", "the end", ""].join("\n");

const phone = (browser: Browser, deviceScaleFactor: number) =>
  newContext(browser, { viewport: { width: 390, height: 844 }, deviceScaleFactor, isMobile: true, hasTouch: true });

type Border = { border: number; bar: boolean };

const PAD = 6, STRIP = 24;
const toBox = (t: Element, arg: { left?: number; bars?: boolean }) => {
  const box = getComputedStyle(t).overflowX === "auto" ? t : t.closest(".cm-lp-table-scroll")!;
  if (arg.left !== undefined) box.scrollLeft = arg.left;
  if (arg.bars !== undefined) (box as HTMLElement).style.setProperty("scrollbar-width", arg.bars ? "auto" : "none");
};

// The strip around the table's bottom edge as shown on screen. `border`: share of the bottom border
// drawn in its own colour (best pixel row). `bar`: whether the overlay scrollbar is visible.
async function bottomEdge(page: Page, table: Locator): Promise<Border> {
  const box = await table.evaluate((t) => {
    const scroller = getComputedStyle(t).overflowX === "auto" ? t : t.closest(".cm-lp-table-scroll")!;
    const s = scroller.getBoundingClientRect(), last = [...t.querySelectorAll("td")].at(-1)!;
    return { left: s.left + 6, width: s.width - 12, bottom: last.getBoundingClientRect().bottom, colour: getComputedStyle(last).borderBottomColor };
  });
  const clip = { x: Math.round(box.left), y: Math.floor(box.bottom) - PAD, width: Math.floor(box.width), height: STRIP };
  const data = (await page.screenshot({ clip })).toString("base64");
  return table.evaluate(async (_t, { data, colour, edge, strip }) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width; c.height = img.height;
    const g = c.getContext("2d")!;
    g.fillStyle = colour; g.fillRect(0, 0, 1, 1);
    const want = g.getImageData(0, 0, 1, 1).data;
    g.drawImage(img, 0, 0);
    const px = g.getImageData(0, 0, c.width, c.height).data;
    let border = 0, bar = false;
    for (let y = 0; y < c.height; y++) {
      const runs = new Map<string, number>();
      let same = 0;
      for (let x = 0; x < c.width; x++) {
        const i = (y * c.width + x) * 4;
        if ([0, 1, 2].every((k) => Math.abs(px[i + k]! - want[k]!) <= 6)) same++;
        const key = `${px[i]},${px[i + 1]},${px[i + 2]}`;
        runs.set(key, (runs.get(key) ?? 0) + 1);
      }
      if (Math.abs(y / (img.height / strip) - edge) <= 2.5) border = Math.max(border, same / c.width);
      // a bar is a second colour across a good part of one row
      const [, second = 0] = [...runs.values()].sort((a, b) => b - a);
      if (second > c.width * 0.15) bar = true;
    }
    return { border: Math.round(border * 100) / 100, bar };
  }, { data, colour: box.colour, edge: PAD + box.bottom - Math.floor(box.bottom), strip: STRIP });
}

async function expectBorder(page: Page, table: Locator, surface: string) {
  await table.scrollIntoViewIfNeeded();
  // Without a bar first: the box must not clip the border.
  await table.evaluate(toBox, { bars: false });
  const rest = await bottomEdge(page, table);
  await table.evaluate(toBox, { bars: true });
  // The bar appears shortly after a scroll and fades again, so scroll until it shows.
  let moving: Border = { border: 0, bar: false };
  for (let i = 0; i < 15 && !moving.bar; i++) {
    await table.evaluate(toBox, { left: 40 + i * 4 });
    await sleep(120);
    moving = await bottomEdge(page, table);
  }
  if (OUT) {
    const y = (await table.boundingBox())!;
    await page.screenshot({ path: join(OUT, `${surface.replace(/\W+/g, "-")}.png`), clip: { x: 0, y: Math.max(0, y.y + y.height - 110), width: 390, height: 150 } });
  }
  if (OUT) console.log(`BORDER ${surface}: rest ${JSON.stringify(rest)} scrolling ${JSON.stringify(moving)}`);
  expect.soft(rest.border, `${surface}: the box does not clip the border`).toBeGreaterThan(0.97);
  expect.soft(moving.bar, `${surface}: the overlay scrollbar is drawn`).toBe(true);
  expect.soft(moving.border, `${surface}: the border stays visible beside the scrollbar`).toBeGreaterThan(0.97);
}

// Space for the bar exists only where there is one: [px below the last row (less the half pixel of
// the collapsed border), px of vertical scroll].
const room = (page: Page, root: string) =>
  page.locator(`${root} .cm-lp-table-scroll`).evaluateAll((boxes) => boxes.map((b) => {
    const last = [...b.querySelectorAll("td")].at(-1)!;
    return [Math.floor(b.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom), b.scrollHeight - b.clientHeight];
  }));

test("a phone's overlay scrollbar never covers a table's bottom border", async ({ browser }) => {
  test.setTimeout(180_000);
  const page = await (await newContext(browser, { viewport: { width: 1280, height: 1400 } })).newPage();
  const id = await openScratch(page, `table-bar-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click(`${PANE} .cm-content`);
  await page.keyboard.insertText(DOC);
  await sleep(500);
  await publishAndWait(page, id, "the end");
  await setPublicSurface(page, true);
  const r = await fetch(`${API}/pages/${id}/public`, { method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" }, body: JSON.stringify({ public: true }) });
  expect(r.ok, `make public: ${r.status}`).toBe(true);

  const names = ["pipe", "macro", "callout"];
  // 3 = iPhone, 2.625 = common Android: a fractional scale is where a sub-pixel clip would show
  for (const scale of [3, 2.625]) {
    const view = await (await phone(browser, scale)).newPage();
    await view.goto(`/p/${id}`);
    await view.waitForSelector(`${PANE} table`, { timeout: 15000 });
    await sleep(800);
    for (const [i, n] of names.entries()) await expectBorder(view, view.locator(`${PANE} table`).nth(i), `view ${n} @${scale}`);
    expect(await room(view, PANE), "three wide tables, then one that fits").toEqual([[8, 0], [8, 0], [8, 0], [0, 0]]);
    if (scale === 3) {
      const reader = await (await phone(browser, scale)).newPage();
      await reader.goto(`/pub/${id}`);
      await reader.waitForSelector("[data-testid=public-body] table", { timeout: 15000 });
      await sleep(800);
      await expectBorder(reader, reader.locator("[data-testid=public-body] table").first(), "public pipe");

      await view.getByTestId("edit-toggle").click();
      await view.waitForSelector(`${PANE} .cm-content[contenteditable=true]`);
      await sleep(600);
      await expectBorder(view, view.locator(`${PANE} .cm-lp-table-wrap table`).first(), "edit pipe");
      await view.locator(`${PANE} [data-testid=macro-table]`).first().click({ position: { x: 20, y: 10 } });
      await expect(view.getByTestId("table-edit")).toBeVisible();
      await expectBorder(view, view.locator("[data-testid=table-edit] table"), "grid editor");
    }
  }

  // the two files a page exports to, opened on a phone
  const member = await (await newContext(browser, { viewport: { width: 1280, height: 900 } })).newPage();
  await member.goto(`/p/${id}`);
  await member.waitForSelector(`${PANE} table`, { timeout: 15000 });
  await sleep(500);
  await member.click("[data-testid=page-overflow-trigger]");
  await member.getByTestId("export-menu").click();
  const dl = member.waitForEvent("download");
  await member.getByTestId("export-page-html").click();
  const dir = mkdtempSync(join(tmpdir(), "wks-table-bar-"));
  await (await dl).saveAs(join(dir, "app.html"));
  writeFileSync(join(dir, "server.html"), await (await fetch(`${API}/pages/${id}/export.html`, { headers: { Authorization: "Bearer dev-token" } })).text());
  for (const f of ["app", "server"]) {
    const opened = await (await phone(browser, 3)).newPage();
    await opened.goto(pathToFileURL(join(dir, `${f}.html`)).href);
    await sleep(300);
    await expectBorder(opened, opened.locator("table").first(), `export ${f}`);
  }
});
