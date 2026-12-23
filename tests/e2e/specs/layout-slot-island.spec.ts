import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, enterHideMarks, setHideMarks } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// WYSIWYG is the hide-marks setting. It lives on the shared dev member, so reset it.
test.afterEach(async () => { await setHideMarks(false); });

// Layout containers (columns / tabs):
//  - one click anywhere in a column opens the slot island. Nested macros are not directly interactive
//    before that.
//  - clicking the active tab again opens an inline rename that round-trips `:::tab[new]`.
//  - the × chip has the same size and position in empty and non-empty columns.
//  - the tab × renders while a slot island is open.
//  - a mermaid inside a tab gets the top-level chrome inside the island.
//  - a top-level callout is editable in WYSIWYG (hover ✎ opens the callout editUI).

const CONTENT =
  "intro\n\n::::columns\n:::column\nlead\n\n:::warning[w]\ninner\n:::\n:::\n:::column\n:::\n::::\n\n::::tabs\n:::tab[One]\nlead line\n\n```mermaid\nflowchart TD\n  A-->B\n```\n:::\n:::tab[Two]\ntwo\n:::\n::::\n\ntail\n";

async function setUpPage(page: any) {
  await openScratch(page, "layout-7");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(CONTENT);
  await sleep(1000);
  await page.getByText("tail", { exact: true }).click();
  await sleep(400);
}

test("one click on a nested macro enters the slot island (no nested ring, no direct editUI)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await setUpPage(page);
  // Clicking the nested warning's body opens the column island instead of editing the warning.
  await page.locator("[data-pane=preview]").getByText("inner", { exact: true }).click();
  await sleep(700);
  await expect(page.locator("[data-testid=slot-edit-island]"), "the slot island opened").toHaveCount(1);
  await expect(page.locator(".cm-lp-nested-sel"), "no nested-macro ring").toHaveCount(0);
  await expect(page.locator(".cm-lp-callout-edit"), "no callout editUI opened directly").toHaveCount(0);
  // Inside the island the warning behaves as at top level: the caret reveals raw source and the pill.
  const island = page.locator("[data-testid=slot-edit-island]");
  await island.locator(".cm-content").getByText("inner", { exact: true }).click();
  await sleep(400);
  await expect(island.locator(".cm-lp-macro-richui-raw"), "top-level reveal affordance inside the island").toHaveCount(1);
});

test("re-clicking the active tab renames it inline (round-trips :::tab[new])", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await setUpPage(page);
  const active = page.locator(".cm-lp-tab-active").first();
  await expect(active).toHaveText("One");
  await active.click();
  await sleep(400);
  const input = page.getByTestId("tab-rename-input");
  await expect(input, "inline rename input opened").toHaveCount(1);
  await page.keyboard.type("Renamed");
  await page.keyboard.press("Enter");
  await sleep(800);
  await expect(page.locator(".cm-lp-tab").first()).toHaveText("Renamed");
  // The source carries :::tab[Renamed].
  await page.locator("[role=radiogroup] [role=radio]").nth(1).click(); // Source mode
  await sleep(500);
  const src = await page.locator("[data-pane=preview] .cm-content").first().innerText();
  expect(src).toContain(":::tab[Renamed]");
  expect(src).not.toContain(":::tab[One]");
});

test("the column × chip has the same offset in empty and non-empty columns", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await setUpPage(page);
  await page.locator("[data-pane=preview] .cm-lp-column").first().hover();
  await sleep(250);
  const geo = await page.evaluate(() => {
    const cols = [...document.querySelectorAll("[data-pane=preview] .cm-lp-column")];
    return cols.map((c) => {
      const x = c.querySelector(".cm-lp-layout-item-remove")!;
      const cr = c.getBoundingClientRect();
      const xr = x.getBoundingClientRect();
      const glyph = getComputedStyle(x, "::before").fontSize;
      return { dTop: Math.round(xr.top - cr.top), h: Math.round(xr.height), glyph: parseFloat(glyph), empty: c.classList.contains("cm-lp-column-empty") };
    });
  });
  expect(geo.length).toBe(2);
  expect(Math.abs(geo[0]!.dTop - geo[1]!.dTop), "× offset identical for empty and non-empty columns").toBeLessThanOrEqual(1);
  for (const g of geo) expect(g.glyph, "the glyph fills the chip").toBeGreaterThan(g.h * 0.8);
});

test("the tab × still renders while a slot island is open", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await setUpPage(page);
  await page.getByText("lead line").click(); // opens the tab's island
  await sleep(700);
  await expect(page.locator("[data-testid=slot-edit-island]")).toHaveCount(1);
  await expect(page.locator(".cm-lp-tab-remove"), "tab × chips render with the island open").toHaveCount(2);
});

