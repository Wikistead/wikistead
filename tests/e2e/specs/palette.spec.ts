import { test, expect, type Page } from "@playwright/test";
import { openDemo, openScratch, enterEdit, resetDoc, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

const content = (p: Page) => p.locator("[data-pane=preview] .cm-content").innerText();

// The slash command palette: `/` at a line start or after whitespace opens a filterable menu.
// Choosing a command replaces the typed token with a Markdown template and places the caret.
test("slash palette opens, filters, moves with Ctrl-j and applies on Enter at the content", async ({ page }) => {
  await openDemo(page);
  await enterEdit(page);
  await resetDoc(page);
  await page.click("[data-pane=preview] .cm-content");

  await page.keyboard.type("/");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  expect(await page.locator("[data-testid=slash-palette] .lp-palette-row").count()).toBeGreaterThan(3);
  // Every row has a leading inline-SVG type icon (theme-follow currentColor).
  expect(await page.locator("[data-testid=slash-palette] .lp-palette-row .lp-palette-icon svg").count()).toBeGreaterThan(3);
  await expect(page.getByTestId("slash-item-h1").locator(".lp-palette-icon svg")).toBeVisible();
  // first item selected. Ctrl-j moves to the next (vim-style, since Ctrl-n is browser-reserved)
  await expect(page.getByTestId("slash-item-h1")).toHaveAttribute("data-selected", "true");
  await page.keyboard.press("Control+j");
  await expect(page.getByTestId("slash-item-h2")).toHaveAttribute("data-selected", "true");
  await expect(page.getByTestId("slash-item-h1")).not.toHaveAttribute("data-selected", "true");

  // English alias filters even with the JP label (no IME switch)
  await page.keyboard.type("quote");
  await expect(page.getByTestId("slash-item-quote")).toBeVisible();
  expect(await page.getByTestId("slash-item-h1").count()).toBe(0);

  // Enter applies and the caret lands after "> " so typed text becomes the quote body
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("slash-palette")).toHaveCount(0);
  await page.keyboard.type("hello");
  expect(await content(page)).toContain("> hello");
});

