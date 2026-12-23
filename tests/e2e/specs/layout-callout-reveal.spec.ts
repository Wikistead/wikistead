import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, enterHideMarks, setHideMarks } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// WYSIWYG is the hide-marks setting. It lives on the shared dev member, so reset it.
test.afterEach(async () => { await setHideMarks(false); });

// Container and reveal behaviour:
//  1. A revealed callout shows plain `:::` source with no panel skin on any line.
//  2. The tab × is a bordered chip the size of the column ×.
//  3. vim `o` (and A→Enter) on the island's bottom line adds a line inside the island.
//  4. The raw-entry pill (Ctrl+↵) exists only while the block is revealed.
//  5. The ✎ on a selected nested macro is visible and not clipped by the tab panel.

test("a revealed callout shows plain source with no panel skin", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "reveal-purity");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("intro\n\n:::warning[Careful]\nbody line\n:::\n\ntail\n");
  await sleep(600);
  // Caret out: the panel renders.
  await page.getByText("tail", { exact: true }).click();
  await sleep(300);
  await expect(page.locator("[data-pane=preview] .cm-lp-callout-panel")).toHaveCount(1);
  // Caret in: plain source, no skinned or mixed lines.
  await page.getByText("body line").click();
  await sleep(400);
  const state = await page.evaluate(() => {
    const lines = [...document.querySelectorAll("[data-pane=preview] .cm-line")];
    return {
      skinned: lines.filter((l) => /cm-lp-callout/.test(l.className)).length,
      mixed: lines.filter((l) => /cm-lp-callout/.test(l.className) && /cm-lp-macro-raw/.test(l.className)).length,
      rawLead: lines.some((l) => /cm-lp-macro-raw(\s|$)/.test(l.className)),
      rawFence: lines.some((l) => (l.textContent ?? "").includes(":::warning[Careful]")),
    };
  });
  expect(state.mixed, "no line has both panel skin and raw source").toBe(0);
  expect(state.skinned, "no panel skin at all while revealed").toBe(0);
  expect(state.rawLead, "the raw lead line (pill anchor) is present").toBe(true);
  expect(state.rawFence, "the raw fence text is visible").toBe(true);
});

// The pill shows for the whole reveal (any caret line), never on the rendered panel, and goes when the
// caret leaves the block.
test("the raw pill shows for the whole reveal, and only then", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "pill-gate");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("intro\n\n:::warning[Careful]\nbody line\n:::\n\ntail\n");
  await sleep(600);
  await page.getByText(/:::warning/).first().waitFor({ state: "hidden" }).catch(() => {});
  await page.getByText("body line").click(); // entry puts the caret on the body line
  await sleep(300);
  await page.mouse.move(30, 30);
  await sleep(300);
  const pill = page.locator(".cm-lp-macro-richui-raw");
  await expect(pill, "pill exists while revealed").toHaveCount(1);
  const onBody = await pill.evaluate((el) => getComputedStyle(el).opacity);
  expect(parseFloat(onBody), "caret on a body line → shown").toBeGreaterThan(0.5);
  await page.keyboard.press("ArrowUp"); // head line, still shown
  await sleep(300);
  const onHead = await pill.evaluate((el) => getComputedStyle(el).opacity);
  expect(parseFloat(onHead), "caret on the head line → shown").toBeGreaterThan(0.5);
  // Leaving the block ends the reveal and removes the pill.
  await page.getByText("tail", { exact: true }).click();
  await sleep(500);
  await expect(pill, "no pill once the reveal collapsed").toHaveCount(0);
});

