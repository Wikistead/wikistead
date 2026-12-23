import { test, expect, type Browser, type Locator, type Page } from "@playwright/test";
import { deflateSync } from "node:zlib";
import { API, FGA, createScratchPage, enterEdit, publishAndWait, setPublicSurface, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

test.afterEach(closeContexts);

// Rendered figures open in a full-screen viewer: by click on read surfaces, by the enlarge button
// while editing.

const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };
const repoEnv = readFileSync(fileURLToPath(new URL("../../../.env.e2e.local", import.meta.url)), "utf8");
const envOf = (k: string) => new RegExp(`${k}=(.+)`).exec(repoEnv)![1]!.trim();

const SMALL = "```mermaid\ngraph TD\nA[Start]-->B[End]\nclick A \"https://example.com/from-diagram\"\n```";
const WIDE = "```mermaid\ngraph LR\n" + Array.from({ length: 11 }, (_, i) => `N${i}[Step number ${i}]-->N${i + 1}[Step number ${i + 1}]`).join("\n") + "\n```";
const TALL = "```mermaid\ngraph TD\n" + Array.from({ length: 16 }, (_, i) => `T${i}[Stage ${i}]-->T${i + 1}[Stage ${i + 1}]`).join("\n") + "\n```";
const el = (id: string, type: string, x: number, y: number, w: number, h: number) => ({
  id, type, x, y, width: w, height: h, angle: 0, strokeColor: "#1e1e1e", backgroundColor: "#a5d8ff", fillStyle: "solid", strokeWidth: 2,
  strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1,
  isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
});
const DRAWING = "```excalidraw\n" + JSON.stringify({ type: "excalidraw", version: 2, elements: [el("a", "rectangle", 0, 0, 160, 80), el("b", "ellipse", 220, 0, 120, 80)], appState: {}, files: {} }) + "\n```";
const NESTED = "::::columns\n:::column\n" + SMALL.replace("Start", "Nested") + "\n:::\n:::column\nright\n:::\n::::";

// A real w x h PNG (flat colour), so the image has a size to fit.
function png(w: number, h: number): Buffer {
  const crcOf = (b: Buffer) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (t: string, d: Buffer) => { const b = Buffer.concat([Buffer.from(t), d]); const o = Buffer.alloc(8); o.writeUInt32BE(d.length); const c = Buffer.alloc(4); c.writeUInt32BE(crcOf(b)); return Buffer.concat([o.subarray(0, 4), b, c]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x7a)]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.concat(Array(h).fill(row)))), chunk("IEND", Buffer.alloc(0))]);
}

async function uploadImage(pageId: string): Promise<string> {
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${API}${path}`, { method: "POST", headers: H, body: JSON.stringify(body) });
    expect(r.ok, `${path} ${r.status}`).toBe(true);
    return (await r.json()) as { attachmentId: string; uploadUrl: string };
  };
  const slot = await post(`/pages/${pageId}/attachments/presign`, { filename: "pic.png", contentType: "image/png" });
  const put = await fetch(slot.uploadUrl, { method: "PUT", headers: { "content-type": "image/png" }, body: new Uint8Array(png(320, 200)) });
  expect(put.ok, `PUT ${put.status}`).toBe(true);
  await post(`/attachments/${slot.attachmentId}/confirm`, {});
  return slot.attachmentId;
}

// A page with `md` as its draft, opened for editing. A function receives an uploaded image id.
async function editing(browser: Browser, md: string | ((imageId: string) => string), viewport = { width: 1280, height: 900 }, touch = false) {
  const ctx = await newContext(browser, { viewport, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  await page.goto("/p/demo");
  const id = await createScratchPage(page, `Figures ${Date.now()}`);
  await page.goto(`/p/${id}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const text = typeof md === "string" ? md : md(await uploadImage(id));
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`${text}\n\nlast line\n`);
  await sleep(600);
  return { page, id, ctx };
}
async function reading(browser: Browser, md: string | ((imageId: string) => string), viewport?: { width: number; height: number }, touch = false) {
  const r = await editing(browser, md, viewport, touch);
  await publishAndWait(r.page, r.id, "last line");
  await r.page.goto(`/p/${r.id}`);
  await r.page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(1500); // the view mounts twice while the session loads, and figures draw async
  return r;
}