test("a mermaid inside the island has the top-level ✎ and align controls and ✎ opens the editUI", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await setUpPage(page);
  await page.getByText("lead line").click();
  await sleep(700);
  const island = page.locator("[data-testid=slot-edit-island]");
  const merm = island.locator("[data-testid=macro-mermaid]").first();
  await expect(merm, "mermaid renders as a widget inside the island").toHaveCount(1);
  await merm.hover();
  await sleep(300);
  const chrome = await page.evaluate(() => {
    const isl = document.querySelector("[data-testid=slot-edit-island]");
    const w = isl?.querySelector(".cm-lp-macro-wrap");
    const edit = w?.querySelector("[data-testid=macro-edit]");
    return { edit: !!edit, opacity: edit ? getComputedStyle(edit).opacity : null, align: !!w?.querySelector(".cm-lp-align-seg") };
  });
  expect(chrome.edit, "the ✎ exists (same as top-level)").toBe(true);
  expect(parseFloat(chrome.opacity ?? "0"), "✎ shown on hover").toBeGreaterThan(0.5);
  expect(chrome.align, "the align segment exists (same as top-level)").toBe(true);
  // ✎ opens the same editUI inside the island and the island stays open.
  const bb = (await island.locator("[data-testid=macro-edit]").first().boundingBox())!;
  await page.mouse.click(bb.x + bb.width / 2, bb.y + bb.height / 2);
  await sleep(800);
  await expect(page.locator("[data-testid=mermaid-edit-src]"), "the mermaid editUI opened").toHaveCount(1);
  await expect(page.locator("[data-testid=editui-done]"), "the editUI has a Done button").toHaveCount(1);
  await expect(island, "the island stayed open under the editUI").toHaveCount(1);
});

test("a top-level callout is editable in WYSIWYG (hover ✎ → the callout editUI)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "wys-callout-edit");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("intro\n\n:::warning[Careful]\nbody line\n:::\n\ntail\n");
  await sleep(700);
  await page.getByText("tail", { exact: true }).click();
  await sleep(300);
  await enterHideMarks(page); // WYSIWYG = Live + hide marks
  await sleep(600);
  const panel = page.locator("[data-pane=preview] .cm-lp-callout-panel").first();
  await expect(panel, "the panel renders in WYSIWYG").toHaveCount(1);
  await panel.hover();
  await sleep(300);
  const chip = page.getByTestId("callout-panel-edit");
  await expect(chip).toHaveCount(1);
  const op = await chip.evaluate((el) => getComputedStyle(el).opacity);
  expect(parseFloat(op), "the ✎ chip shows on panel hover").toBeGreaterThan(0.5);
  await chip.click();
  await sleep(700);
  await expect(page.locator(".cm-lp-callout-edit"), "the callout editUI opened").toHaveCount(1);
});

// ---- Island chrome boundaries and tab rename with an island open ----
// - The outer container stays hovered/selected while an island is open, so reveal rules must not light
//   every chrome inside it: text hover shows no chrome, figure hover does.
// - With the island open, re-clicking the active tab commits the island and opens the rename on the
//   rebuilt widget (mounted by container offset and index).

test("island mermaid chrome shows on figure hover only (no leak from island text)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await setUpPage(page);
  await page.locator("[data-pane=preview]").getByText("lead line").click();
  await sleep(700);
  const island = page.locator("[data-testid=slot-edit-island]");
  await expect(island).toHaveCount(1);
  // Hovering a non-mermaid line keeps the mermaid ✎ hidden and pointer-inert.
  await island.locator(".cm-content").getByText("lead line").hover();
  await sleep(300);
  const edit = island.locator("[data-testid=macro-edit]").first();
  expect(parseFloat(await edit.evaluate((el) => getComputedStyle(el).opacity)), "chrome hidden on text hover").toBeLessThan(0.1);
  const rowPE = await island.locator(".cm-lp-macro-btnrow").first().evaluate((el) => getComputedStyle(el).pointerEvents);
  expect(rowPE, "the -1.5em btnrow must not steal the line's hover").toBe("none");
  // Hovering the figure reveals the chrome.
  await island.locator("[data-testid=macro-mermaid]").first().hover();
  await sleep(300);
  expect(parseFloat(await edit.evaluate((el) => getComputedStyle(el).opacity)), "chrome shows on figure hover").toBeGreaterThan(0.5);
});

