import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, enterHideMarks, setHideMarks, enterReading } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Hide marks is stored on the shared dev member, so reset it.
test.afterEach(async () => { await setHideMarks(false); });

// Inline editing of column and tab slots: clicking a slot mounts a CodeMirror editor in that cell,
// and blur commits the body back to the document as a single replace.
const content = (p: any) => p.locator("[data-pane=preview] .cm-content").innerText();

async function columnsDoc(page: any) {
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n::::columns\n:::column\nAAA\n:::\n:::column\nBBB\n:::\n::::\n\nbot\n");
  await sleep(700);
  await page.getByText("bot").click(); // caret out, so the columns widget renders
  await sleep(200);
}

test("clicking a column slot opens an inline editor that commits to that slot only on blur", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const errs: string[] = []; page.on("pageerror", (e) => errs.push(String(e)));
  await openScratch(page, "slot-edit"); await enterEdit(page);
  await columnsDoc(page);
  await expect(page.locator("[data-pane=preview] .cm-lp-column")).toHaveCount(2);

  await page.locator("[data-pane=preview] .cm-lp-column").first().click();
  await sleep(300);
  const src = page.locator("[data-pane=preview] [data-testid=slot-edit-src]");
  await expect(src).toBeVisible();
  // The other column still renders beside it.
  await expect(page.locator("[data-pane=preview] .cm-lp-column")).toContainText("BBB");

  const focused = await page.evaluate(() => !!document.activeElement?.closest?.("[data-testid=slot-edit-island]"));
  expect(focused, "the island is focused after a single click").toBe(true);
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" MORE");
  await sleep(150);
  // Blur commits.
  await page.getByText("bot").click();
  await sleep(400);

  await page.getByTestId("displaymode-source").click();
  await sleep(250);
  const src2 = await content(page);
  expect(src2).toContain("AAA MORE");
  expect(src2).toContain("BBB");
  expect(src2).toContain(":::column");
  expect(errs, errs.join(" | ")).toHaveLength(0);
});

// An empty slot (`:::column\n:::`, reachable by paste or import) must keep its close fence:
// inserting at the close-fence position would produce `hello:::`.
test("editing an empty slot keeps the fence intact when written back", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "slot-empty"); await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n::::columns\n:::column\nAAA\n:::\n:::column\n:::\n::::\n\nbot\n");
  await sleep(700);
  await page.getByText("bot").click(); await sleep(200);

  await page.locator("[data-pane=preview] .cm-lp-column").nth(1).click();
  await sleep(300);
  const src = page.locator("[data-pane=preview] [data-testid=slot-edit-src]");
  await expect(src).toBeVisible();
  await src.click();
  await page.keyboard.type("hello");
  await page.getByText("bot").click();
  await sleep(400);

  await page.getByTestId("displaymode-source").click();
  await sleep(250);
  const s = await content(page);
  expect(s).toContain("hello");
  expect(s).not.toContain("hello:::");
  // Match whole lines: `::::columns` contains ":::column" as a substring.
  expect((s.match(/^:::column$/gm) || []).length).toBe(2);
  expect((s.match(/^:::$/gm) || []).length).toBe(2);
});

// The slash palette inside the island edits the island's own document and leaves the outer one alone.
test("a slash palette works inside the slot island", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "slot-slash"); await enterEdit(page);
  await columnsDoc(page);
  await page.locator("[data-pane=preview] .cm-lp-column").first().click();
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=slot-edit-src]")).toBeVisible();

  await page.keyboard.press("Control+End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/quote");
  await expect(page.locator("[data-testid=slash-palette]")).toBeVisible();
  await page.locator("[data-testid=slash-item-quote]").click();
  await sleep(200);
  await page.getByText("bot").click();
  await sleep(400);

  await page.getByTestId("displaymode-source").click();
  await sleep(250);
  const s = await content(page);
  expect(s).toContain("AAA");
  expect(s).toContain("> ");
});

