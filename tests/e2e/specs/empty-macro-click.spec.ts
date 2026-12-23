import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { openScratch, enterEdit, sleep } from "../helpers";

// Clicking an empty macro's placeholder keeps the block visible and leaves the document unchanged.
// Macros are discovered from the registry source, so new ones are covered automatically.
const MACRO_DIR = resolve(import.meta.dirname, "../../../apps/web/src/editor/macros");

function discoverMacros(): { kind: "fence" | "directive"; name: string }[] {
  const found = new Map<string, { kind: "fence" | "directive"; name: string }>();
  for (const file of readdirSync(MACRO_DIR).filter((f) => f.endsWith(".ts") && !f.includes(".test."))) {
    const src = readFileSync(join(MACRO_DIR, file), "utf8");
    // The window is generous because registry entries may have comment lines between `kind:` and the name.
    for (const m of src.matchAll(/kind:\s*"fence"[\s\S]{0,800}?\blang:\s*"([a-z0-9-]+)"/g)) found.set(`f:${m[1]}`, { kind: "fence", name: m[1]! });
    for (const m of src.matchAll(/kind:\s*"directive"[\s\S]{0,800}?\bname:\s*"([a-z0-9-]+)"/g)) found.set(`d:${m[1]}`, { kind: "directive", name: m[1]! });
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

test("clicking an empty macro placeholder keeps the macro visible", async ({ page }) => {
  test.setTimeout(300_000);
  const macros = discoverMacros();
  expect(macros.length, "the registry scan found macros").toBeGreaterThan(8);
  // embed-external is a canary for that window. `backlinks` has no registration to discover.
  expect(macros.map((m) => m.name), "the scan finds embed-external").toContain("embed-external");

  await openScratch(page, `empty-click-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");

  // One macro per round: a click may swap a placeholder for raw source and shift later indexes.
  const outcomes: string[] = [];
  for (const m of macros) {
    const md = m.kind === "fence" ? "# x\n\n```" + m.name + "\n```\n\ntail\n" : `# x\n\n:::${m.name}\n:::\n\ntail\n`;
    await page.evaluate((text) => {
      const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
      const view = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void } | undefined;
      if (!view) throw new Error("no editor view");
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 0 } });
    }, md);
    await sleep(500);
    const docOf = () => page.evaluate(() => {
      const el = document.querySelector("[data-pane=preview] .cm-content") as any;
      return (el?.cmView?.view ?? el?.cmTile?.view)?.state.doc.toString() as string;
    });
    const before = await docOf();

    // An always-empty body is normal for backlinks/children, so there is nothing to click.
    if (await page.getByTestId("macro-empty").count() === 0) { outcomes.push(`${m.name}: no placeholder (by design)`); continue; }

    await page.getByTestId("macro-empty").first().click();
    await sleep(400);

    // After the click either the placeholder stays (atom macros) or the raw source shows with its markers
    // (caret-in reveal macros). The fence line may carry pill text before the marker.
    const stillThere = await page.evaluate(() => {
      if (document.querySelector("[data-testid=macro-empty]")) return "placeholder";
      const rawLine = [...document.querySelectorAll("[data-pane=preview] .cm-line")]
        .some((l) => /(:::|```)/.test(l.textContent ?? "") && (l as HTMLElement).offsetHeight > 0);
      return rawLine ? "raw" : "GONE";
    });
    expect(stillThere, `${m.name}: clicking the empty placeholder left nothing visible`).not.toBe("GONE");
    outcomes.push(`${m.name}: ${stillThere}`);

    // The decoration layer is display-only.
    expect(await docOf(), `${m.name}: the document is byte-identical after the click`).toBe(before);
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(150);
  }
  console.log("outcomes:", outcomes.join(" | "));
  expect(outcomes.filter((o) => o.includes("placeholder") || o.includes("raw")).length).toBeGreaterThan(5);
  // The empty table keeps its placeholder instead of opening a zero-row editor.
  expect(outcomes, "the empty table keeps its placeholder").toContain("table: placeholder");
});

// Ctrl+Enter on an empty table must open a usable starter grid.
test("Ctrl+Enter on an empty table opens an editable grid", async ({ page }) => {
  test.setTimeout(120_000);
  await openScratch(page, `empty-table-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.evaluate(() => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as any;
    const view = el?.cmView?.view ?? el?.cmTile?.view;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "# t\n\n:::table\n:::\n" } });
  });
  await sleep(1000);
  await page.getByTestId("macro-empty").click(); // selects the atom
  await sleep(200);
  await page.keyboard.press("Control+Enter");
  await sleep(500);
  const editor = page.getByTestId("table-edit");
  await expect(editor, "the inline editor mounted").toBeVisible();
  const box = (await editor.boundingBox())!;
  expect(box.height, `the editor has a real height: ${Math.round(box.height)}px`).toBeGreaterThan(40);
  await expect(editor.locator("td, th"), "the grid has cells").not.toHaveCount(0);
});