test("a callout's -1.5em ✎ inside an island doesn't leak on unrelated text hover", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await setUpPage(page);
  // First column holds "lead" and a nested warning.
  await page.locator("[data-pane=preview]").getByText("lead", { exact: true }).click();
  await sleep(700);
  const island = page.locator("[data-testid=slot-edit-island]");
  await expect(island).toHaveCount(1);
  await island.locator(".cm-content").getByText("lead", { exact: true }).hover();
  await sleep(300);
  const chips = island.locator(".cm-lp-callout-panel-edit, [data-testid=macro-edit]");
  const n = await chips.count();
  for (let i = 0; i < n; i++) {
    const op = parseFloat(await chips.nth(i).evaluate((el) => getComputedStyle(el).opacity));
    expect(op, `chrome ${i} stays hidden hovering unrelated island text`).toBeLessThan(0.1);
  }
});

test("active-tab re-click with the island open commits it and opens the rename", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await setUpPage(page);
  await page.locator("[data-pane=preview]").getByText("lead line").click();
  await sleep(700);
  const island = page.locator("[data-testid=slot-edit-island]");
  await expect(island).toHaveCount(1);
  await island.locator(".cm-content").getByText("lead line").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" EDITED");
  await sleep(300);
  await page.locator(".cm-lp-tab-active").first().click();
  await sleep(600);
  await expect(island, "the island committed and closed").toHaveCount(0);
  const input = page.getByTestId("tab-rename-input");
  await expect(input, "the rename mounted on the rebuilt widget").toHaveCount(1);
  await page.keyboard.type("NewName");
  await page.keyboard.press("Enter");
  await sleep(800);
  await expect(page.locator(".cm-lp-tab").first()).toHaveText("NewName");
  await page.locator("[role=radiogroup] [role=radio]").nth(1).click(); // Source mode
  await sleep(500);
  const src = await page.locator("[data-pane=preview] .cm-content").first().innerText();
  expect(src, "the island edit committed before the rename").toContain("lead line EDITED");
  expect(src, "the rename round-trips the fence head").toContain(":::tab[NewName]");
});

// ---- Island pill visibility and island layout stability ----
// - The island's Ctrl+↵ pill follows the reveal and stays inside the island.
// - No stray colon renders in the island, and its scroll state stays stable while the caret
//   approaches the callout from below.

test("the island pill follows the macro's reveal and stays inside the island", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await setUpPage(page);
  await page.locator("[data-pane=preview]").getByText("lead", { exact: true }).click();
  await sleep(700);
  const island = page.locator("[data-testid=slot-edit-island]");
  await expect(island).toHaveCount(1);
  // Panel-click entry: the caret parks on the warning's head line, raw source reveals, the pill mounts.
  await island.locator(".cm-content").getByText("inner", { exact: true }).click();
  await sleep(500);
  const pill = island.locator(".cm-lp-macro-richui-raw").first();
  await expect(pill).toBeAttached();
  // A revealed macro shows its hint with the mouse away. This island's reveal must not light anything
  // in the outer document.
  await page.mouse.move(10, 10);
  await sleep(300);
  expect(parseFloat(await pill.evaluate((el) => getComputedStyle(el).opacity)), "revealed ⇒ the hint shows, mouse or not").toBeGreaterThan(0.5);
  const outerPillOpacity = await page.evaluate(() => {
    const p = [...document.querySelectorAll("[data-pane=preview] .cm-lp-macro-richui-raw")]
      .find((el) => !el.closest("[data-testid=slot-edit-island]")) as HTMLElement | undefined;
    return p ? parseFloat(getComputedStyle(p).opacity) : 0;
  });
  expect(outerPillOpacity, "the outer document's pill stays hidden").toBeLessThan(0.1);
  // Hovering the revealed raw line keeps it lit.
  await island.locator(".cm-content").getByText("inner", { exact: true }).hover();
  await sleep(300);
  expect(parseFloat(await pill.evaluate((el) => getComputedStyle(el).opacity)), "own-zone hover keeps it lit").toBeGreaterThan(0.5);
  // Hovering unrelated island text leaves it lit, because the reveal decides.
  await island.locator(".cm-content").getByText("lead", { exact: true }).hover();
  await sleep(300);
  expect(parseFloat(await pill.evaluate((el) => getComputedStyle(el).opacity)), "still governed by the reveal").toBeGreaterThan(0.5);
});

test("no island chrome lights from hovering neutral island text", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await setUpPage(page);
  await page.locator("[data-pane=preview]").getByText("lead line").click();
  await sleep(700);
  const island = page.locator("[data-testid=slot-edit-island]");
  await expect(island).toHaveCount(1);
  await island.locator(".cm-content").getByText("lead line").hover();
  await sleep(300);
  const CHROME = ".cm-lp-macro-edit, .cm-lp-macro-align, .cm-lp-macro-richui-raw, .cm-lp-callout-panel-edit";
  const ops = await island.locator(CHROME).evaluateAll((els) => els.map((el) => ({ c: el.className.slice(0, 60), op: getComputedStyle(el).opacity })));
  for (const { c, op } of ops) expect(parseFloat(op), `chrome [${c}] hidden on neutral hover`).toBeLessThan(0.1);
});

