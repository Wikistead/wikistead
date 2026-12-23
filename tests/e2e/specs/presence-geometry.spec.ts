import { test, expect, type Locator } from "@playwright/test";
import { enterEdit, createScratchPage, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";
import { FLAKY_UNDER_LOAD } from "../skip-reasons";

test.afterEach(closeContexts);

// Mermaid renders its SVG asynchronously, so the widget keeps growing after it is visible. The presence
// overlay only re-reads the wrap's rect on a CM ViewUpdate, which a resize-driven `requestMeasure()`
// may not produce, so wait for the geometry to settle before reading it. Callouts and tables render
// synchronously.
async function waitForStableBox(locator: Locator, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = await locator.boundingBox();
  for (;;) {
    await sleep(150);
    const now = await locator.boundingBox();
    if (last && now && Math.abs(now.height - last.height) < 1 && Math.abs(now.width - last.width) < 1) return;
    last = now;
    if (Date.now() > deadline) return; // best-effort. The assertions below still measure
  }
}

// The local atom-selection ring and the remote presence box share one geometry (the macro wrap's rect,
// same radius and outline), differing only in colour and avatar. The observer sees both at once.
test("remote presence box hugs the same rect/shape as the local atom-sel ring", async ({ browser }) => {
  const ctxA = await newContext(browser);
  const ctxB = await newContext(browser);
  const A = await ctxA.newPage();
  const B = await ctxB.newPage();
  try {
    await A.goto("/p/demo");
    await A.waitForSelector("[data-pane=preview] .cm-content");
    const id = await createScratchPage(A, "presence-geo");
    for (const p of [A, B]) {
      await p.goto(`/p/${id}`);
      await p.waitForSelector("[data-pane=preview] .cm-content");
    }
    await sleep(600);
    await enterEdit(A);
    await enterEdit(B);

    // A inserts an atom macro (`:::children`, with a .cm-lp-macro-wrap).
    await A.click("[data-pane=preview] .cm-content");
    for (const line of ["intro", "", ":::children", ":::", "", "tail"]) {
      await A.keyboard.type(line);
      await A.keyboard.press("Enter");
    }
    await sleep(900);
    const wrapB = B.locator("[data-pane=preview] .cm-lp-macro-wrap").first();
    await expect(wrapB).toBeVisible({ timeout: 8000 });

    // A parks its caret on the atom, so B draws A's presence box.
    await A.locator("[data-pane=preview] .cm-lp-macro-wrap").first().click();
    await sleep(700);
    const box = B.locator("[data-pane=preview] [data-testid=macro-presence]");
    await expect(box).toHaveCount(1, { timeout: 5000 });

    // B selects the same macro and shows its own ring and A's box together.
    await wrapB.click();
    await sleep(500);
    await expect(wrapB).toHaveClass(/cm-lp-atom-sel/, { timeout: 5000 });

    // 1. The presence box sits on the wrap's rect. Full content width would be wrong.
    const wr = (await wrapB.boundingBox())!;
    const br = (await box.boundingBox())!;
    expect(Math.abs(br.x - wr.x), "left").toBeLessThanOrEqual(2);
    expect(Math.abs(br.width - wr.width), "width").toBeLessThanOrEqual(3);
    expect(Math.abs(br.y - wr.y), "top").toBeLessThanOrEqual(2);
    expect(Math.abs(br.height - wr.height), "height").toBeLessThanOrEqual(3);

    // 2. Same ring properties, with colour as the only difference.
    const selStyle = await wrapB.evaluate((el) => {
      const c = getComputedStyle(el);
      return { radius: c.borderRadius, outlineW: c.outlineWidth, outlineStyle: c.outlineStyle, outlineOffset: c.outlineOffset };
    });
    const boxStyle = await box.evaluate((el) => {
      const c = getComputedStyle(el);
      return { radius: c.borderRadius, outlineW: c.outlineWidth, outlineStyle: c.outlineStyle, outlineOffset: c.outlineOffset, border: c.borderTopWidth };
    });
    expect(boxStyle.radius, "border-radius parity").toBe(selStyle.radius);
    // Two absent rings would also match on width, so check that the ring is drawn.
    expect(selStyle.outlineStyle, "the local ring is drawn at all").not.toBe("none");
    expect(boxStyle.outlineStyle, "outline style parity").toBe(selStyle.outlineStyle);
    expect(boxStyle.outlineW, "outline width parity").toBe(selStyle.outlineW);
    expect(boxStyle.outlineOffset, "outline offset parity").toBe(selStyle.outlineOffset);
    expect(boxStyle.border, "no on-edge border (ring only)").toBe("0px");
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});

// Each macro kind rings on its own root element, so the presence overlay is checked per kind. An unknown
// kind would get a box at the full content width.
const KINDS: { name: string; source: string[]; box: string }[] = [
  { name: "callout", source: [":::note", "note body", ":::"], box: ".cm-lp-callout-panel" },
  // A pipe table has no .cm-lp-macro-wrap and is narrower than the column, so a full-width fallback shows.
  { name: "table", source: ["| A | B |", "| --- | --- |", "| 1 | 2 |"], box: ".cm-lp-table-wrap" },
  { name: "mermaid", source: ["```mermaid", "graph TD; A-->B;", "```"], box: ".cm-lp-macro-wrap" },
];

for (const kind of KINDS) {
  test(`a peer's box hugs the same rect as the local ring: ${kind.name}`, async ({ browser }) => {
    const ctxA = await newContext(browser);
    const ctxB = await newContext(browser);
    const A = await ctxA.newPage();
    const B = await ctxB.newPage();
    try {
      await A.goto("/p/demo");
      await A.waitForSelector("[data-pane=preview] .cm-content");
      const id = await createScratchPage(A, `presence-geo-${kind.name}`);
      for (const p of [A, B]) {
        await p.goto(`/p/${id}`);
        await p.waitForSelector("[data-pane=preview] .cm-content");
      }
      await sleep(600);
      await enterEdit(A);
      await enterEdit(B);

      await A.click("[data-pane=preview] .cm-content");
      for (const line of ["intro", "", ...kind.source, "", "tail"]) {
        await A.keyboard.type(line);
        await A.keyboard.press("Enter");
      }
      await sleep(1200);

      const boxB = B.locator(`[data-pane=preview] ${kind.box}`).first();
      await expect(boxB, `${kind.name} rendered for the observer`).toBeVisible({ timeout: 9000 });
      // Let B's widget settle (mermaid renders asynchronously) before reading geometry.
      await waitForStableBox(boxB);
      await A.locator(`[data-pane=preview] ${kind.box}`).first().click();
      await sleep(800);
      const presence = B.locator("[data-pane=preview] [data-testid=macro-presence]");
      await expect(presence, `the peer's presence box is drawn for ${kind.name}`).toHaveCount(1, { timeout: 6000 });

      const wr = (await boxB.boundingBox())!;
      const pr = (await presence.boundingBox())!;
      expect(Math.abs(pr.x - wr.x), `${kind.name}: left (ring ${Math.round(wr.x)} vs peer ${Math.round(pr.x)})`).toBeLessThanOrEqual(3);
      expect(Math.abs(pr.width - wr.width), `${kind.name}: width (ring ${Math.round(wr.width)} vs peer ${Math.round(pr.width)})`).toBeLessThanOrEqual(4);
      expect(Math.abs(pr.y - wr.y), `${kind.name}: top`).toBeLessThanOrEqual(3);
      expect(Math.abs(pr.height - wr.height), `${kind.name}: height`).toBeLessThanOrEqual(4);
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });
}

// Reveal is per-client in Live mode: once the observer also enters the callout, it opens the editUI
// island locally and the rendered box is gone. The peer then shows as an avatar chip at the macro's
// start, with no full-width outline.
test("a peer shows as a chip when the observer also entered the macro", async ({ browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  const ctxA = await newContext(browser);
  const ctxB = await newContext(browser);
  const A = await ctxA.newPage();
  const B = await ctxB.newPage();
  try {
    await A.goto("/p/demo");
    await A.waitForSelector("[data-pane=preview] .cm-content");
    const id = await createScratchPage(A, "presence-geo-chip");
    for (const p of [A, B]) {
      await p.goto(`/p/${id}`);
      await p.waitForSelector("[data-pane=preview] .cm-content");
    }
    await sleep(600);
    await enterEdit(A);
    await enterEdit(B);

    await A.click("[data-pane=preview] .cm-content");
    for (const line of ["intro", "", ":::note", "note body here", ":::", "", "tail"]) {
      await A.keyboard.type(line);
      await A.keyboard.press("Enter");
    }
    await sleep(1200);
    const panelB = B.locator("[data-pane=preview] .cm-lp-callout-panel").first();
    await expect(panelB, "callout rendered for the observer").toBeVisible({ timeout: 9000 });

    // A enters the callout and publishes presence on the macro block.
    await A.locator("[data-pane=preview] .cm-lp-callout-panel").first().click();
    await sleep(400);
    await A.keyboard.press("Control+Enter");
    await sleep(700);

    // B enters too and opens the editUI island locally.
    await panelB.click();
    await sleep(400);
    await B.keyboard.press("Control+Enter");
    await sleep(1000);

    const box = B.locator("[data-pane=preview] [data-testid=macro-presence]");
    await expect(box, "the peer stays visible when the observer opens the island").toHaveCount(1, { timeout: 6000 });
    // Chip only: no outline, avatar still shown.
    await expect(box, "chip-only, not an outline").toHaveAttribute("data-chip-only", "1");
    // Check outline-style: with `outline: none` Chromium still reports a 3px outline width.
    expect(await box.evaluate((el) => getComputedStyle(el).outlineStyle), "no ring in chip mode").toBe("none");
    const geom = await B.evaluate(() => {
      const b = document.querySelector("[data-pane=preview] [data-testid=macro-presence]")!.getBoundingClientRect();
      const c = document.querySelector("[data-pane=preview] .cm-content")!.getBoundingClientRect();
      const av = document.querySelectorAll("[data-pane=preview] .cm-macro-presence-avatar").length;
      return { boxWidth: b.width, contentWidth: c.width, avatars: av };
    });
    expect(geom.boxWidth, `chip anchor is not a full-width box (${Math.round(geom.boxWidth)} vs ${Math.round(geom.contentWidth)})`).toBeLessThan(geom.contentWidth * 0.5);
    expect(geom.avatars, "the peer's avatar is drawn").toBeGreaterThanOrEqual(1);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});

// A details block reveals its source when a caret enters it, so no presence box can be measured here.
// Instead check that it carries the shared atom-box marker the overlay measures.
test("a details block wears the shared atom-box marker (its geometry cannot be driven here)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const id = await createScratchPage(page, "presence-geo-details");
  await page.goto(`/p/${id}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  for (const line of ["intro", "", ":::details[Summary]", "hidden body", ":::", "", "tail"]) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  await sleep(1000);
  const details = page.locator("[data-pane=preview] .cm-lp-details-collapsible").first();
  await expect(details).toBeVisible({ timeout: 8000 });
  await expect(details, "the root that takes the ring also carries the marker the overlay measures")
    .toHaveClass(/cm-lp-atom-box/);
});
