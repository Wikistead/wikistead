import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The "Local graph" section of the Related panel (sigma.js on WebGL canvases). A target and a linker
// give the graph an edge. The collapsed section expands to a canvas, then to the depth-2 modal.
test("the Related panel draws a local graph and expands it to a modal", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const target = await openScratch(page, "lg-target");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("local graph target.\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);

  const linker = await openScratch(page, "lg-linker");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`see [the target](/p/${target}) here\n`);
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(800);

  // The Local graph section starts collapsed (no canvas, no fetch).
  await page.goto(`/p/${target}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("related-toggle").click();
  await expect(page.getByTestId("related-panel")).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId("local-graph-toggle")).toBeVisible();
  await expect(page.getByTestId("local-graph-canvas")).toHaveCount(0);

  // Expanding the section mounts the mini canvas.
  await page.getByTestId("local-graph-toggle").click();
  const mini = page.getByTestId("local-graph-canvas");
  await expect(mini).toBeVisible({ timeout: 10000 });
  await expect(mini.locator("canvas").first()).toBeAttached({ timeout: 10000 });

  // The expand button opens the depth-2 modal with its own canvas.
  await page.getByTestId("local-graph-expand").click();
  const modal = page.getByTestId("local-graph-modal");
  await expect(modal).toBeVisible({ timeout: 10000 });
  await expect(modal.locator("[data-testid=local-graph-canvas] canvas").first()).toBeAttached({ timeout: 10000 });
  await page.keyboard.press("Escape");
  await expect(modal).not.toBeVisible();
  void linker;
});

// The layout runs: display coordinates (via __wksSigma) move between mount and the settle window. Needs
// more than 2 nodes, since the layout loop only runs when graph.order > 2.
async function maxDisplacement(page: any, scope: string, waitMs: number): Promise<number> {
  const grab = () =>
    page.evaluate((sel: string) => {
      const el = document.querySelector(sel) as any;
      const sigma = el?.__wksSigma;
      if (!sigma) return null;
      const out: Record<string, { x: number; y: number }> = {};
      for (const n of sigma.getGraph().nodes()) {
        // layout coordinates to viewport pixels
        const a = sigma.getGraph().getNodeAttributes(n);
        out[n] = sigma.graphToViewport({ x: a.x, y: a.y });
      }
      return out;
    }, scope);
  const before = await grab();
  await sleep(waitMs);
  const after = await grab();
  if (!before || !after) return -1;
  let max = 0;
  for (const id of Object.keys(before)) {
    if (!after[id]) continue;
    max = Math.max(max, Math.hypot(after[id].x - before[id].x, after[id].y - before[id].y));
  }
  return max;
}

test("the layout animates in the mini graph and the modal", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const target = await openScratch(page, "lg-anim-target");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("anim target.\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);
  for (const name of ["lg-anim-a", "lg-anim-b"]) {
    await openScratch(page, name);
    await enterEdit(page);
    await page.click("[data-pane=preview] .cm-content");
    await page.keyboard.insertText(`links [t](/p/${target}) here\n`);
    await sleep(300);
    await page.getByTestId("publish-page").click();
    await sleep(600);
  }

  await page.goto(`/p/${target}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("related-toggle").click();
  await expect(page.getByTestId("related-panel")).toBeVisible({ timeout: 10000 });
  await page.getByTestId("local-graph-toggle").click();
  const miniSel = "[data-testid=local-graph-canvas]";
  await expect(page.locator(miniSel).locator("canvas").first()).toBeAttached({ timeout: 10000 });
  // Sample immediately (settle takes ~2.5s). Nodes must move a visible distance.
  const miniMove = await maxDisplacement(page, miniSel, 2000);
  expect(miniMove, "mini graph nodes move after mount").toBeGreaterThan(5);

  // The modal mounts its own canvas. Same check at depth 2.
  await page.getByTestId("local-graph-expand").click();
  const modal = page.getByTestId("local-graph-modal");
  await expect(modal).toBeVisible({ timeout: 10000 });
  const modalSel = "[data-testid=local-graph-modal] [data-testid=local-graph-canvas]";
  await expect(page.locator(modalSel).locator("canvas").first()).toBeAttached({ timeout: 10000 });
  const modalMove = await maxDisplacement(page, modalSel, 2000);
  expect(modalMove, "modal graph nodes move after mount").toBeGreaterThan(5);
});