const viewer = (page: Page) => page.getByTestId("figure-viewer");
const mermaid = (page: Page, n = 0) => page.locator("[data-pane=preview] [data-testid=macro-mermaid] .cm-lp-figure-scroll > svg").nth(n);
const box = async (l: Locator) => (await l.boundingBox())!;
const shown = (page: Page) => page.locator(".wks-figure-viewer-figure");
const scale = async (page: Page) => Number(await shown(page).getAttribute("data-scale"));
const inside = (a: { x: number; y: number; width: number; height: number }, w: number, h: number) =>
  a.x >= -1 && a.y >= -1 && a.x + a.width <= w + 1 && a.y + a.height <= h + 1;
// Painted label size: font size times the svg's scale.
const labelPx = (l: Locator) => l.evaluate((svg) => {
  const label = svg.querySelector(".nodeLabel, text")!;
  return parseFloat(getComputedStyle(label).fontSize) * (svg.getBoundingClientRect().width / Number(svg.getAttribute("viewBox")!.split(/\s+/)[2]));
});

test("clicking a figure while reading opens it fitted and Escape or the backdrop closes it", async ({ browser }) => {
  const { page } = await reading(browser, `${SMALL}\n\n${WIDE}\n\n${DRAWING}`);
  for (const target of [mermaid(page, 0), mermaid(page, 1), page.locator("[data-pane=preview] [data-testid=macro-excalidraw] .cm-lp-figure-scroll > svg")]) {
    await target.scrollIntoViewIfNeeded();
    await expect(target).toBeVisible({ timeout: 20_000 });
    const inline = await box(target);
    await target.click({ position: { x: 3, y: 3 } });
    await expect(viewer(page)).toBeVisible();
    const big = await box(shown(page));
    expect(inside(big, 1280, 900), JSON.stringify(big)).toBe(true);
    // Fitted: fills the free width or height, or is at the enlargement cap.
    expect(big.width > 1200 || big.height > 780 || (await scale(page)) >= 2.99, JSON.stringify(big)).toBe(true);
    if (inline.width < 700) expect(big.width).toBeGreaterThan(inline.width * 1.5);
    await page.keyboard.press("Escape");
    await expect(viewer(page)).toHaveCount(0);
  }
  // Focus returns to the figure's button, and Enter reopens.
  await expect(page.locator("[data-pane=preview]").getByTestId("figure-enlarge").last()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(viewer(page)).toBeVisible();
  await expect(page.getByTestId("figure-viewer-close")).toBeFocused();
  await page.mouse.click(8, 890); // empty corner
  await expect(viewer(page)).toHaveCount(0);
});

test("the viewer zooms by wheel, pans by drag, traps focus and blocks page shortcuts", async ({ browser }) => {
  const { page } = await reading(browser, SMALL);
  await mermaid(page).click({ position: { x: 3, y: 3 } });
  const fit = await scale(page);
  const b0 = await box(shown(page));
  const at = { x: b0.x + b0.width / 2, y: b0.y + b0.height / 2 };
  await page.mouse.move(at.x, at.y);
  await page.mouse.wheel(0, -300);
  await expect.poll(() => scale(page)).toBeGreaterThan(fit * 1.2);
  const b1 = await box(shown(page));
  expect(Math.abs(b1.x + b1.width / 2 - at.x)).toBeLessThan(3); // the point under the cursor holds still
  await page.mouse.down(); await page.mouse.move(at.x + 120, at.y + 40, { steps: 5 }); await page.mouse.up();
  const b2 = await box(shown(page));
  expect(b2.x - b1.x).toBeGreaterThan(100);
  await page.mouse.move(20, 880); await page.mouse.down(); await page.mouse.move(80, 800, { steps: 4 }); await page.mouse.up();
  await expect(viewer(page)).toBeVisible(); // a drag from the backdrop is not a click
  await page.getByTestId("figure-viewer-fit").click();
  expect(await scale(page)).toBeCloseTo(fit, 2);
  for (let i = 0; i < 9; i++) {
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => !!document.activeElement?.closest("[data-testid=figure-viewer]"))).toBe(true);
  }
  await page.keyboard.press("Control+k");
  await expect(page.locator("[role=dialog]:not([data-testid=figure-viewer])")).toHaveCount(0);
  await page.setViewportSize({ width: 700, height: 500 }); // at the opening view, so it re-fits
  expect(inside(await box(shown(page)), 700, 500)).toBe(true);
});

