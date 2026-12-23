import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, enterHideMarks, setHideMarks, enterReading } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// WYSIWYG is the hide-marks setting. It lives on the shared dev member, so reset it.
test.afterEach(async () => { await setHideMarks(false); });

// Nested-layout behaviour:
//  - With a columns/tabs container selected, only its own chrome reveals. The nested warning's ✎ stays
//    hidden.
//  - The island's vim fat cursor never paints hidden source: its glyph is transparent, as at top level.
//  - The tab's right ×-slot padding exists only while the × renders. Reading has symmetric padding.
//  - Enter, exit and re-enter round-trip, and a normal-mode Escape commits the island's pending edit.

test("an atom-selected container reveals its own chrome only (nested ✎ stays hidden)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "layout-12a");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("intro\n\n::::columns\n:::column\nlead\n\n:::warning[w]\ninner\n:::\n:::\n:::column\n:::\n::::\n\ntail\n");
  await sleep(900);
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  // In WYSIWYG the nested hover-✎ buttons exist in the DOM, so a descendant reveal rule would light them.
  await enterHideMarks(page); // WYSIWYG = Live + hide marks
  await sleep(600);
  // Park below, then press `k` until the container atom is selected (bounded).
  await page.getByText("tail", { exact: true }).click();
  await sleep(300);
  const selWrap = page.locator(".cm-lp-macro-wrap.cm-lp-atom-sel");
  for (let i = 0; i < 4 && (await selWrap.count()) === 0; i++) {
    await page.keyboard.press("k");
    await sleep(400);
  }
  await expect(selWrap, "the container atom is selected").toHaveCount(1);
  // The nested warning's chrome stays hidden while the container is selected.
  const nestedEdits = selWrap.locator("[data-mac-pos] .cm-lp-nested-macro-edit-hover");
  const nestedCount = await nestedEdits.count();
  expect(nestedCount, "the nested warning renders its (hidden) hover-✎").toBeGreaterThan(0);
  for (let i = 0; i < nestedCount; i++) {
    const op = await nestedEdits.nth(i).evaluate((el) => getComputedStyle(el).opacity);
    expect(op, "nested ✎ chrome stays hidden while the container is selected").toBe("0");
  }
  // The container's own chrome still reveals.
  const ownEdit = selWrap.locator("> .cm-lp-macro-btnrow .cm-lp-macro-edit").first();
  if (await ownEdit.count()) {
    expect(await ownEdit.evaluate((el) => getComputedStyle(el).opacity), "own chrome reveals on atom-sel").toBe("1");
  }
});

test("the island vim fat cursor is transparent on an atom as at top level (no source-char leak)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "layout-12b");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::tabs\n:::tab[One]\nlead\n\n```mermaid\nflowchart TD\n  A-->B\n```\nbelow\n:::\n:::tab[Two]\ntwo\n:::\n::::\n\nmid\n\n```mermaid\nflowchart TD\n  C-->D\n```\ntail\n");
  await sleep(900);
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await enterHideMarks(page); // WYSIWYG = Live + hide marks (no caret-in reveal)
  await sleep(600);
  // Top level: caret onto the mermaid atom gives the guard class and a transparent glyph.
  await page.getByText("tail", { exact: true }).click();
  await sleep(300);
  await page.keyboard.press("k");
  await sleep(400);
  const outerColor = await page.evaluate(() => {
    const fc = document.querySelector("[data-pane=preview] .cm-fat-cursor");
    return fc ? getComputedStyle(fc).color : "no-fat-cursor";
  });
  expect(outerColor, "top-level fat cursor glyph is transparent on an atom").toBe("rgba(0, 0, 0, 0)");
  // Island: enter tab One, caret onto the nested mermaid atom, same transparency.
  await page.locator("[data-pane=preview]").getByText("lead", { exact: true }).click();
  await sleep(800);
  const island = page.locator("[data-testid=slot-edit-island]");
  await expect(island).toHaveCount(1);
  await island.locator(".cm-content").getByText("below", { exact: true }).click();
  await sleep(300);
  await page.keyboard.press("k");
  await sleep(400);
  const inner = await page.evaluate(() => {
    const isl = document.querySelector("[data-testid=slot-edit-island]");
    const fc = isl?.querySelector(".cm-fat-cursor");
    return {
      color: fc ? getComputedStyle(fc).color : "no-fat-cursor",
      guard: !!isl?.querySelector(".cm-editor")?.className.includes("cm-wys-blank-fatcursor"),
    };
  });
  expect(inner.guard, "the caret-guard class reaches the island editor").toBe(true);
  expect(inner.color, "island fat cursor glyph is transparent (no hidden source char)").toBe("rgba(0, 0, 0, 0)");
});

