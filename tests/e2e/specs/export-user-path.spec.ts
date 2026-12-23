import { test, expect, type Page } from "@playwright/test";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";
import { openScratch, enterEdit, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Export as HTML, then open the downloaded file from file:// in a fresh context: the content is
// visible on screen and in print, and matches the editor's styles.

const EXCALIDRAW_SCENE = JSON.stringify({
  type: "excalidraw",
  version: 2,
  elements: [{
    id: "r1", type: "rectangle", x: 0, y: 0, width: 120, height: 80, angle: 0,
    strokeColor: "#1e1e1e", backgroundColor: "#a5d8ff", fillStyle: "solid", strokeWidth: 2,
    strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null,
    seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1,
    link: null, locked: false,
  }],
  appState: {},
  files: {},
});

const FIXTURE = [
  "# Heading one",
  "",
  "ordinary body text",
  "",
  "::::tabs",
  ":::tab[Alpha]",
  "alpha pane text",
  ":::",
  ":::tab[Beta]",
  "beta pane text",
  ":::",
  "::::",
  "",
  ":::details[Folded]",
  "folded body text",
  ":::",
  "",
  ":::note[Label]",
  "callout body",
  ":::",
  "",
  // Every callout type: each icon is its own CSS variable.
  ":::info[Info]", "info body", ":::", "",
  ":::tip[Tip]", "tip body", ":::", "",
  ":::warning[Warning]", "warning body", ":::", "",
  ":::danger[Danger]", "danger body", ":::", "",
  "| H1 | H2 |",
  "| --- | --- |",
  "| a | b |",
  "",
  '```js title="app.js" showLineNumbers {2}',
  "const x = 1;",
  "const y = 2;",
  "```",
  "",
  "```mermaid",
  "graph TD; A-->B;",
  "```",
  "",
  "```plantuml",
  "@startuml",
  "A -> B",
  "@enduml",
  "```",
  "",
  "```excalidraw",
  EXCALIDRAW_SCENE,
  "```",
  "",
].join("\n");

// The e2e stack runs no plantuml service. The stubbed 1x1 PNG gives a non-zero naturalWidth.
const PLANTUML_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

// Minimal reader for 8-bit, non-interlaced RGB(A) PNGs as produced by page.screenshot(), used to
// count non-background pixels.
function decodePng(buf: Buffer): { width: number; height: number; bpp: number; pixels: Buffer } {
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === "IDAT") idat.push(data);
    pos += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0)
    throw new Error(`unexpected PNG shape: depth=${bitDepth} colour=${colorType} interlace=${interlace}`);
  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(width * height * bpp);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp]; rp += 1;
    for (let x = 0; x < stride; x++) {
      const cur = raw[rp + x];
      const left = x >= bpp ? out[y * stride + x - bpp] : 0;
      const up = y > 0 ? out[(y - 1) * stride + x] : 0;
      const ul = y > 0 && x >= bpp ? out[(y - 1) * stride + x - bpp] : 0;
      let val: number;
      switch (filter) {
        case 0: val = cur; break;
        case 1: val = cur + left; break;
        case 2: val = cur + up; break;
        case 3: val = cur + ((left + up) >> 1); break;
        case 4: {
          const p = left + up - ul;
          const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - ul);
          val = cur + (pa <= pb && pa <= pc ? left : pb <= pc ? up : ul);
          break;
        }
        default: throw new Error(`PNG filter ${filter}`);
      }
      out[y * stride + x] = val & 0xff;
    }
    rp += stride;
  }
  return { width, height, bpp, pixels: out };
}

function countForegroundPixels(png: Buffer): { total: number; foreground: number } {
  const { width, height, bpp, pixels } = decodePng(png);
  const r0 = pixels[0], g0 = pixels[1], b0 = pixels[2]; // top-left is the background
  let foreground = 0;
  for (let i = 0; i < width * height; i++) {
    const o = i * bpp;
    if (Math.abs(pixels[o] - r0) + Math.abs(pixels[o + 1] - g0) + Math.abs(pixels[o + 2] - b0) > 30) foreground += 1;
  }
  return { total: width * height, foreground };
}