// The island is itself a live-preview editor, with no separate preview pane.
test("the slot island live-renders markdown in the editing surface (no separate preview pane)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "slot-preview"); await enterEdit(page);
  await columnsDoc(page);
  await page.locator("[data-pane=preview] .cm-lp-column").first().click();
  await sleep(300);
  const island = page.locator("[data-pane=preview] [data-testid=slot-edit-island]");
  await expect(island).toBeVisible();
  await expect(page.locator("[data-testid=slot-edit-preview]")).toHaveCount(0);
  // A one-line body must not open a large empty box.
  const box = await island.boundingBox();
  expect(box!.height, `island height ${box!.height}px for a one-line body`).toBeLessThan(70);

  await page.keyboard.press("Control+End");
  await page.keyboard.type("\n\n**bold live**\nplain");
  await sleep(300);
  await expect(island.locator(".cm-lp-strong")).toContainText("bold live");
});

// Entering the island keeps the rendered typography (not the code face used for source macros).
test("the island's typography matches the rendered surface (no code-face snap)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "slot-typo"); await enterEdit(page);
  await columnsDoc(page);
  const outer = await page.evaluate(() => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as HTMLElement;
    const cs = getComputedStyle(el);
    return { fontSize: cs.fontSize, fontFamily: cs.fontFamily };
  });
  await page.locator("[data-pane=preview] .cm-lp-column").first().click();
  await sleep(300);
  const inner = await page.evaluate(() => {
    const el = document.querySelector("[data-testid=slot-edit-src]") as HTMLElement;
    const cs = getComputedStyle(el);
    return { fontSize: cs.fontSize, fontFamily: cs.fontFamily };
  });
  expect(inner.fontSize, `island ${inner.fontSize} vs surface ${outer.fontSize}`).toBe(outer.fontSize);
  expect(inner.fontFamily, `island ${inner.fontFamily} vs surface ${outer.fontFamily}`).toBe(outer.fontFamily);
});

// An empty tab panel would be 0px tall and could never be opened without a minimum hit area.
test("an empty tab panel stays clickable and opens the island", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "slot-empty-tab"); await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n::::tabs\n:::tab[One]\n:::\n::::\n\nbot\n");
  await sleep(700);
  await page.getByText("bot").click(); await sleep(200);
  const panel = page.locator("[data-pane=preview] .cm-lp-tabpanel-active");
  await expect(panel).toBeVisible();
  const box = await panel.boundingBox();
  expect(box!.height, "an empty active panel keeps a clickable hit area").toBeGreaterThan(10);
  await panel.click();
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=slot-edit-src]")).toBeVisible();
});

// The click gate is evaluated at click time because the widget DOM and its listeners are reused
// across display-mode switches.
test("Reading mode never opens the slot island", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "slot-reading-gate"); await enterEdit(page);
  await columnsDoc(page);
  await enterReading(page); // publish, then view
  await sleep(400);
  await page.locator("[data-pane=preview] .cm-lp-column").first().click({ force: true });
  await sleep(400);
  await expect(page.locator("[data-testid=slot-edit-island]")).toHaveCount(0);
});

// In WYSIWYG the island never reveals syntax at the caret.
test("a WYSIWYG island stays syntax-free (no ** revealed at the caret)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "slot-wysiwyg-island"); await enterEdit(page);
  await columnsDoc(page);
  await enterHideMarks(page);
  await sleep(400);
  await page.locator("[data-pane=preview] .cm-lp-column").first().click();
  await sleep(400);
  const island = page.locator("[data-testid=slot-edit-island]");
  await expect(island).toBeVisible();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\n**bold wys**");
  await sleep(300);
  await expect(island.locator(".cm-lp-strong")).toContainText("bold wys");
  expect(await island.innerText(), "no raw ** markers in a WYSIWYG island").not.toContain("**");
});

// Opening the island must not move the text.
test("opening the island keeps the slot text position (x within 2px)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "slot-open-geometry"); await enterEdit(page);
  await columnsDoc(page);
  const textRect = () => page.evaluate(() => {
    const scope = document.querySelector("[data-testid=slot-edit-island]") ?? document.querySelector("[data-pane=preview] .cm-lp-column");
    if (!scope) return null;
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    let n: Node | null;
    while ((n = walker.nextNode())) {
      const i = (n.textContent ?? "").indexOf("AAA");
      if (i >= 0) {
        const r = document.createRange();
        r.setStart(n, i); r.setEnd(n, i + 3);
        const b = r.getBoundingClientRect();
        return { x: b.x, y: b.y };
      }
    }
    return null;
  });
  const before = await textRect();
  expect(before, "rendered slot text found").not.toBeNull();
  await page.locator("[data-pane=preview] .cm-lp-column").first().click();
  await sleep(400);
  const after = await textRect();
  expect(after, "island text found").not.toBeNull();
  expect(Math.abs(after!.x - before!.x), `x moved ${before!.x} → ${after!.x}`).toBeLessThanOrEqual(2);
  expect(Math.abs(after!.y - before!.y), `y moved ${before!.y} → ${after!.y}`).toBeLessThanOrEqual(10);
});

