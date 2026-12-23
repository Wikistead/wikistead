import { test, expect, type Page, type Locator } from "@playwright/test";
import { decodePng, inkCentroidMasked, closenessTo, differenceFrom, parseRgb, type Bitmap } from "../paint";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Selection controls must paint centred at every zoom. Separate paint boxes round to device pixels
// independently, so these tests weigh screenshot ink. Element rects cannot see that rounding.

const DSFS = [1, 1.25, 1.5];
const TOL = 0.25; // device px, below what reads as off-centre

async function box(el: Locator) {
  const b = await el.boundingBox();
  if (!b) throw new Error("element has no box");
  return b;
}

/** Screenshot one element with a margin, in device pixels. */
async function shoot(page: Page, el: Locator, pad = 3): Promise<{ bm: Bitmap; scale: number; cx: number; cy: number }> {
  await el.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150); // let the scroll settle before capture
  const b = await box(el);
  const clip = { x: b.x - pad, y: b.y - pad, width: b.width + pad * 2, height: b.height + pad * 2 };
  const bm = decodePng(await page.screenshot({ clip }));
  const scale = bm.width / clip.width;
  return { bm, scale, cx: (b.width / 2 + pad) * scale, cy: (b.height / 2 + pad) * scale };
}

/** Keeps only pixels inside the rounded shape, so the page background in its corners is not weighed. */
function insideShape(pad: number, scale: number, w: number, h: number, radius: number) {
  const inset = 0.75; // device px, clear of the antialiased edge
  const x0 = pad * scale, y0 = pad * scale;
  const W = w * scale, H = h * scale, R = radius * scale;
  return (px: number, py: number) => {
    const x = px + 0.5 - x0, y = py + 0.5 - y0;
    if (x < inset || y < inset || x > W - inset || y > H - inset) return false;
    const cx = Math.min(Math.max(x, R), W - R);
    const cy = Math.min(Math.max(y, R), H - R);
    return Math.hypot(x - cx, y - cy) <= R - inset;
  };
}

async function cssVar(page: Page, name: string): Promise<string> {
  return page.evaluate((v) => {
    const probe = document.createElement("div");
    probe.style.position = "absolute";
    probe.style.backgroundColor = `var(${v})`;
    document.body.appendChild(probe);
    const c = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return c;
  }, name);
}

/** Paint a known colour behind a control so its silhouette can be told apart from the white page. */
const BACKDROP: [number, number, number] = [255, 0, 255];
async function backdrop(el: Locator) {
  await el.evaluate((node) => {
    const parent = (node as HTMLElement).parentElement;
    if (parent) parent.style.backgroundColor = "#ff00ff";
  });
}

async function openEditorSettings(page: Page) {
  await page.goto("/settings/account/editor");
  await page.locator("[data-slot=radio-group-choice]").first().waitFor({ timeout: 15000 });
}

// ── 1. radio ────────────────────────────────────────────────────────────────────────────────────────
// The checked ring and dot share a colour, so split them by radius: the dot is within 5px of the
// centre, the ring beyond 5.5px.
for (const dsf of DSFS) {
  test(`the radio dot paints concentric with its ring (dsf ${dsf})`, async ({ browser }) => {
    const page = await (await newContext(browser, { deviceScaleFactor: dsf })).newPage();
    await openEditorSettings(page);
    const accent = parseRgb(await cssVar(page, "--accent"));
    const checked = page.locator('[data-slot=radio-group-choice][data-state="checked"]').first();
    await expect(checked).toBeVisible();
    const ring = checked.locator("span[class*=rounded-full]").first();

    const { bm, scale, cx, cy } = await shoot(page, ring);
    const near = closenessTo(accent);
    const dot = inkCentroidMasked(bm, (x, y) => Math.hypot(x + 0.5 - cx, y + 0.5 - cy) < 5 * scale, near);
    const frame = inkCentroidMasked(bm, (x, y) => Math.hypot(x + 0.5 - cx, y + 0.5 - cy) >= 5.5 * scale, near);

    expect(dot.weight, "the dot is painted").toBeGreaterThan(4 * scale);
    expect(frame.weight, "the ring is painted").toBeGreaterThan(4 * scale);
    expect(Math.abs(dot.x - frame.x), `dot vs ring, horizontal (device px, dsf ${dsf})`).toBeLessThan(TOL);
    expect(Math.abs(dot.y - frame.y), `dot vs ring, vertical (device px, dsf ${dsf})`).toBeLessThan(TOL);
  });
}

