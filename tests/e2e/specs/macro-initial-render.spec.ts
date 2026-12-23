import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Blocks below a heavy macro render on first load without a click. A huge single-line fence exhausts the
// initial parse budget, and the parser's progress updates change neither doc nor selection, so the
// livePreview field rebuilds when the syntax tree object changes.
function heavyExcalidrawFence(): string {
  const elements = Array.from({ length: 40 }, (_, i) => ({
    type: "ellipse", id: `e${i}`, x: i * 15, y: i * 10, width: 120, height: 80, angle: 0,
    strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2,
    roughness: 1, opacity: 100, seed: i + 1, version: 1, versionNonce: i + 2, isDeleted: false,
    groupIds: [], frameId: null, boundElements: null, updated: 1, link: null, locked: false,
  }));
  return "```excalidraw\n" + JSON.stringify({ type: "excalidraw", version: 2, elements, appState: {} }) + "\n```";
}

test("macros below a heavy macro render on initial load without a click", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const id = await openScratch(page, "macro-initial-render");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  const doc = [
    ":::warning\nwarn TOP\n:::", "", "text para", "", heavyExcalidrawFence(), "",
    "text after", "", ":::info\ninfo AFTER-EXCALIDRAW\n:::", "",
    "```mermaid\ngraph TD; X-->Y;\n```", "", ":::tip\ntip LAST\n:::",
  ].join("\n");
  await page.keyboard.insertText(doc + "\n");
  await sleep(1200);
  await page.getByTestId("publish-page").click();
  await sleep(1200);

  // Fresh load of the edit surface, with no clicks into the content after this.
  await page.goto(`/p/${id}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await enterEdit(page);
  await sleep(3000); // let the async parse progress, since decorations rebuild as it grows

  // Callouts near the viewport render as panels.
  const panels = page.locator("[data-pane=preview] .cm-lp-callout-panel");
  expect(await panels.count()).toBeGreaterThan(0);
  await expect(panels.first()).toBeVisible();
  // The macro after the heavy fence renders too, possibly after a scroll.
  await page.evaluate(() => { const sc = document.querySelector(".cm-scroller") as HTMLElement; sc.scrollTop = sc.scrollHeight; });
  await sleep(1200);
  const infoPanel = page.locator("[data-pane=preview] .cm-lp-callout-panel", { hasText: "info AFTER-EXCALIDRAW" });
  await expect(infoPanel).toBeVisible(); // rendered as a panel
  const raw = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(raw).not.toContain(":::info"); // no plain-text leftovers past the parse frontier
});