// Vim in the island: `o` on the last line stays inside. Escape in insert mode only returns to normal
// mode, and a second Escape exits. Otherwise the next key would go to the outer editor.
test("with vim in the island, last-line `o` stays inside and Escape is two-stage", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "slot-vim-o"); await enterEdit(page);
  await page.getByTestId("vim-toggle").click(); // before the island mounts, which copies the setting
  await sleep(200);
  await columnsDoc(page);
  await page.locator("[data-pane=preview] .cm-lp-column").first().click();
  await sleep(400);
  const island = page.locator("[data-testid=slot-edit-island]");
  await expect(island).toBeVisible();
  const inIsland = () => page.evaluate(() => !!document.activeElement?.closest?.("[data-testid=slot-edit-island]"));

  await page.keyboard.press("Shift+G");
  await page.keyboard.press("o");
  await sleep(300);
  expect(await inIsland(), "after o: still focused inside the island").toBe(true);
  await page.keyboard.type("newline");
  await sleep(150);
  await expect(island.locator(".cm-content")).toContainText("newline");

  await page.keyboard.press("Escape");
  await sleep(300);
  await expect(island, "insert-mode Escape must not close the island").toBeVisible();
  expect(await inIsland(), "still focused inside after insert-mode Escape").toBe(true);

  await page.keyboard.press("Escape");
  await sleep(400);
  await expect(page.locator("[data-testid=slot-edit-island]")).toHaveCount(0);
});

// The same in a tab panel.
test("last-line `o` stays inside a tab panel island", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "slot-vim-o-tabs"); await enterEdit(page);
  await page.getByTestId("vim-toggle").click(); await sleep(200);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.keyboard.insertText("::::tabs\n:::tab[One]\nalpha\n:::\n:::tab[Two]\nbeta\n:::\n::::\n\ntail\n");
  await sleep(700);
  await page.getByText("tail", { exact: true }).click(); await sleep(200); // caret out, so the tabs widget renders
  const inIsland = () => page.evaluate(() => !!document.activeElement?.closest?.("[data-testid=slot-edit-island]"));

  for (const tab of ["One", "Two"]) {
    await page.locator("[data-pane=preview] .cm-lp-tab", { hasText: tab }).click(); await sleep(200);
    await page.locator("[data-pane=preview] .cm-lp-tabpanel-active").first().click(); await sleep(400);
    const island = page.locator("[data-testid=slot-edit-island]");
    await expect(island, `${tab}: island opens`).toBeVisible();
    await page.keyboard.press("Shift+G");
    await page.keyboard.press("o"); // no Escape first
    await sleep(300);
    await expect(island, `${tab}: island survives o (no unmount)`).toBeVisible();
    expect(await inIsland(), `${tab}: focus stays inside the island after o`).toBe(true);
    await page.keyboard.type("xyz"); await sleep(150);
    await expect(island.locator(".cm-content"), `${tab}: insert-mode types into the island`).toContainText("xyz");
    await page.keyboard.press("Escape"); await sleep(200);
    await page.keyboard.press("Escape"); await sleep(400);
    await expect(page.locator("[data-testid=slot-edit-island]"), `${tab}: normal-Escape exits`).toHaveCount(0);
    await page.getByText("tail", { exact: true }).click(); await sleep(200);
  }
});

test("Escape exits the slot island without committing a stray edit", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "slot-edit-esc"); await enterEdit(page);
  await columnsDoc(page);
  await page.locator("[data-pane=preview] .cm-lp-column").first().click();
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=slot-edit-src]")).toBeVisible();
  await page.keyboard.press("Escape");
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=slot-edit-src]")).toHaveCount(0);
  await expect(page.locator("[data-pane=preview] .cm-lp-column")).toHaveCount(2);
});