test("tab right padding holds the ×-slot only while × renders, and Reading is symmetric", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "layout-12c");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::tabs\n:::tab[Alpha]\na\n:::\n:::tab[Beta]\nb\n:::\n::::\n\nbot\n");
  await sleep(800);
  await page.getByText("bot", { exact: true }).click();
  await sleep(300);
  const tabSel = "[data-pane=preview] .cm-lp-tab";
  const edit = await page.locator(tabSel).first().evaluate((el) => ({
    hasX: !!el.querySelector(".cm-lp-tab-remove"),
    pl: parseFloat(getComputedStyle(el).paddingLeft),
    pr: parseFloat(getComputedStyle(el).paddingRight),
  }));
  expect(edit.hasX, "edit-surface tab renders its ×").toBe(true);
  expect(edit.pr, "edit-surface tab reserves the ×-slot on the right").toBeGreaterThan(edit.pl);
  await enterReading(page); // reading is view mode (publish, then view)
  await sleep(500);
  // Reading reuses the edit DOM, so the × span is still present. It must be hidden and the padding
  // symmetric.
  const read = await page.locator(tabSel).first().evaluate((el) => ({
    xDisplayed: Array.from(el.querySelectorAll(".cm-lp-tab-remove")).some((x) => getComputedStyle(x).display !== "none"),
    pl: parseFloat(getComputedStyle(el).paddingLeft),
    pr: parseFloat(getComputedStyle(el).paddingRight),
  }));
  expect(read.xDisplayed, "Reading never displays the ×").toBe(false);
  expect(Math.abs(read.pr - read.pl), `Reading tab padding is symmetric (pl=${read.pl} pr=${read.pr})`).toBeLessThanOrEqual(0.5);
});

test("island enter, exit and re-enter round-trips and Escape commits the pending edit", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "layout-12d");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::columns\n:::column\nalpha\n:::\n:::column\nbeta\n:::\n:::\n\ntail\n");
  await sleep(800);
  const island = page.locator("[data-testid=slot-edit-island]");
  // Cycle 1: enter, edit, exit via normal-mode Escape. The edit is committed.
  await page.locator("[data-pane=preview]").getByText("alpha", { exact: true }).click();
  await sleep(700);
  await expect(island, "cycle 1: island mounts").toHaveCount(1);
  await island.locator(".cm-content").click();
  await page.keyboard.press("End");
  await page.keyboard.type("ZQX", { delay: 15 });
  await sleep(200);
  await page.keyboard.press("Escape");
  await sleep(700);
  await expect(island, "Escape exits the island").toHaveCount(0);
  await expect(page.locator("[data-pane=preview]").getByText("alphaZQX", { exact: true }), "the Escape exit committed the edit").toHaveCount(1);
  // Cycle 2: re-enter the same slot. The island mounts again and takes focus.
  await page.locator("[data-pane=preview]").getByText("alphaZQX", { exact: true }).click();
  await sleep(700);
  await expect(island, "cycle 2: re-entry mounts the island again").toHaveCount(1);
  const focused = await page.evaluate(() => {
    const isl = document.querySelector("[data-testid=slot-edit-island]");
    return !!isl && isl.contains(document.activeElement);
  });
  expect(focused, "cycle 2: the re-entered island has focus").toBe(true);
  // Cycle 3: exit by clicking at top level, then re-enter.
  await page.locator("[data-pane=preview]").getByText("tail", { exact: true }).click();
  await sleep(600);
  await expect(island, "click-out exits the island").toHaveCount(0);
  await page.locator("[data-pane=preview]").getByText("alphaZQX", { exact: true }).click();
  await sleep(700);
  await expect(island, "cycle 3: re-entry after click-out exit").toHaveCount(1);
});