test("slash palette shows aliases, applies on click and dismisses on Esc", async ({ page }) => {
  await openDemo(page);
  await enterEdit(page);

  await resetDoc(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("/");
  // each row shows a small English alias next to the JP name
  await expect(page.locator("[data-testid=slash-palette] .lp-palette-alias").first()).toBeVisible();

  // clicking a row applies it (code block → a tinted code line, with fences reveal-hidden)
  await page.getByTestId("slash-item-code").click();
  await expect(page.getByTestId("slash-palette")).toHaveCount(0);
  expect(await page.locator("[data-pane=preview] .cm-lp-code-line").count()).toBeGreaterThan(0);

  // Esc dismisses but keeps the typed "/" as text
  await resetDoc(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("/");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("slash-palette")).toHaveCount(0);
  expect(await content(page)).toContain("/");
});

test("slash palette fires at line start or after whitespace but not mid-word", async ({ page }) => {
  await openDemo(page);
  await enterEdit(page);

  // mid-word "/" (preceded by a letter) does not open, so prose like "and/or" is safe
  await resetDoc(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("ab/");
  await sleep(150);
  await expect(page.getByTestId("slash-palette")).toHaveCount(0);

  // "/" after whitespace opens (line start is covered above)
  await resetDoc(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("ab /");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
});

test("divider inserts a thematic break, not a setext heading", async ({ page }) => {
  await openDemo(page);
  await enterEdit(page);
  await resetDoc(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("a title");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/divider");
  await page.keyboard.press("Enter");
  await sleep(200);
  // the line above must not become a heading (the `---` setext bug), and a rule renders
  expect(await page.locator("[data-pane=preview] .cm-lp-h").count()).toBe(0);
  expect(await page.locator("[data-pane=preview] .cm-lp-hr").count()).toBeGreaterThan(0);
});

// /todo inserts a plain GFM task list (standard Markdown).
// The rich :::todo form (title + progress ring) is deliberately left out of the palette entry.
test("/todo inserts a plain GFM task item (not a directive) that renders as a checkbox", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "palette-todo");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");

  await page.keyboard.type("/todo");
  await expect(page.getByTestId("slash-item-todo")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("slash-palette")).toHaveCount(0);
  // The caret lands after "- [ ] ". On the revealed line "- " renders as a bullet (a plain list
  // item) and "[ ] alpha" stays as text.
  await page.keyboard.type("alpha");
  const revealed = await content(page);
  expect(revealed).toContain("[ ] alpha");
  expect(revealed).not.toContain(":::todo"); // plain source

  // move the caret off the line → the task item renders as a real checkbox
  await page.keyboard.press("Enter");
  await page.keyboard.type("beta"); // caret now on line 2 → line 1 not revealed
  await sleep(150);
  await expect(page.getByTestId("task-checkbox")).toBeVisible();
  await expect(page.getByTestId("task-checkbox")).not.toBeChecked();
});

test("selection + / opens the decorate palette where a mnemonic applies", async ({ page }) => {
  // With a selection, `/` opens the decorate palette instead (the `/` is intercepted, so the
  // selection survives). Then a mnemonic applies.
  await openDemo(page);
  await enterEdit(page);
  await resetDoc(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("hello world");

  // select "hello"
  await page.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowRight");

  await page.keyboard.press("/");
  await expect(page.getByTestId("decorate-palette")).toBeVisible();
  await expect(page.getByTestId("slash-palette")).toHaveCount(0);
  expect(await content(page)).toContain("hello world"); // selection preserved, / not typed

  // mnemonic fast-path: "b" → bold (no arrow-nav needed)
  await page.keyboard.press("b");
  await sleep(150);
  await expect(page.getByTestId("decorate-palette")).toHaveCount(0);
  expect(await content(page)).toContain("**hello**");
});

test("/link inserts a URL template, and on a selection it link-ifies", async ({ page }) => {
  await openDemo(page);
  await enterEdit(page);
  await resetDoc(page);
  await page.click("[data-pane=preview] .cm-content");

  // No selection: `/link` inserts "[](url)" with "url" selected, so typing replaces it.
  await page.keyboard.type("/link");
  await expect(page.getByTestId("slash-item-link")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("slash-palette")).toHaveCount(0);
  await page.keyboard.type("https://x");
  expect(await content(page)).toContain("[](https://x)");

  // With a selection: `/` opens the decorate palette and `l` wraps it as a link.
  await resetDoc(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("click");
  await page.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("/");
  await expect(page.getByTestId("decorate-palette")).toBeVisible();
  await page.keyboard.press("l");
  await sleep(150);
  expect(await content(page)).toContain("[click](url)");
});

test("the palette scrolls to keep the selected item visible (Ctrl-j/k follow)", async ({ page }) => {
  await openDemo(page);
  await enterEdit(page);
  await resetDoc(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("/"); // full list (incl. image). The capped height can scroll
  const palette = page.getByTestId("slash-palette");
  await expect(palette).toBeVisible();

  // The selected row is within the palette's scrollport, measured with offsetTop in the container's
  // own coordinates.
  const inScrollport = (el: HTMLElement) => {
    const sel = el.querySelector("[data-selected=true]") as HTMLElement | null;
    if (!sel) return false;
    const top = sel.offsetTop;
    const bottom = top + sel.offsetHeight;
    return top >= el.scrollTop - 2 && bottom <= el.scrollTop + el.clientHeight + 2;
  };

  // Wrap up from the first item to the last row, whatever command sits there.
  await page.keyboard.press("Control+k");
  await expect(palette.locator(".lp-palette-row").last()).toHaveAttribute("data-selected", "true");
  await sleep(80); // let the rAF scroll adjustment run
  expect(await palette.evaluate(inScrollport)).toBe(true);

  // Wrap back down to the first item, which must scroll back into view.
  await page.keyboard.press("Control+j");
  await expect(page.getByTestId("slash-item-h1")).toHaveAttribute("data-selected", "true");
  await sleep(80);
  expect(await palette.evaluate(inScrollport)).toBe(true);
});

test("the palette stays within the viewport when opened near the bottom", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "palette-vp");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // fill enough lines that the caret sits near the bottom of the viewport
  for (let i = 0; i < 40; i++) {
    await page.keyboard.type(`line ${i}`);
    await page.keyboard.press("Enter");
  }
  await page.keyboard.type("/");
  const palette = page.getByTestId("slash-palette");
  await expect(palette).toBeVisible();
  // CM parks tooltips at y≈-10000 while measuring, so wait for the final position.
  await expect.poll(async () => (await palette.boundingBox())?.y ?? -1e9).toBeGreaterThan(-1000);
  const box = await palette.boundingBox();
  const vh = page.viewportSize()!.height;
  // Fully on-screen: CM flips it above the caret near the bottom, and position:fixed escapes clipping.
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(vh + 1);
});

test("Ctrl-k navigates the palette when open, opens page search when closed", async ({ page }) => {
  await openDemo(page);
  await enterEdit(page);
  await resetDoc(page);
  await page.click("[data-pane=preview] .cm-content");

  // Palette closed: Ctrl-k opens the search modal. Close it before returning to the editor, or the
  // overlay intercepts the click below.
  await page.keyboard.press("Control+k");
  await expect(page.getByTestId("search-input")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("search-input")).toHaveCount(0);

  // Palette open: Ctrl-k wraps up to the last row and does not open search.
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("/");
  await expect(page.getByTestId("slash-item-h1")).toHaveAttribute("data-selected", "true");
  await page.keyboard.press("Control+k");
  const palette = page.getByTestId("slash-palette");
  await expect(palette.locator(".lp-palette-row").last()).toHaveAttribute("data-selected", "true");
  await expect(page.getByTestId("slash-item-h1")).not.toHaveAttribute("data-selected", "true");
  // The search input only exists while the modal is open.
  await expect(page.getByTestId("search-input")).toHaveCount(0);
});

// The palette floats recently used commands to the top. A fresh context starts with empty recency.
test("insert palette surfaces recently-used commands first", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "recency-insert");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");

  // default order: h1 is first
  await page.keyboard.type("/");
  await expect(page.getByTestId("slash-item-h1")).toHaveAttribute("data-selected", "true");

  // use "quote" (filter → Enter) → recorded as most-recent
  await page.keyboard.type("quote");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("slash-palette")).toHaveCount(0);

  // reopen on a fresh line → quote now floats to the top (selected by default)
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  await expect(page.getByTestId("slash-item-quote")).toHaveAttribute("data-selected", "true");
});

test("decorate palette surfaces recently-used formats first", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "recency-decorate");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("hello");

  // select "hello", open the decorate palette via `/`, whose default first item is bold
  await page.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("/");
  await expect(page.getByTestId("decorate-palette")).toBeVisible();
  await expect(page.getByTestId("decorate-item-bold")).toHaveAttribute("data-selected", "true");

  // apply strike (mnemonic) → recorded as most-recent
  await page.keyboard.press("s");
  await sleep(150);
  expect(await content(page)).toContain("~~hello~~");

  // re-select and reopen → strike now floats to the top (selected by default)
  await page.keyboard.press("Home");
  for (let i = 0; i < 9; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("/");
  await expect(page.getByTestId("decorate-palette")).toBeVisible();
  await expect(page.getByTestId("decorate-item-strike")).toHaveAttribute("data-selected", "true");
});
