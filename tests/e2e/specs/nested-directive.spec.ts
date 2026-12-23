import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A nested `::::tabs > :::tab > ::::columns > :::column` must not let the inner close end the parent
// tabs early (lezer matches colon runs with `>=`), so the tabs widget takes its range from the directive
// resolver. Checks widget structure, since text checks also pass when a tab leaks out as plain text.
test("nested tabs>columns builds a widget with both tabs and both columns", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await openScratch(page, "nested-dir");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(
    "intro\n\n::::tabs\n:::tab[T1]\n::::columns\n:::column\nAAA\n:::\n:::column\nBBB\n:::\n::::\nend of first.\n:::\n:::tab[T2]\nCCC\n:::\n::::\n\noutro\n",
  );
  await sleep(900);
  await page.keyboard.press("Control+End"); // move the caret out of the macro so it is not revealed
  await sleep(300);

  const tabs = page.locator("[data-pane=preview] [data-testid=macro-tabs]");
  await expect(tabs, "the tabs widget rendered").toHaveCount(1);
  // Both tab buttons exist (the parent did not close early).
  await expect(tabs.locator(".cm-lp-tab")).toHaveText(["T1", "T2"]);
  // The nested columns render both columns.
  await expect(tabs.locator(".cm-lp-column")).toHaveCount(2);
  const active = tabs.locator(".cm-lp-tabpanel-active");
  await expect(active, "T1 active shows both columns + its trailing text").toContainText("AAA");
  await expect(active).toContainText("BBB");
  await expect(active).toContainText("end of first.");
  // Clicking T2 shows CCC inside the widget.
  await tabs.locator(".cm-lp-tab", { hasText: "T2" }).click();
  await expect(active).toContainText("CCC");

  // Nothing leaks outside the widget: no raw ::: markers and no stray CCC paragraph.
  const outside = await page.evaluate(() => {
    const root = document.querySelector("[data-pane=preview] .cm-content")!;
    const tabsEl = root.querySelector("[data-testid=macro-tabs]");
    // text of the content with the tabs widget subtree removed
    const clone = root.cloneNode(true) as HTMLElement;
    clone.querySelector("[data-testid=macro-tabs]")?.remove();
    return { text: clone.innerText, hadTabs: !!tabsEl };
  });
  expect(outside.hadTabs).toBe(true);
  expect(outside.text, "raw ::: / :::: markers leaked").not.toMatch(/:::/);
  expect(outside.text, "T2 content leaked outside the tabs widget").not.toContain("CCC");
  expect(outside.text).toContain("intro");
  expect(outside.text).toContain("outro");
  // No CM overlapping-decoration / render errors.
  expect(errors, errors.join(" | ")).toHaveLength(0);
});

// A caret inside a nested macro must not collapse the container's layout: columns stay side by side
// and no fence markers leak.
test("a caret in a nested callout keeps the columns layout side-by-side and leaks no fences", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "nested-reveal");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n::::columns\n:::column\n:::note\nAAA note body\n:::\n:::\n:::column\nBBB\n:::\n::::\n\nbot\n");
  await sleep(900);
  const markers = () => page.evaluate(() => (((document.querySelector("[data-pane=preview] .cm-content") as HTMLElement).innerText).match(/::::?/g) || []).length);
  const layout = () => page.evaluate(() => {
    const cols = Array.from(document.querySelectorAll("[data-pane=preview] .cm-lp-column")) as HTMLElement[];
    const r = cols.map((c) => c.getBoundingClientRect());
    return { n: cols.length, sideBySide: r.length >= 2 && Math.abs(r[0].top - r[1].top) < 20 };
  });

  // Caret outside the block: everything renders and the columns sit side by side.
  await page.getByText("bot").click();
  await sleep(250);
  expect(await markers()).toBe(0);
  expect(await layout()).toEqual({ n: 2, sideBySide: true });
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("AAA note body");

  // One click into the nested note opens the slot island for that column. Fences may show inside the
  // island, but the outer surface leaks none and the row stays side by side.
  await page.getByText("AAA note body").click();
  await sleep(500);
  await expect(page.locator("[data-testid=slot-edit-island]"), "one click enters the slot island").toHaveCount(1);
  const outsideMarkers = await page.evaluate(() => {
    const root = (document.querySelector("[data-pane=preview] .cm-content") as HTMLElement).cloneNode(true) as HTMLElement;
    root.querySelector("[data-testid=slot-edit-island]")?.remove();
    return (root.innerText.match(/::::?/g) || []).length;
  });
  expect(outsideMarkers, "no fences leak outside the island").toBe(0);
  const rowLayout = await page.evaluate(() => {
    const island = document.querySelector("[data-testid=slot-edit-island]") as HTMLElement | null;
    const col = document.querySelector("[data-pane=preview] .cm-lp-column") as HTMLElement | null;
    if (!island || !col) return null;
    return Math.abs(island.getBoundingClientRect().top - col.getBoundingClientRect().top) < 20;
  });
  expect(rowLayout, "the island sits side-by-side with the sibling column").toBe(true);
  expect(await page.locator("[data-pane=preview] .cm-content").first().innerText()).toContain("BBB"); // sibling column rendered
});

