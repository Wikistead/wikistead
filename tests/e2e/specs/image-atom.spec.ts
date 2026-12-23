import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A standalone image is an atom (click selects, hover buttons, alignment), and the excalidraw button row
// (✎ with Ctrl+↵ hint and align) does not overlap. The wks-attachment id is made up: the <img> does not
// load, but the wrap and buttons still render.

test("a standalone image is an atom that selects on click and shows buttons on hover", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1000, height: 700 } })).newPage();
  await openScratch(page, "img-atom");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n![alt](wks-attachment:fake-id)\nbot\n");
  await sleep(400);

  const wrap = page.locator("[data-pane=preview] .cm-lp-image-wrap").first();
  await expect(page.getByTestId("macro-image").first()).toBeVisible();
  await expect(wrap).toHaveClass(/cm-lp-align-center/); // centered by default

  // (1) A click selects the atom (ring) and does not reveal raw.
  await page.getByTestId("macro-image").first().click();
  await sleep(150);
  await expect(page.locator("[data-pane=preview] .cm-lp-image-wrap.cm-lp-atom-sel")).toHaveCount(1);
  await expect(page.getByTestId("macro-image").first()).toBeVisible(); // still rendered (not raw)
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).not.toContain("wks-attachment");

  // (2) Hover shows the ✎ pill and align toggle without overlap.
  await wrap.hover();
  await sleep(120);
  const edit = wrap.getByTestId("macro-edit").first();
  const align = wrap.getByTestId("macro-align").first();
  const eb = (await edit.boundingBox())!;
  const ab = (await align.boundingBox())!;
  expect(ab.x, "align is fully right of the ✎ (no overlap)").toBeGreaterThanOrEqual(eb.x + eb.width - 1);

  // (3) The left button sets the wrap class and `?align=` in the source.
  await wrap.getByTestId("macro-align-left").click({ force: true });
  await sleep(200);
  await expect(page.locator("[data-pane=preview] .cm-lp-image-wrap")).toHaveClass(/cm-lp-align-left/);
  // Reveal to check the source kept the alignment.
  await page.getByTestId("macro-image").first().click();
  await page.keyboard.press("Control+Enter");
  await sleep(200);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("wks-attachment:fake-id?align=left");
});

test("right-click offers alignment on a standalone image, and an inline image is not an atom", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "img-ctx");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // Line 1 is a standalone image, line 2 is text with an inline image.
  await page.keyboard.insertText("![a](wks-attachment:fake-id)\nsee ![b](wks-attachment:fake-id) here\nbot\n");
  await sleep(400);

  // One atom wrap. The inline image is a plain widget.
  await expect(page.locator("[data-pane=preview] .cm-lp-image-wrap")).toHaveCount(1);

  // Right-click the standalone image and choose left from the alignment menu.
  await page.getByTestId("macro-image").first().click({ button: "right" });
  await expect(page.getByTestId("ctx-item-align-left")).toBeVisible();
  await page.getByTestId("ctx-item-align-left").click();
  await sleep(200);
  await expect(page.locator("[data-pane=preview] .cm-lp-image-wrap")).toHaveClass(/cm-lp-align-left/);
});

// excalidraw's ✎ has the Ctrl+↵ hint, which makes it wider. The align toggle stays to its right.
test("excalidraw ✎ (with Ctrl+↵ hint) and the align toggle do not overlap", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1100, height: 720 } })).newPage();
  await openScratch(page, "excal-btnrow");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText('top\n```excalidraw\n{"type":"excalidraw","elements":[],"appState":{}}\n```\nbot\n');
  await sleep(1200);
  const wrap = page.locator("[data-pane=preview] .cm-lp-macro-wrap:has([data-testid=macro-excalidraw])").first();
  await page.getByTestId("macro-excalidraw").first().hover();
  await sleep(200);
  const edit = wrap.locator("> .cm-lp-macro-btnrow [data-testid=macro-edit]").first();
  const align = wrap.locator("> .cm-lp-macro-btnrow [data-testid=macro-align]").first();
  const eb = (await edit.boundingBox())!;
  const ab = (await align.boundingBox())!;
  // The ✎ ends before the align toggle begins.
  expect(ab.x).toBeGreaterThanOrEqual(eb.x + eb.width - 1);
});