test("links and text selection inside a diagram keep working while reading", async ({ browser }) => {
  const { page, ctx } = await reading(browser, SMALL);
  await ctx.route("https://example.com/**", (r) => r.fulfill({ body: "ok" }));
  const link = mermaid(page).locator("a").first();
  await expect(link).toHaveAttribute("target", "_blank", { timeout: 20_000 });
  let popup = ctx.waitForEvent("page");
  await link.click();
  await expect((await popup)).toHaveURL("https://example.com/from-diagram");
  await expect(viewer(page)).toHaveCount(0);
  const label = await box(mermaid(page).locator(".nodeLabel", { hasText: "End" }));
  await page.mouse.move(label.x + 1, label.y + label.height / 2); await page.mouse.down();
  await page.mouse.move(label.x + label.width - 1, label.y + label.height / 2, { steps: 6 }); await page.mouse.up();
  expect(await page.evaluate(() => document.getSelection()!.toString())).toMatch(/En/);
  await expect(viewer(page)).toHaveCount(0);
  // and from inside the viewer, too
  await page.keyboard.press("Escape");
  await page.mouse.click(label.x, label.y + label.height * 4); // drop the selection first
  await mermaid(page).click({ position: { x: 3, y: 3 } });
  popup = ctx.waitForEvent("page");
  await shown(page).locator("a").first().click();
  await expect((await popup)).toHaveURL("https://example.com/from-diagram");
});

test("images open in the viewer unless wrapped in a link", async ({ browser }) => {
  const { page, ctx } = await reading(browser, (id) => `![pic](wks-attachment:${id})\n\ntext ![thumb](wks-attachment:${id}) text\n\n[![linked](wks-attachment:${id})](https://example.com/target) after`);
  await ctx.route("https://example.com/**", (r) => r.fulfill({ body: "ok" }));
  const free = page.locator("[data-pane=preview] [data-testid=macro-image]");
  await expect.poll(() => free.evaluate((i: HTMLImageElement) => i.naturalWidth), { timeout: 10_000 }).toBe(320);
  const src = await free.getAttribute("src");
  await free.click();
  await expect(viewer(page)).toHaveAttribute("aria-label", "pic");
  await expect(shown(page)).toHaveAttribute("src", src!); // reuses the URL the page already has
  expect((await box(shown(page))).width).toBeCloseTo(640, 0); // 2x is the cap for a bitmap
  await page.keyboard.press("Escape");
  await page.locator("[data-pane=preview]").getByAltText("thumb").click();
  await expect(viewer(page)).toHaveAttribute("aria-label", "thumb");
  await page.keyboard.press("Escape");
  await page.locator("[data-pane=preview]").getByAltText("thumb").focus(); await page.keyboard.press("Enter");
  await expect(viewer(page)).toBeVisible();
  await page.keyboard.press("Escape");
  const popup = ctx.waitForEvent("page");
  await page.locator("[data-pane=preview]").getByAltText("linked").click();
  await expect((await popup)).toHaveURL("https://example.com/target");
  await expect(viewer(page)).toHaveCount(0);
});