// A nested macro can be edited through its own editUI and deleted alone, with the layout intact.
test("a nested callout edits via its own editUI and deletes alone", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1000, height: 700 } })).newPage();
  const errs: string[] = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await openScratch(page, "nested-parity");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n::::columns\n:::column\n:::note\nAAA note\n:::\n:::\n:::column\nBBB text\n:::\n::::\n\nbot\n");
  await sleep(800);
  const layout = () => page.evaluate(() => {
    const cols = Array.from(document.querySelectorAll("[data-pane=preview] .cm-lp-column")) as HTMLElement[];
    const r = cols.map((c) => c.getBoundingClientRect());
    return { n: cols.length, sideBySide: r.length >= 2 && Math.abs(r[0].top - r[1].top) < 20 };
  });
  await page.getByText("bot").click();
  await sleep(250);

  // (1) One click on the nested note opens the slot island, making the column one editable surface.
  await page.getByText("AAA note").click();
  await sleep(500);
  const island = page.locator("[data-testid=slot-edit-island]");
  await expect(island).toHaveCount(1);
  await expect(page.locator("[data-pane=preview] .cm-lp-nested-sel")).toHaveCount(0);

  // (2) Inside the island the note behaves as at top level: a caret on its head line shows the entry
  // pill, which opens the callout editUI. The note starts rendered, so click it first to reveal it.
  await island.locator(".cm-content").getByText("AAA note").click();
  await sleep(300);
  await island.locator(".cm-content").getByText(/:::note/).click();
  await sleep(300);
  const pill = island.locator("[data-testid=callout-richui-enter]");
  await expect(pill, "the top-level entry pill exists inside the island").toHaveCount(1);
  const pb = (await pill.boundingBox())!;
  await page.mouse.click(pb.x + pb.width / 2, pb.y + pb.height / 2); // coords: the pill fades/remounts, actionability loops
  await sleep(400);
  await expect(page.locator("[data-testid=callout-edit-type]"), "the callout editUI opened at depth").toHaveCount(1);
  // Changing the type via a chip round-trips to the source.
  await page.locator("[data-testid=callout-edit-type-warning]").click({ force: true });
  await sleep(300);
  await page.keyboard.press("Escape");
  await sleep(300);
  // Commit the island (click outside). The callout re-renders as a warning.
  await page.getByText("bot").click();
  await sleep(500);
  await expect(page.locator("[data-pane=preview] .cm-lp-column .cm-lp-callout-warning")).toHaveCount(1);
  await expect(page.locator("[data-pane=preview] .cm-lp-column .cm-lp-callout-note")).toHaveCount(0);
  expect(await layout(), "layout stays side-by-side after the depth edit").toEqual({ n: 2, sideBySide: true });

  // (3) Delete the callout's three source lines. The container and sibling column survive.
  await page.getByText("AAA note").click();
  await sleep(500);
  await expect(island).toHaveCount(1);
  // The island opens rendered: reveal the warning's source with a click first.
  await island.locator(".cm-content").getByText("AAA note").click();
  await sleep(300);
  await island.locator(".cm-content").getByText(/:::warning/).click();
  await sleep(200);
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Delete");
  await sleep(300);
  await page.getByText("bot").click();
  await sleep(500);
  const txt = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(txt, "the note is gone").not.toContain("AAA note");
  expect(txt, "the sibling column survives").toContain("BBB text");
  expect(await layout(), "both columns still render side-by-side after the nested delete").toEqual({ n: 2, sideBySide: true });
  expect(errs, errs.join(" | ")).toHaveLength(0);
});