test("the tab × matches the column × chip and the nested ✎ is visible", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tabx-corner");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(
    "intro\n\n::::tabs\n:::tab[One]\n```mermaid\nflowchart TD\n  A-->B\n```\n:::\n:::tab[Two]\ntwo\n:::\n::::\n\n::::columns\n:::column\nL\n:::\n:::column\nR\n:::\n::::\n\ntail\n",
  );
  await sleep(900);
  await page.getByText("tail", { exact: true }).click();
  await sleep(400);
  // Hover the tab and the column. The two × chips match in size and border.
  await page.locator(".cm-lp-tab").first().hover();
  await sleep(250);
  const tabX = await page.locator(".cm-lp-tab-remove").first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { w: r.width, h: r.height, border: cs.borderTopWidth };
  });
  await page.locator("[data-pane=preview] .cm-lp-column").first().hover();
  await sleep(250);
  const colX = await page.locator(".cm-lp-layout-item-remove").first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { w: r.width, h: r.height };
  });
  expect(tabX.border, "tab × is a bordered chip like the column ×").toBe("1px");
  expect(Math.abs(tabX.w - colX.w), "tab × width matches the column ×").toBeLessThanOrEqual(2);
  expect(Math.abs(tabX.h - colX.h), "tab × height matches the column ×").toBeLessThanOrEqual(2);
  // The nested ✎ floats above the slot's top edge and is not clipped by the tab chrome. Checked in
  // WYSIWYG, where it is a hover affordance (a click in Live enters the island).
  await enterHideMarks(page); // WYSIWYG = Live + hide marks
  await sleep(600);
  const slot = page.locator(".cm-lp-tabpanel-active [data-testid=macro-mermaid]").first();
  await slot.hover();
  await sleep(300);
  const pos = await page.evaluate(() => {
    const pen = document.querySelector("[data-testid=nested-macro-edit]");
    const slot = document.querySelector(".cm-lp-tabpanel-active [data-mac-pos]");
    if (!pen || !slot) return null;
    const r = pen.getBoundingClientRect();
    return {
      penTop: r.top,
      penHeight: r.height,
      slotTop: slot.getBoundingClientRect().top,
      opacity: parseFloat(getComputedStyle(pen).opacity),
      visible: r.width > 0 && r.height > 0,
    };
  });
  expect(pos, "pencil + slot found").not.toBeNull();
  expect(pos!.penTop, "the ✎ floats above the slot top").toBeLessThan(pos!.slotTop);
  expect(pos!.visible, "the ✎ has a real box (not clipped away)").toBe(true);
  expect(pos!.opacity, "the ✎ is visible while the nested macro is selected").toBeGreaterThan(0.9);
});

test("vim o / A→Enter on the island's bottom line adds a line inside the island", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "island-vim-o");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // The island body ends with a callout, whose raw/atom flip is the risky case.
  await page.keyboard.insertText("::::columns\n:::column\nlead\n\n:::warning[w]\ninner\n:::\n:::\n:::column\nR\n:::\n::::\n\ntail\n");
  await sleep(800);
  await page.getByText("tail", { exact: true }).click();
  await sleep(200);
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  // Open the island on the left column.
  await page.getByText("lead", { exact: true }).click();
  await sleep(700);
  const island = page.locator("[data-testid=slot-edit-island] .cm-content").first();
  await expect(island, "island open").toHaveCount(1);
  // vim: G to the bottom line, o opens a line inside the island.
  await page.keyboard.type("G");
  await sleep(250);
  await page.keyboard.type("o");
  await sleep(300);
  await page.keyboard.type("NEWLINE1");
  await sleep(300);
  await expect(island, "island survived o").toHaveCount(1);
  await expect(island).toContainText("NEWLINE1");
  // A → Enter on the new bottom line appends another.
  await page.keyboard.press("Escape"); // insert to normal, still inside the island
  await sleep(200);
  await expect(island, "island survived the insert→normal Escape").toHaveCount(1);
  await page.keyboard.type("A");
  await sleep(200);
  await page.keyboard.press("Enter");
  await page.keyboard.type("NEWLINE2");
  await sleep(300);
  await expect(island, "island survived A+Enter").toHaveCount(1);
  await expect(island).toContainText("NEWLINE2");
  // The commit lands in the outer doc.
  await page.getByText("tail", { exact: true }).click();
  await sleep(600);
  await expect(page.locator("[data-pane=preview] .cm-content").first()).toContainText("NEWLINE1");
  await expect(page.locator("[data-pane=preview] .cm-content").first()).toContainText("NEWLINE2");
});