// ── 2. switch ───────────────────────────────────────────────────────────────────────────────────────
// The knob must sit on the track's centre line with equal space at the resting end, in both states.
for (const dsf of DSFS) {
  test(`the switch knob is centred with equal gaps (dsf ${dsf})`, async ({ browser }) => {
    const page = await (await newContext(browser, { deviceScaleFactor: dsf })).newPage();
    await openEditorSettings(page);
    const sw = page.locator('[data-slot=switch]').first();
    await expect(sw).toBeVisible();
    if ((await sw.getAttribute("data-state")) !== "checked") await sw.click();
    await page.waitForTimeout(400); // let the 120ms transition settle

    const pad = 2;
    await backdrop(sw);
    const b = await box(sw);

    // Compare against the painted pill (everything that is not backdrop). Its centroid gives a
    // sub-pixel centre line, which a bounding box cannot.
    const measure = async (trackVar: string) => {
      const track = parseRgb(await cssVar(page, trackVar));
      // Half-way to the track colour, so a light grey track is not counted as the white knob.
      const white = closenessTo([255, 255, 255], Math.hypot(255 - track[0], 255 - track[1], 255 - track[2]) / 2);
      const { bm, scale } = await shoot(page, sw, pad);
      return {
        scale,
        knob: inkCentroidMasked(bm, () => true, white),
        pill: inkCentroidMasked(bm, () => true, differenceFrom(BACKDROP, 60)),
        centre: (pad + b.width / 2) * scale,
      };
    };

    const on = await measure("--accent");
    expect(on.knob.weight, "the knob is painted").toBeGreaterThan(10 * on.scale);
    expect(on.pill.weight, "the track is painted").toBeGreaterThan(50 * on.scale);
    expect(Math.abs(on.knob.y - on.pill.y), `knob vs track centre line, on (device px, dsf ${dsf})`).toBeLessThan(TOL);

    await sw.click();
    await page.waitForTimeout(400);
    const off = await measure("--panel-3");
    expect(Math.abs(off.knob.y - off.pill.y), `knob vs track centre line, off (device px, dsf ${dsf})`).toBeLessThan(TOL);
    // Both states use the same reference, so a shared subpixel offset cancels and only asymmetry shows.
    expect(
      Math.abs((on.knob.x - on.centre) + (off.knob.x - off.centre)),
      `resting gap at each end (device px, dsf ${dsf})`,
    ).toBeLessThan(1);
    expect(b.height, "the track has an integer height").toBe(Math.round(b.height));
    expect(b.height - 16, "room around the 16px knob").toBeGreaterThanOrEqual(4);
  });
}

// ── 3. checkbox ─────────────────────────────────────────────────────────────────────────────────────
// A check mark is not symmetric, so only its offset within the box can be compared across scale
// factors. It drifts if the glyph and box round independently.
test("the checkbox glyph lands identically at every zoom", async ({ browser }) => {
  const offsets: { dsf: number; dx: number; dy: number }[] = [];
  for (const dsf of DSFS) {
    const page = await (await newContext(browser, { deviceScaleFactor: dsf })).newPage();
    await openEditorSettings(page);
    const cb = page.locator("[data-slot=checkbox]").first();
    await expect(cb).toBeVisible();
    if ((await cb.getAttribute("data-state")) !== "checked") await cb.click();
    await page.waitForTimeout(300);
    const glyph = parseRgb(await cssVar(page, "--accent-fg"));
    const pad = 2;
    await backdrop(cb);
    const b = await box(cb);
    const { bm, scale } = await shoot(page, cb, pad);
    const ink = inkCentroidMasked(bm, insideShape(pad, scale, b.width, b.height, 4), closenessTo(glyph, 70));
    // The box silhouette is symmetric, so its centroid is the painted centre.
    const boxInk = inkCentroidMasked(bm, () => true, differenceFrom(BACKDROP, 60));
    expect(ink.weight, `the check glyph is painted (dsf ${dsf})`).toBeGreaterThan(4 * scale);
    expect(boxInk.weight, `the box is filled (dsf ${dsf})`).toBeGreaterThan(20 * scale);
    // Normalise to CSS px to compare across scale factors.
    offsets.push({ dsf, dx: (ink.x - boxInk.x) / scale, dy: (ink.y - boxInk.y) / scale });
    await page.close();
  }
  // A diagonal stroke's antialiased mass shifts with the raster grid by a few tenths of a pixel.
  // Layout drift is larger (about 0.5 to 1 device px).
  const GLYPH_TOL = 0.6;
  const base = offsets[0];
  for (const o of offsets.slice(1)) {
    expect(Math.abs(o.dx - base.dx) * o.dsf, `glyph x drift vs dsf 1 (device px, dsf ${o.dsf})`).toBeLessThan(GLYPH_TOL);
    expect(Math.abs(o.dy - base.dy) * o.dsf, `glyph y drift vs dsf 1 (device px, dsf ${o.dsf})`).toBeLessThan(GLYPH_TOL);
  }
});

// ── 4. the segmented selection frame ────────────────────────────────────────────────────────────────
// The selected segment's fill must reach all edges of its box. Edge subpixel phase is not asserted
// because it depends on where the row happens to fall.
for (const dsf of [1, 1.25]) {
  test(`the segmented selection fills its whole segment (dsf ${dsf})`, async ({ browser }) => {
    const page = await (await newContext(browser, { deviceScaleFactor: dsf })).newPage();
    await openEditorSettings(page);
    const seg = page.locator('[data-testid^="account-tocdepth-"][data-state="checked"]').first();
    await expect(seg).toBeVisible();
    const accent = parseRgb(await cssVar(page, "--accent"));
    const pad = 2;
    const b = await box(seg);
    const { bm, scale } = await shoot(page, seg, pad);
    const fill = inkCentroidMasked(bm, () => true, closenessTo(accent, 60));
    expect(fill.weight, "the selected segment is filled with the brand accent").toBeGreaterThan(50 * scale);
    // Check coverage: a fill that stops short loses area, while a single edge column is noisy.
    const area = b.width * b.height * scale * scale;
    const glyphAndLabel = 0.2; // the check and label cover part of the fill
    expect(fill.weight / area, `the fill covers its segment (dsf ${dsf})`).toBeGreaterThan(1 - glyphAndLabel);
  });
}