// Same style probes as export-parity, read from the opened file.
const PROBES: { name: string; selector: string; props: string[] }[] = [
  { name: "heading", selector: "h1, .cm-lp-h1", props: ["color", "fontFamily", "fontWeight"] },
  { name: "body text", selector: "p", props: ["fontFamily", "fontSize", "lineHeight"] },
  { name: "callout box", selector: "[class*=cm-lp-callout]", props: ["backgroundColor", "backgroundImage"] },
  // The callout's left bar is a background gradient (a border would not follow the radius).
  { name: "table cell", selector: "td", props: ["borderTopColor", "borderTopWidth", "padding"] },
];
type Probe = Record<string, Record<string, string> | null>;
const readProbes = (root: Element, probes: typeof PROBES): Probe => {
  const out: Probe = {};
  for (const p of probes) {
    const el = root.querySelector(p.selector);
    if (!el) { out[p.name] = null; continue }
    const cs = getComputedStyle(el);
    const vals: Record<string, string> = {};
    for (const prop of p.props) vals[prop] = cs[prop as keyof CSSStyleDeclaration] as string;
    out[p.name] = vals;
  }
  return out;
};

async function authorAndPublish(page: Page): Promise<void> {
  const id = await openScratch(page, `export-userpath-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // Dispatched, since a typed fence info string triggers auto-closing quotes and braces.
  await page.evaluate((text) => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void } | undefined;
    if (!view) throw new Error("no editor view to write the fixture into");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  }, FIXTURE);
  await sleep(1500);
  await page.evaluate(async ({ api, pageId }) => {
    await fetch(`${api}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, pageId: id });
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(1500);
}