// The modal's hop selector refetches per depth, and nodes are coloured by space with a legend row only
// for spaces in the viewer's GET /spaces list (that boundary is tested server-side).
test("the modal hop selector switches depth and the space legend names the viewable space", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const target = await openScratch(page, `lg-depth-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("depth target.\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);
  const linker = await openScratch(page, `lg-depth-linker-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`link [t](/p/${target})\n`);
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(800);

  await page.goto(`/p/${target}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("related-toggle").click();
  await page.getByTestId("local-graph-toggle").click();
  await expect(page.getByTestId("local-graph-canvas")).toBeVisible({ timeout: 10000 });
  await page.getByTestId("local-graph-expand").click();
  const modal = page.getByTestId("local-graph-modal");
  await expect(modal).toBeVisible({ timeout: 10000 });

  // Default is 2, and switching to 1 and 3 keeps a live canvas.
  await expect(modal.getByTestId("graph-depth-2")).toHaveAttribute("aria-checked", "true");
  await modal.getByTestId("graph-depth-1").click();
  await expect(modal.getByTestId("graph-depth-1")).toHaveAttribute("aria-checked", "true");
  await expect(modal.locator("[data-testid=local-graph-canvas] canvas").first()).toBeAttached({ timeout: 10000 });
  await modal.getByTestId("graph-depth-3").click();
  await expect(modal.getByTestId("graph-depth-3")).toHaveAttribute("aria-checked", "true");
  await expect(modal.locator("[data-testid=local-graph-canvas] canvas").first()).toBeAttached({ timeout: 10000 });

  // The legend names the space dev-user can view.
  await expect(modal.getByTestId("graph-space-legend").first()).toBeVisible({ timeout: 10000 });
  await expect(modal.getByTestId("graph-space-legend-other")).toHaveCount(0);
  void linker;
});

// Node colours reach the renderer as hex: sigma's WebGL renderer cannot parse colorFromString's
// space-separated hsl(), so legend and nodes share one hex.
// A press that moves past a small threshold drags without navigating. A plain click still navigates.
test("node colours equal their legend swatch, and nodes drag without losing click-to-open", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const target = await openScratch(page, `lg-drag-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("drag target.\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);
  // Three linkers: with two nodes the layout is degenerate and the force loop is skipped.
  const linkers: string[] = [];
  for (let i = 0; i < 3; i++) {
    linkers.push(await openScratch(page, `lg-drag-linker${i}-${Date.now()}`));
    await enterEdit(page);
    await page.click("[data-pane=preview] .cm-content");
    await page.keyboard.insertText(`link ${i} [t](/p/${target})\n`);
    await sleep(300);
    await page.getByTestId("publish-page").click();
    await sleep(700);
  }

  await page.goto(`/p/${target}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("related-toggle").click();
  await page.getByTestId("local-graph-toggle").click();
  await expect(page.getByTestId("local-graph-canvas")).toBeVisible({ timeout: 10000 });
  await sleep(2000); // let the ~1s settle finish

  // Every non-centre node colour is hex or rgb, and each space swatch is used by a node.
  const colours = await page.evaluate(() => {
    const el = document.querySelector("[data-testid=local-graph-canvas]") as (HTMLElement & { __wksSigma?: any }) | null;
    const sigma = el?.__wksSigma;
    if (!sigma) return null;
    const nodeColours: string[] = [];
    sigma.getGraph().forEachNode((_n: string, a: { color: string }) => nodeColours.push(a.color));
    const swatches = [...document.querySelectorAll("[data-testid=graph-space-legend] span[aria-hidden]")]
      .map((s) => getComputedStyle(s as HTMLElement).backgroundColor);
    return { nodeColours, swatches };
  });
  expect(colours, "sigma hook present").not.toBeNull();
  expect(colours!.nodeColours.length).toBeGreaterThan(1);
  for (const c of colours!.nodeColours) {
    expect(c, `node colour must be renderer-parseable hex/rgb, got ${c}`).not.toMatch(/^hsl/);
  }
  // Convert rgb() to #rrggbb to compare the swatch with node attributes.
  const toHex = (rgb: string) => {
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(rgb);
    return m ? `#${[m[1], m[2], m[3]].map((v) => Number(v).toString(16).padStart(2, "0")).join("")}` : rgb;
  };
  const swatchHexes = colours!.swatches.map(toHex);
  expect(swatchHexes.length, "at least one named space swatch").toBeGreaterThan(0);
  for (const sw of swatchHexes) {
    expect(colours!.nodeColours, `swatch ${sw} has no node painted with it`).toContain(sw);
  }

  // Drag a non-centre node: it follows the pointer and does not navigate.
  const box = (await page.getByTestId("local-graph-canvas").first().boundingBox())!;
  const spots = await page.evaluate(() => {
    const el = document.querySelector("[data-testid=local-graph-canvas]") as (HTMLElement & { __wksSigma?: any }) | null;
    const sigma = el!.__wksSigma;
    const g = sigma.getGraph();
    const out: { id: string; x: number; y: number }[] = [];
    g.forEachNode((n: string, a: { x: number; y: number }) => {
      const v = sigma.graphToViewport({ x: a.x, y: a.y });
      out.push({ id: n, x: v.x, y: v.y });
    });
    return out;
  });
  const node = spots[1]!; // not the centre
  const urlBefore = page.url();
  await page.mouse.move(box.x + node.x, box.y + node.y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) {
    await page.mouse.move(box.x + node.x + i * 8, box.y + node.y + i * 5);
    await sleep(30);
  }
  await page.mouse.up();
  await sleep(400);
  const after = await page.evaluate((id: string) => {
    const el = document.querySelector("[data-testid=local-graph-canvas]") as (HTMLElement & { __wksSigma?: any }) | null;
    const sigma = el!.__wksSigma;
    const a = sigma.getGraph().getNodeAttributes(id) as { x: number; y: number };
    return sigma.graphToViewport({ x: a.x, y: a.y });
  }, node.id);
  const followError = Math.hypot(after.x - (node.x + 64), after.y - (node.y + 40));
  expect(followError, `the node follows the pointer (off by ${Math.round(followError)}px)`).toBeLessThan(25);
  expect(page.url(), "a drag must not navigate").toBe(urlBefore);

  // A plain click still opens the page.
  await page.mouse.click(box.x + after.x, box.y + after.y);
  await sleep(1200);
  expect(page.url(), "a click still navigates").not.toBe(urlBefore);
  void linkers;
});