// Entering a macro in Live reveals its raw source, which removes it from livePreview's block list, so
// the fat-cursor guard must not depend on that list or the cursor paints the fence's `:`. Fence syntax
// is never painted, hidden or revealed.
const TABS_WITH_CALLOUT =
  "::::tabs\n:::tab[One]\nlead\n\n:::warning[Careful]\nbody text\n:::\n\nbelow\n:::\n:::tab[Two]\ntwo\n:::\n::::\n\nmid\n";

async function vimLive(page: import("@playwright/test").Page, name: string, doc: string, modeIndex: number) { // modeIndex 0 = Live
  await openScratch(page, name);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(doc);
  await sleep(900);
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.locator("[role=radiogroup] [role=radio]").nth(modeIndex).click();
  await sleep(700);
}
const glyph = (page: import("@playwright/test").Page, scope: string) =>
  page.evaluate((sel) => {
    const root = sel ? document.querySelector(sel) : document;
    const fc = root?.querySelector(".cm-fat-cursor") as HTMLElement | null;
    return fc ? { color: getComputedStyle(fc).color, txt: (fc.textContent ?? "").slice(0, 2) } : null;
  }, scope);

// No WYSIWYG variant: with hide-marks on, vim brings the marks back (plain Live).
for (const [label, modeIndex] of [["Live", 0]] as const) {
  test(`(${label}) the block cursor never paints a fence character — top level`, async ({ browser }) => {
    const page = await (await newContext(browser)).newPage();
    await vimLive(page, `fence-glyph-top-${label}`, "top\n\n:::warning[Careful]\nbody text\n:::\n\nbelow\n", modeIndex);
    await page.getByText("below", { exact: true }).click();
    await sleep(400);
    await page.keyboard.press("k"); // onto the blank line
    await sleep(300);
    await page.keyboard.press("k"); // onto the callout's fence
    await sleep(500);
    const g = await glyph(page, "[data-pane=preview]");
    expect(g, "a fat cursor is showing").not.toBeNull();
    expect(g!.txt, "the cursor is on the fence").toBe(":");
    expect(g!.color, "the glyph is transparent").toBe("rgba(0, 0, 0, 0)");
  });

  test(`(${label}) the block cursor never paints a fence char in or after the slot island`, async ({ browser }) => {
    const page = await (await newContext(browser)).newPage();
    await vimLive(page, `fence-glyph-island-${label}`, TABS_WITH_CALLOUT, modeIndex);
    await page.locator("[data-pane=preview]").getByText("lead", { exact: true }).click();
    await sleep(900);
    const island = page.locator("[data-testid=slot-edit-island]");
    await expect(island, "the island opened").toHaveCount(1);
    await island.locator(".cm-content").getByText("below", { exact: true }).click();
    await sleep(300);
    await page.keyboard.press("k");
    await sleep(300);
    await page.keyboard.press("k"); // onto the nested callout's fence
    await sleep(500);
    const inner = await glyph(page, "[data-testid=slot-edit-island]");
    expect(inner, "the island has a fat cursor").not.toBeNull();
    expect(inner!.txt, "the cursor is on the nested fence").toBe(":");
    expect(inner!.color, "the island's glyph is transparent too").toBe("rgba(0, 0, 0, 0)");

    // Click the tabs container to leave the island.
    const tabs = page.locator("[data-pane=preview] [data-testid=macro-tabs], [data-pane=preview] .cm-lp-tabs").first();
    await tabs.click({ position: { x: 4, y: 4 } });
    await sleep(700);
    const after = await glyph(page, "[data-pane=preview]");
    if (after) expect(after.color, "the remaining cursor does not paint a fence").toBe("rgba(0, 0, 0, 0)");
  });
}