test("the downloaded HTML file renders like the editor when opened offline", async ({ page, browser }) => {
  test.setTimeout(240_000);
  await page.route("**/plantuml/render", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: PLANTUML_PNG }));
  // Run in Japanese so a hard-coded lang="en" in the file cannot pass.
  await page.addInitScript(() => { try { localStorage.setItem("wks.lang", "ja"); } catch { /* private mode */ } });
  await authorAndPublish(page);
  expect(await page.evaluate(() => document.documentElement.lang), "the app is in Japanese for this run").toBe("ja");

  await page.click("[data-testid=page-overflow-trigger]");
  await page.getByTestId("export-menu").click(); // the formats live in the Export submenu
  const dl = page.waitForEvent("download");
  await page.getByTestId("export-page-html").click();
  const download = await dl;
  const dir = mkdtempSync(join(tmpdir(), "wks-export-userpath-"));
  const savedPath = join(dir, "export-userpath.html");
  await download.saveAs(savedPath);

  // Saved bytes: figures travel as data and nothing points back into the session.
  const bytes = readFileSync(savedPath, "utf8");
  expect(bytes.length, "a non-trivial document was saved").toBeGreaterThan(10_000);
  expect(bytes, "no blob: image URLs").not.toContain('src="blob:');
  expect(bytes, "the plantuml figure is embedded as data").toContain("data:image/png");
  expect(bytes, "no script in the file").not.toContain("<script");
  // No data:image/svg+xml may reach the file, including inside CSS url() values.
  expect(bytes.match(/data:image\/svg\+xml/gi) ?? [], "svg data URL inside the CSS")
    .toEqual([]);
  // `data-print-root` hides its element on screen, so the export root must not carry it.
  expect(bytes, "no data-print-root on the export root").not.toMatch(/<main[^>]*data-print-root/);

  // Open the file with no app or dev server.
  const ctx = await newContext(browser);
  const opened = await ctx.newPage();
  // pathToFileURL: the file name comes from the page title, and a `#` would be read as a fragment.
  await opened.goto(pathToFileURL(savedPath).href);
  await sleep(500);

  // The root is displayed and has real dimensions.
  const root = opened.locator("main.wks-export-doc");
  const display = await root.evaluate((el) => getComputedStyle(el).display);
  expect(display, "the root is displayed").not.toBe("none");
  const box = await root.boundingBox();
  expect(box, "the root has a box at all").not.toBeNull();
  expect(box!.width, "width").toBeGreaterThan(100);
  expect(box!.height, "height").toBeGreaterThan(100);

  // The text is visible, which is layout-based.
  await expect(opened.getByText("ordinary body text"), "body text is visible").toBeVisible();
  await expect(opened.getByRole("heading", { name: "Heading one", exact: true }), "the heading is visible").toBeVisible();

  // A screenshot contains foreground pixels.
  const shot = await opened.screenshot();
  const { total, foreground } = countForegroundPixels(shot);
  expect(foreground, `foreground pixels in the opened file (of ${total})`).toBeGreaterThan(5_000);

  // All tabs, open details, fence chrome and callout are visible, with no app chrome.
  await expect(opened.getByText("alpha pane text"), "the visible pane").toBeVisible();
  await expect(opened.getByText("beta pane text"), "the hidden pane").toBeVisible();
  await expect(opened.getByText("folded body text"), "the details body").toBeVisible();
  expect(await opened.locator("details[open]").count(), "details are open").toBeGreaterThan(0);
  await expect(opened.getByText("callout body"), "the callout body").toBeVisible();
  await expect(opened.getByText("app.js"), "the fence's file-name tab").toBeVisible();
  expect(await opened.locator(".cm-lp-code-numbered").count(), "line numbers").toBeGreaterThan(0);
  expect(await opened.locator(".cm-lp-code-hl").count(), "the highlighted line's band").toBeGreaterThan(0);
  await expect(opened.getByText("callout body")).toBeVisible();
  expect(await opened.locator("button").count(), "no buttons").toBe(0);

  // Diagrams are figures with real dimensions.
  const mermaidBox = await opened.locator(".cm-lp-mermaid svg, [data-testid=macro-mermaid] svg").first().boundingBox();
  expect(mermaidBox, "mermaid drew as an inline svg").not.toBeNull();
  expect(mermaidBox!.width, "width").toBeGreaterThan(10);
  const plantuml = opened.locator('img[src^="data:image/png"]').first();
  expect(await plantuml.count(), "the plantuml figure is an image in the file").toBeGreaterThan(0);
  expect(await plantuml.evaluate((el) => (el as HTMLImageElement).naturalWidth), "the image decodes").toBeGreaterThan(0);
  const excaliBox = await opened.locator("[data-testid=macro-excalidraw] svg").first().boundingBox();
  expect(excaliBox, "the excalidraw drawing drew as an inline svg").not.toBeNull();
  expect(excaliBox!.width, "width").toBeGreaterThan(10);

  // Body font. `font-family` can match while a different face paints (e.g. :root:lang(en) swaps
  // --font-body), so compare before the generic parity loop. Find the paragraph by text, since the
  // first `p` may belong to the mermaid diagram.
  const RULER = "あいうえおABCabc123";
  const BODY_MARK = "ordinary body text";
  const measure = (ctxPage: typeof page, root: string) => ctxPage.evaluate(({ root, text, mark }) => {
    const scope = document.querySelector(root) ?? document.body;
    const el = [...scope.querySelectorAll<HTMLElement>("p, .cm-line")]
      .find((e) => (e.textContent || "").includes(mark));
    if (!el) return null;
    const cs = getComputedStyle(el);
    const c = document.createElement("canvas").getContext("2d")!;
    c.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    return { width: Math.round(c.measureText(text).width), family: cs.fontFamily, lang: document.documentElement.lang, tag: el.tagName };
  }, { root, text: RULER, mark: BODY_MARK });

  const appBody = await measure(page, "[data-pane=preview]");
  const fileBody = await measure(opened as unknown as typeof page, "main.wks-export-doc");
  expect(appBody, "the app surface has a paragraph to measure").not.toBeNull();
  expect(fileBody, "the opened file has a paragraph to measure").not.toBeNull();
  expect(fileBody!.lang, "the document language matches the app").toBe(appBody!.lang);
  // The two surfaces use different sizes, so compare font families.
  expect(fileBody!.family, `body face differs: screen ${appBody!.family} vs file ${fileBody!.family}`)
    .toBe(appBody!.family);
  expect(fileBody!.family.toLowerCase(), `the saved file set prose in a monospace face :: ${fileBody!.family}`)
    .not.toMatch(/monospace|menlo|sfmono|courier/);

  // Callout icons are CSS masks using data:image/svg+xml, which the export sanitizer drops, so they
  // travel as inline <svg> elements. Every icon holder must have shapes and paint ink.
  const icons = await opened.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-icon]")].map((el) => {
    const svg = el.querySelector("svg");
    const r = el.getBoundingClientRect();
    return {
      icon: el.getAttribute("data-icon"),
      shapes: svg ? svg.querySelectorAll("path,circle,line,polyline,polygon,rect,ellipse").length : 0,
      // The inline svg strokes with the text colour, so a holder background would show as a filled block.
      background: getComputedStyle(el).backgroundColor,
      colour: getComputedStyle(el).color,
      box: { x: r.x, y: r.y, w: r.width, h: r.height },
    };
  }));
  expect(icons.length, "the document really contains callout icons to check").toBeGreaterThanOrEqual(5);
  expect(icons.filter((i) => i.shapes === 0), `an icon has no drawing :: ${JSON.stringify(icons)}`).toEqual([]);
  const painted = icons.filter((i) => !/^rgba\(0, 0, 0, 0\)$|^transparent$/.test(i.background));
  expect(painted, `an icon holder paints a background :: ${JSON.stringify(painted)}`).toEqual([]);
  expect(new Set(icons.map((i) => i.colour)).size, `the icons all drew in one colour :: ${JSON.stringify(icons.map((i) => [i.icon, i.colour]))}`)
    .toBeGreaterThanOrEqual(4);
  // Screenshot the element itself. A clip rect is page-relative and can cut off icons
  // below the fold.
  const holders = opened.locator("[data-export-icon]");
  for (const [i, icon] of icons.entries()) {
    const { foreground, total } = countForegroundPixels(await holders.nth(i).screenshot());
    expect(foreground, `the ${icon.icon} icon drew no ink in the saved file (${foreground} of ${total})`).toBeGreaterThan(20);
  }

  // Style parity between the app and the opened file.
  const appProbes = (await page.evaluate(
    ({ fn, probes }) => (new Function("return " + fn)())(document.querySelector("[data-pane=preview]") ?? document.body, probes),
    { fn: readProbes.toString(), probes: PROBES },
  )) as Probe;
  const fileProbes = (await opened.evaluate(
    ({ fn, probes }) => (new Function("return " + fn)())(document.body, probes),
    { fn: readProbes.toString(), probes: PROBES },
  )) as Probe;
  for (const probe of PROBES) {
    expect(appProbes[probe.name], `${probe.name}: missing on the app surface (fixture/selector problem, not the export)`).not.toBeNull();
    expect(fileProbes[probe.name], `${probe.name}: missing from the opened file`).not.toBeNull();
    expect(fileProbes[probe.name], `${probe.name}: the opened file does not match the screen`).toEqual(appProbes[probe.name]);
  }

  // Vertical rhythm: top-level blocks are separated by one body line box, like a blank line in the editor.
  const rhythm = await opened.evaluate(() => {
    const root = document.querySelector("main.wks-export-doc")!
    const kids = [...root.children].filter((el) => (el as HTMLElement).offsetParent !== null)
    const gaps: number[] = []
    for (let i = 1; i < kids.length; i++) {
      const prev = kids[i - 1]!.getBoundingClientRect()
      const cur = kids[i]!.getBoundingClientRect()
      gaps.push(Math.round(cur.top - prev.bottom))
    }
    const p = root.querySelector("p")!
    return { gaps, bodyLineBox: Math.round(parseFloat(getComputedStyle(p).lineHeight)) }
  })
  expect(rhythm.gaps.length, "the fixture has consecutive blocks to measure").toBeGreaterThan(2)
  expect(Math.min(...rhythm.gaps), "no two blocks are flush").toBeGreaterThan(0)
  expect(rhythm.gaps.some((g) => g === rhythm.bodyLineBox), "the block gap equals one blank line").toBe(true)

  // The file leaves empty space after the last block, so it does not look cut off.
  const tail = await opened.evaluate(() => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    const root = document.querySelector("main.wks-export-doc")!;
    const kids = [...root.children].filter((el) => (el as HTMLElement).offsetParent !== null);
    const last = kids[kids.length - 1]!.getBoundingClientRect();
    return { below: Math.round(document.documentElement.scrollHeight - (last.bottom + window.scrollY)), viewport: window.innerHeight };
  });
  expect(tail.below, `only ${tail.below}px follows the last block of the saved file`).toBeGreaterThan(96);

  // The same file is also visible under print media.
  await opened.emulateMedia({ media: "print" });
  const printDisplay = await root.evaluate((el) => getComputedStyle(el).display);
  expect(printDisplay, "the root is visible in print").not.toBe("none");
  const printBox = await root.boundingBox();
  expect(printBox, "a box in print").not.toBeNull();
  expect(printBox!.height, "height in print").toBeGreaterThan(100);
  await opened.emulateMedia({ media: null });

  await ctx.close();
});