test("approaching from below shows no isolated colon in the island and keeps scroll state stable", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await setUpPage(page);
  await page.locator("[data-pane=preview]").getByText("lead", { exact: true }).click();
  await sleep(700);
  const island = page.locator("[data-testid=slot-edit-island]");
  await expect(island).toHaveCount(1);
  // The raw reveal shows full fences only, never a stray ":" or "::".
  await island.locator(".cm-content").getByText("inner", { exact: true }).click();
  await sleep(500);
  const lines = await island.locator(".cm-line").evaluateAll((els) => els.map((el) => el.textContent ?? ""));
  for (const t of lines.filter((t) => t.includes(":"))) {
    expect(t, `colon line is a full fence: "${t}"`).toMatch(/:{3,}/);
  }
  // Walk the caret up from the bottom. The island's overflow state must not flip.
  await island.locator(".cm-content").getByText("lead", { exact: true }).click();
  await sleep(300);
  await page.keyboard.press("Control+End");
  await sleep(200);
  const states: boolean[] = [];
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("ArrowUp");
    await sleep(120);
    states.push(await island.locator(".cm-scroller").first().evaluate((el) => el.scrollHeight > el.clientHeight));
  }
  expect(new Set(states).size, "overflow state never flips during the walk").toBeLessThanOrEqual(1);
});

// ---- Island chrome matches top-level chrome ----
// The same macro at top level and inside a slot island has the same chrome signature: class,
// computed position and per-state opacity.

test("the raw pill's signature is identical at top level and inside an island", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "chrome-unify");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::warning[w]\ntopinner\n:::\n\n::::columns\n:::column\nlead\n\n:::warning[w]\ninner\n:::\nbelow\n:::\n:::column\na\n:::\n::::\n\ntail\n");
  await sleep(800);
  await page.getByText("tail", { exact: true }).click();
  await sleep(300);

  const sig = (scopeSel: string | null) =>
    page.evaluate((sel) => {
      const scope = sel ? document.querySelector(sel) : document.querySelector("[data-pane=preview]");
      const pill = scope?.querySelector(".cm-lp-macro-richui-raw");
      if (!pill) return null;
      const cs = getComputedStyle(pill);
      const line = pill.closest(".cm-line")!;
      const pr = pill.getBoundingClientRect(), lr = line.getBoundingClientRect();
      return { cls: pill.className, top: cs.top, left: cs.left, op: cs.opacity,
        relTop: Math.round(pr.top - lr.top), relLeft: Math.round(pr.left - lr.left) };
    }, scopeSel);

  // Top level: a panel click parks the caret on the body line (pill hidden), ArrowUp to the head (lit).
  await page.locator("[data-pane=preview] .cm-lp-callout-panel").first().click();
  await sleep(400);
  await page.mouse.move(10, 10); await sleep(250);
  const topEntry = await sig(null);
  await page.keyboard.press("ArrowUp"); await sleep(300);
  const topHead = await sig(null);

  // Island: the same sequence on the nested warning.
  await page.getByText("tail", { exact: true }).click(); await sleep(300);
  await page.locator("[data-pane=preview]").getByText("lead", { exact: true }).click();
  await sleep(700);
  const ISL = "[data-testid=slot-edit-island]";
  await expect(page.locator(ISL)).toHaveCount(1);
  await page.locator(`${ISL} .cm-lp-callout-panel`).first().click();
  await sleep(400);
  await page.mouse.move(10, 10); await sleep(250);
  const islEntry = await sig(ISL);
  await page.keyboard.press("ArrowUp"); await sleep(300);
  const islHead = await sig(ISL);

  expect(topEntry, "top after-entry signature exists").toBeTruthy();
  expect(islEntry, "island after-entry signature exists").toBeTruthy();
  expect(islEntry, "after-entry: island === top").toEqual(topEntry);
  expect(islHead, "head-caret: island === top").toEqual(topHead);
  // Entry already reveals the macro, so the pill is lit on both surfaces. Absolute values are checked
  // so two equally wrong signatures cannot match.
  expect(parseFloat(topEntry!.op), "entry reveals the macro, so the hint is already shown").toBeGreaterThan(0.5);
  expect(parseFloat(topHead!.op), "the head caret keeps it shown").toBeGreaterThan(0.5);
  expect(topHead!.relTop, "the shared -1.5em float position").toBeLessThan(0);
});
