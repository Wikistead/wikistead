import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A drawing made in a nested macro's modal survives the save. The modal is a page-level overlay, so
// focus moving into it looks like leaving the slot island. If the island tore itself down then, Save
// would dispatch into a detached editor. The scene is changed with arrow keys (Excalidraw ignores
// synthetic drags), so the saved coordinate differs from the original.
const rect = (x: number) => JSON.stringify({
  type: "excalidraw", version: 2, source: "test",
  elements: [{
    id: "nested-modal-rect", type: "rectangle", x, y: 100, width: 120, height: 80, angle: 0,
    strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2,
    strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null,
    seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
  }],
  appState: { gridSize: null, viewBackgroundColor: "#ffffff" }, files: {},
});

const NESTED = "::::columns\n:::column\nintro\n\n```excalidraw\n" + rect(50) + "\n```\n:::\n:::column\nBBB\n:::\n::::\n";

// A second container after the columns, to check what a committed island above does to widgets below.
const TWO_CONTAINERS = NESTED + "\nplain paragraph\n\n::::tabs\n:::tab[One]\ntab body one\n:::\n:::tab[Two]\ntab body two\n:::\n::::\n";

// Read the element's x from the published body, since the CM surface is virtualized.
async function publishedX(page: import("@playwright/test").Page, id: string): Promise<number | null> {
  const md = await page.evaluate(async ({ api, id }) => {
    const H = { Authorization: "Bearer dev-token" };
    await fetch(`${api}/pages/${id}/publish`, { method: "POST", headers: H });
    const r = await fetch(`${api}/pages/${id}/published`, { headers: H });
    return r.ok ? (((await r.json()) as { publishedMd?: string })?.publishedMd ?? "") : "";
  }, { api: PAGE_API, id });
  const at = md.indexOf("nested-modal-rect");
  if (at < 0) return null;
  const m = /"x"\s*:\s*(-?\d+(?:\.\d+)?)/.exec(md.slice(Math.max(0, at - 400), at + 400));
  return m ? Number(m[1]) : null;
}

test("a scene edited in a nested macro's modal survives the save", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const id = await openScratch(page, `nested-modal-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(NESTED);
  await sleep(2000);
  expect(await publishedX(page, id), "the fixture was saved").toBe(50);

  // One click enters the slot island, then the nested macro's own ✎ opens the modal.
  const macro = page.locator("[data-pane=preview] [data-testid=macro-excalidraw]").first();
  await macro.click();
  await sleep(900);
  await expect(page.locator(".cm-lp-slot-edit-island"), "the click entered the island").toHaveCount(1);
  await page.getByTestId("macro-edit").first().click();
  await expect(page.locator(".wks-macro-modal .excalidraw")).toBeVisible({ timeout: 20000 });

  // The island stays alive while its modal is open.
  await expect(page.locator(".cm-lp-slot-edit-island"), "the island survives its own modal").toHaveCount(1);

  // Move the selection with the keyboard. Undo becoming enabled confirms the scene changed.
  const canvas = page.locator(".excalidraw canvas").first();
  const box = (await canvas.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await sleep(400);
  await page.keyboard.press("Control+a");
  await sleep(300);
  for (let i = 0; i < 10; i++) { await page.keyboard.press("ArrowRight"); await sleep(40); }
  await sleep(600);
  const undoEnabled = await page.evaluate(() => {
    const b = document.querySelector('.excalidraw [data-testid="button-undo"], .excalidraw button[aria-label*="Undo"]') as HTMLButtonElement | null;
    return b ? !b.disabled : null;
  });
  expect(undoEnabled, "the nudge changed the scene").toBe(true);

  await page.getByTestId("macro-modal-save").click();
  await sleep(800);
  // The island commits on leave, so step out before reading the document.
  await page.keyboard.press("Escape").catch(() => {});
  await page.mouse.click(8, 8);
  await sleep(1500);

  expect(await publishedX(page, id), "the drawing reached the canonical document").toBe(60);
});

// A committed island above must not break entry into a container below. Container widgets are reused
// across unrelated doc changes, so slot-open listeners resolve offsets at click time (posAtDOM). Offsets
// captured at build time go stale after a commit.
test("after a modal edit in one container, a click still enters the other", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `nested-modal-b-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content >> nth=0");
  await page.keyboard.insertText(TWO_CONTAINERS);
  await sleep(1500);

  // Enter the columns island, open the nested Excalidraw modal, change the scene and save.
  const macro = page.locator("[data-pane=preview] [data-testid=macro-excalidraw]").first();
  await macro.click();
  await sleep(900);
  await expect(page.locator(".cm-lp-slot-edit-island")).toHaveCount(1);
  await page.getByTestId("macro-edit").first().click();
  await expect(page.locator(".wks-macro-modal .excalidraw")).toBeVisible({ timeout: 20000 });
  const canvas = page.locator(".excalidraw canvas").first();
  const box = (await canvas.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await sleep(400);
  await page.keyboard.press("Control+a");
  await sleep(300);
  for (let i = 0; i < 6; i++) { await page.keyboard.press("ArrowRight"); await sleep(40); }
  await sleep(500);
  await page.getByTestId("macro-modal-save").click();
  await sleep(1000);

  // One click on the tabs panel opens the tabs island, although the commit above changed the document.
  await page.locator("[data-pane=preview] .cm-lp-tabs .cm-lp-tabpanel-active").first().click();
  await sleep(900);
  const inTabs = await page.evaluate(() =>
    Array.from(document.querySelectorAll(".cm-lp-slot-edit-island")).filter((i) => i.closest(".cm-lp-tabs")).length);
  expect(inTabs, "the tabs island opened after the modal edit above it").toBe(1);
});

// The same with a plain keyboard edit in the columns island.
test("after a keyboard edit in one container, a click still enters the other", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `nested-modal-c-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content >> nth=0");
  await page.keyboard.insertText(TWO_CONTAINERS);
  await sleep(1500);

  await page.locator("[data-pane=preview] .cm-lp-columns .cm-lp-column").first().click();
  await sleep(900);
  await expect(page.locator(".cm-lp-slot-edit-island")).toHaveCount(1);
  await page.keyboard.type("xx"); // the island's commit must change the doc
  await sleep(300);

  await page.locator("[data-pane=preview] .cm-lp-tabs .cm-lp-tabpanel-active").first().click();
  await sleep(900);
  const inTabs = await page.evaluate(() =>
    Array.from(document.querySelectorAll(".cm-lp-slot-edit-island")).filter((i) => i.closest(".cm-lp-tabs")).length);
  expect(inTabs, "the tabs island opened after the edit above it").toBe(1);
});