// `embed-page` declares exportFidelity "preserve", so the export must wait for the embedded content
// instead of saving a loading placeholder.
test("an embedded page's content is included in the exported file", async ({ page }) => {
  test.setTimeout(240_000);
  await page.addInitScript(() => { try { localStorage.setItem("wks.lang", "ja"); } catch { /* private mode */ } });
  const stamp = Date.now();
  const TARGET_BODY = `embedded-body-${stamp}`;

  // The page being embedded, published so it resolves.
  const targetId = await openScratch(page, `export-embed-target-${stamp}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.evaluate((text) => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void } | undefined;
    if (!view) throw new Error("no editor view for the embed target");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  }, `# target\n\n${TARGET_BODY}\n`);
  await sleep(1200);
  await page.evaluate(async ({ api, pageId }) => {
    const res = await fetch(`${api}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
    if (!res.ok) throw new Error(`publishing the embed target failed: ${res.status}`);
  }, { api: PAGE_API, pageId: targetId });

  // The embedding page, with a sibling macro that degrades.
  await openScratch(page, `export-embed-host-${stamp}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.evaluate((text) => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void } | undefined;
    if (!view) throw new Error("no editor view for the embedding page");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  }, `# host\n\n:::embed-page\n${targetId}\n:::\n\n:::children\n:::\n`);
  await sleep(1800);

  await page.click("[data-testid=page-overflow-trigger]");
  await page.getByTestId("export-menu").click(); // the formats live in the Export submenu
  const dl = page.waitForEvent("download");
  await page.getByTestId("export-page-html").click();
  const download = await dl;
  const dir = mkdtempSync(join(tmpdir(), "wks-export-embed-"));
  const savedPath = join(dir, "embed.html");
  await download.saveAs(savedPath);
  const bytes = readFileSync(savedPath, "utf8");

  expect(bytes, "the embedded body is missing").toContain(TARGET_BODY);
  // The loading text must be gone. Checked by its words because data-wks-placeholder is not saved.
  expect(bytes, 'the file still says "loading"').not.toContain("読み込み中");
  // The degrading sibling still shows its fallback sentence.
  expect(bytes, "the sibling's fallback sentence is missing").toContain("この画面では表示されません");
  expect(bytes.length, "a non-trivial document was saved").toBeGreaterThan(5_000);
});