// The nested callout's editUI island accepts real clicks and typing, so the outer columns atom must not
// swallow focus or keystrokes.
test("a nested callout island accepts real typing and type-chip clicks", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1000, height: 700 } })).newPage();
  const errs: string[] = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await openScratch(page, "nested-real-input");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n::::columns\n:::column\n:::note\nAAA note\n:::\n:::\n:::column\nBBB text\n:::\n::::\n\nbot\n");
  await sleep(800);

  // Real clicks (no force): enter the slot island, click the head line for the entry pill, open the editUI.
  await page.getByText("bot").click();
  await page.getByText("AAA note").click();
  await sleep(500);
  const slotIsland = page.locator("[data-testid=slot-edit-island]");
  await expect(slotIsland).toHaveCount(1);
  // The island opens with the note rendered, so reveal it with a click first.
  await slotIsland.locator(".cm-content").getByText("AAA note").click();
  await sleep(300);
  await slotIsland.locator(".cm-content").getByText(/:::note/).click();
  await sleep(300);
  const enterButtonBox = (await slotIsland.locator("[data-testid=callout-richui-enter]").boundingBox())!;
  await page.mouse.click(enterButtonBox.x + enterButtonBox.width / 2, enterButtonBox.y + enterButtonBox.height / 2);
  await sleep(400);
  const island = page.locator("[data-pane=preview] .cm-lp-callout-edit");
  await expect(island).toHaveCount(1);

  // (A) Typing into the body field lands.
  const body = page.locator("[data-testid=callout-edit-body]");
  await body.click(); // focus with a real click
  await expect(island).toHaveCount(1); // the island stays open
  await page.keyboard.press("End");
  await page.keyboard.type(" EDITED");
  // The body is a CodeMirror surface, so assert its text.
  await expect(body).toContainText(/AAA note EDITED/); // the field actually received the keys
  // Blurring the body commits the change.
  await page.locator("[data-testid=callout-edit-label]").click();
  await sleep(300);

  // (B) Clicking the warning chip changes the type.
  await page.locator("[data-testid=callout-edit-type-warning]").click();
  await sleep(300);
  await page.keyboard.press("Escape"); // exit the editUI back to the island
  await sleep(300);

  // Exit the island. The callout is a warning with the typed body and the sibling is untouched.
  await page.getByText("bot").click();
  await sleep(400);
  await expect(page.locator("[data-pane=preview] .cm-lp-column .cm-lp-callout-warning")).toHaveCount(1);
  await expect(page.locator("[data-pane=preview] .cm-lp-column .cm-lp-callout-note")).toHaveCount(0);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("AAA note EDITED");
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("BBB text");
  expect(errs, errs.join(" | ")).toHaveLength(0);
});

// Mermaid and a pipe table nested in a hidden tab lay out at full size once the tab activates
// (mermaid rendered under display:none measures 0 width).
test("nested mermaid + pipe table lay out at full size when a hidden tab activates", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1200, height: 800 } })).newPage();
  await openScratch(page, "nested-geom");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(
    "::::tabs\n:::tab[One]\nplain\n:::\n:::tab[Two]\n```mermaid\nflowchart LR\n  Alpha --> Beta --> Gamma --> Delta\n```\n\n| Col A | Col B |\n| --- | --- |\n| one | two |\n:::\n::::\n\nend\n",
  );
  await sleep(1000);
  await page.keyboard.press("Control+End"); // caret out of the macro
  await sleep(300);

  const tabs = page.locator("[data-pane=preview] [data-testid=macro-tabs]");
  await expect(tabs).toHaveCount(1);
  // Activate the second tab, which was display:none when mermaid first rendered.
  await tabs.locator(".cm-lp-tab", { hasText: "Two" }).click();
  await sleep(900); // mermaid async re-render on becoming visible (ResizeObserver)

  const active = tabs.locator(".cm-lp-tabpanel-active");
  // A diagram rendered while hidden is only ~87px wide. Select the svg mermaid gives an id, because the
  // nested-edit icon is also an svg.
  const svgW = await active.locator("[data-testid=macro-mermaid] svg[id^=wks-mermaid], [data-testid=macro-mermaid] svg[aria-roledescription]").first().evaluate((el) => el.getBoundingClientRect().width);
  expect(svgW).toBeGreaterThan(200);
  // The nested pipe table has borders and cell padding.
  const table = active.locator("table.cm-lp-md-table");
  await expect(table).toHaveCount(1);
  const tableW = await table.evaluate((el) => el.getBoundingClientRect().width);
  expect(tableW).toBeGreaterThan(100);
  const cellPad = await table.locator("td").first().evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
  expect(cellPad).toBeGreaterThan(0);
});