test("the hover button opens the viewer while editing and keeps the caret", async ({ browser }) => {
  const { page } = await editing(browser, `first line\n\n${DRAWING}`);
  const fig = page.locator("[data-pane=preview] [data-testid=macro-excalidraw]");
  await expect(fig.locator(".cm-lp-figure-scroll > svg")).toBeVisible({ timeout: 20_000 });
  const button = fig.getByTestId("figure-enlarge");
  await page.getByText("last line", { exact: true }).click();
  await page.mouse.move(5, 5);
  await expect(button).toHaveCSS("opacity", "0");
  const caret = () => page.evaluate(() => document.getSelection()!.anchorNode?.textContent ?? "");
  const before = await caret();
  await fig.hover();
  await expect(button).toHaveCSS("opacity", "1");
  await button.click();
  await expect(viewer(page)).toBeVisible();
  await page.keyboard.type("zz"); // must not reach the document
  await page.keyboard.press("Escape");
  await expect(viewer(page)).toHaveCount(0);
  expect(await caret()).toBe(before); // peers see the caret, so it must not move
  await expect(page.locator(".cm-lp-atom-sel")).toHaveCount(0);
  await page.keyboard.type("!");
  await expect(page.locator("[data-pane=preview] .cm-content")).toContainText("last line!");
  await expect(page.locator("[data-pane=preview] .cm-content")).not.toContainText("zz");

  await fig.click();
  await expect(viewer(page)).toHaveCount(0);
  await expect(page.locator(".cm-lp-atom-sel")).toHaveCount(1);
  await expect(button).toHaveCSS("opacity", "1"); // shown while selected
  await page.keyboard.press("Control+Enter");
  await expect(page.locator(".wks-macro-modal .excalidraw")).toBeVisible({ timeout: 20_000 });
});

// A drawing takes no pointer events while editing, so only an image tests click pass-through.
test("an image clicked while editing is only selected until its button opens it", async ({ browser }) => {
  const { page } = await editing(browser, (id) => `first line\n\n![pic](wks-attachment:${id})`);
  const img = page.locator("[data-pane=preview] [data-testid=macro-image]");
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth), { timeout: 10_000 }).toBe(320);
  await img.click();
  await expect(page.locator(".cm-lp-atom-sel")).toHaveCount(1);
  await sleep(300);
  await expect(viewer(page)).toHaveCount(0);
  await page.locator("[data-pane=preview]").getByTestId("figure-enlarge").click();
  await expect(viewer(page)).toHaveAttribute("aria-label", "pic");
});

test("a wide diagram stays readable and scrolls without widening the page", async ({ browser }) => {
  const { page } = await reading(browser, `${WIDE}\n\n${TALL}\n\n${NESTED}`);
  const wide = mermaid(page, 0);
  await expect(wide).toBeVisible({ timeout: 20_000 });
  expect(await labelPx(wide)).toBeGreaterThanOrEqual(11);
  const m = await wide.evaluate((svg) => {
    const s = svg.parentElement!, c = svg.closest(".cm-content")!, b = s.parentElement!.querySelector("button")!;
    return { scrolls: s.scrollWidth > s.clientWidth + 10, boxRight: s.getBoundingClientRect().right, contentRight: c.getBoundingClientRect().right, page: c.closest(".cm-scroller")!.scrollWidth - c.closest(".cm-scroller")!.clientWidth, button: b.getBoundingClientRect().right };
  });
  expect(m.scrolls).toBe(true);
  expect(m.boxRight).toBeLessThanOrEqual(m.contentRight + 1);
  expect(m.button).toBeLessThanOrEqual(m.boxRight + 1); // at the visible corner of the scroll box
  expect(m.page).toBeLessThanOrEqual(1);
  const nested = page.locator("[data-pane=preview] .cm-lp-column [data-testid=macro-mermaid] .cm-lp-figure-scroll > svg");
  await nested.scrollIntoViewIfNeeded();
  await nested.click({ position: { x: 3, y: 3 } });
  await expect(viewer(page)).toBeVisible();
});

test("a tap on a phone opens the viewer and pinch zooms", async ({ browser }) => {
  const { page, ctx } = await reading(browser, `${WIDE}\n\n${SMALL}`, { width: 390, height: 780 }, true);
  await expect(mermaid(page)).toBeVisible({ timeout: 20_000 });
  // The wide drawing scrolls in its own box while the text still wraps.
  expect(await page.locator("[data-pane=preview] .cm-content").evaluate((c) => c.scrollWidth)).toBeLessThanOrEqual(390);
  await expect(page.locator("[data-pane=preview]").getByTestId("figure-enlarge").first()).toHaveCSS("opacity", "1");
  expect((await box(page.locator("[data-pane=preview]").getByTestId("figure-enlarge").first())).width).toBeGreaterThanOrEqual(44);
  await mermaid(page).tap({ position: { x: 20, y: 20 } });
  await expect(viewer(page)).toBeVisible();
  expect(inside(await box(shown(page)), 390, 780)).toBe(true);
  for (const id of ["zoom-out", "zoom-in", "fit", "close"]) {
    const b = await box(page.getByTestId(`figure-viewer-${id}`));
    expect(inside(b, 390, 780)).toBe(true);
    expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(44);
  }
  const fit = await scale(page);
  // Too small to read on a phone: a double tap goes to full size, another back.
  expect(fit).toBeLessThan(0.3);
  const at = await box(shown(page));
  const mid: [number, number] = [at.x + at.width / 2, at.y + at.height / 2];
  await page.mouse.dblclick(...mid);
  expect(await scale(page)).toBe(1);
  await page.getByTestId("figure-viewer-fit").tap();
  expect(await scale(page)).toBe(fit);
  const cdp = await ctx.newCDPSession(page);
  const touch = (type: string, ...p: [number, number][]) => cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints: p.map(([x, y], id) => ({ x, y, id })) });
  await touch("touchStart", [170, 400], [220, 400]);
  for (let d = 0; d <= 100; d += 20) await touch("touchMove", [170 - d, 400], [220 + d, 400]);
  await touch("touchEnd");
  expect(await scale(page)).toBeGreaterThan(fit * 2);
  await expect(viewer(page)).toBeVisible();
  await page.getByTestId("figure-viewer-close").tap();
  await expect(viewer(page)).toHaveCount(0);
});

test("an anonymous visitor to a public page opens a figure the same way", async ({ browser }) => {
  const { page, id } = await reading(browser, SMALL);
  const res = await fetch(`${FGA}/stores/${envOf("OPENFGA_STORE_ID")}/write`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ writes: { tuple_keys: [{ user: "user:*", relation: "view_base", object: `page:${id}` }] }, authorization_model_id: envOf("OPENFGA_MODEL_ID") }),
  });
  expect(res.ok).toBe(true);
  await setPublicSurface(page, true);
  const anon = await (await newContext(browser)).newPage();
  await anon.goto(`/pub/${id}`);
  const fig = anon.locator("[data-testid=public-body] [data-testid=macro-mermaid] .cm-lp-figure-scroll > svg");
  await expect(fig).toBeVisible({ timeout: 20_000 });
  await fig.click({ position: { x: 3, y: 3 } });
  await expect(viewer(anon)).toBeVisible();
  await anon.keyboard.press("Escape");
  await expect(viewer(anon)).toHaveCount(0);
});

test("a view-only share link guest opens a figure with a click", async ({ browser }) => {
  const { id } = await reading(browser, SMALL);
  const link = await fetch(`${API}/share-links`, { method: "POST", headers: H, body: JSON.stringify({ resource: { type: "page", id }, capability: "view", expiresInSeconds: null }) });
  expect(link.ok).toBe(true);
  const guest = await (await newContext(browser)).newPage();
  await guest.goto(`/share/${((await link.json()) as { id: string }).id}`);
  await expect(mermaid(guest)).toBeVisible({ timeout: 20_000 });
  await sleep(1500); // the surface mounts again once the session settles
  await mermaid(guest).click({ position: { x: 3, y: 3 } });
  await expect(viewer(guest)).toBeVisible();
  await guest.keyboard.press("Escape");
  await expect(viewer(guest)).toHaveCount(0);
});

test("a host-rendered plantuml image opens like any other figure", async ({ browser }) => {
  const { page } = await editing(browser, "```plantuml\nA -> B\n```");
  await page.route("**/plantuml/render", (r) => r.fulfill({ status: 200, contentType: "image/png", body: png(300, 150) }));
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await enterEdit(page);
  const img = page.getByTestId("macro-plantuml-rendered");
  await expect(img).toBeVisible({ timeout: 15_000 });
  await img.hover();
  await page.locator("[data-testid=macro-plantuml]").getByTestId("figure-enlarge").click();
  await expect(shown(page)).toHaveAttribute("src", /^blob:/);
});
