import { test, expect } from "@playwright/test";
import { openScratch, createScratchPage, enterEdit, sleep, publishAndWait } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

const vimInsert = (p: import("@playwright/test").Page) => p.evaluate(() => (window as unknown as { __lpVimInsert?: boolean }).__lpVimInsert === true);
const headLine = (p: import("@playwright/test").Page) => p.evaluate(() => (window as unknown as { __lpHeadLine?: number }).__lpHeadLine ?? -1);

// The embed-page picker inserts the block and renders the widget. Uses the raw page id so the test
// does not depend on search indexing.
test("picking a page id from the embed picker inserts the widget", async ({ browser }) => {
  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const targetId = await createScratchPage(page, "Embed Target Page");

  await openScratch(page, "embed-host");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");

  await page.keyboard.type("/embed");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.click('[data-testid="slash-item-macro:embed-page"]');

  // Typing a page id offers the raw-id row.
  await expect(page.getByTestId("embed-picker-input")).toBeVisible();
  await page.getByTestId("embed-picker-input").fill(targetId);
  await expect(page.getByTestId("embed-picker-raw")).toBeVisible();
  await page.getByTestId("embed-picker-raw").click();

  await expect(page.getByTestId("embed-picker-input")).toHaveCount(0);
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-embed-page]")).toBeVisible();
});

// The picker previews the highlighted hit's body in a wider two-pane dialog.
test("the embed picker previews the highlighted hit and shows its space icon", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const title = `Preview Embed ${Date.now().toString(36)}`;
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const targetId = await createScratchPage(page, title);
  // Publish a body and let it index so it becomes a hit.
  await page.goto(`/p/${targetId}?edit=1`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("embed preview body with **strong words**");
  await publishAndWait(page, targetId, "embed preview body");
  await sleep(1200); // search indexing (outbox drain)

  await openScratch(page, "embed-preview-host");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("/embed");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.click('[data-testid="slash-item-macro:embed-page"]');
  await expect(page.getByTestId("embed-picker-input")).toBeVisible();

  const dialogW = (await page.locator("[data-slot=dialog-content]").boundingBox())!.width;
  expect(dialogW, `embed picker width ${dialogW} should be the wide 2-pane size`).toBeGreaterThan(700);

  // The first hit is auto-highlighted, which renders the preview.
  await page.getByTestId("embed-picker-input").fill(title);
  await expect(page.getByTestId("embed-picker-item").first()).toBeVisible({ timeout: 10000 });
  expect(await page.locator("[data-testid=embed-picker-item] [role=img]").count(), "hit row has a space icon").toBeGreaterThan(0);
  // The preview is rendered, so the `**` markers are hidden.
  const preview = page.getByTestId("embed-picker-preview");
  await expect(preview.locator(".cm-content")).toBeVisible({ timeout: 10000 });
  await expect(preview.locator(".cm-content")).toContainText("strong words", { timeout: 10000 });
  await expect(preview.locator(".cm-content")).not.toContainText("**strong words**");
});

// After a vim /embed pick, vim is in normal mode with the caret on the rendered atom, and Ctrl+Enter
// reopens the picker.
test("vim /embed picker ends in normal mode on the rendered atom", async ({ browser }) => {
  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const targetId = await createScratchPage(page, "Embed Target Vim");

  await openScratch(page, "embed-host-vim");
  await enterEdit(page);
  await page.getByTestId("vim-toggle").click();
  await expect(page.getByTestId("vim-toggle")).toHaveAttribute("aria-pressed", "true");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("i"); // the slash palette needs insert mode
  await page.keyboard.type("/embed");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.click('[data-testid="slash-item-macro:embed-page"]');
  await expect(page.getByTestId("embed-picker-input")).toBeVisible();
  await page.getByTestId("embed-picker-input").fill(targetId);
  await page.getByTestId("embed-picker-raw").click();
  await expect(page.getByTestId("embed-picker-input")).toHaveCount(0);
  await sleep(300);

  // The block never reveals raw.
  await expect(page.locator("[data-pane=preview] [data-testid=macro-embed-page]")).toBeVisible();
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).not.toContain(":::embed-page");
  // Vim is back in normal mode with the caret inside the block's line range.
  expect(await vimInsert(page), "vim dropped back to normal after the pick").toBe(false);
  const onAtom = await page.evaluate(() => {
    const w = window as unknown as { __lpHeadLine?: number; __lpBlocks?: { fromLine: number; toLine: number }[] };
    const h = w.__lpHeadLine ?? -1;
    return { h, onBlock: (w.__lpBlocks ?? []).some((b) => b.fromLine <= h && h <= b.toLine) };
  });
  expect(onAtom.h, "the caret is on the atom's opening line, not a blank line below").toBe(1);
  expect(onAtom.onBlock, "the caret's line is inside a rendered macro block (the card), not a bare line").toBe(true);

  // The fat cursor is blanked on the selected atom and the card ring shows the selection. This must
  // survive CM's focus className rebuild, since the picker re-places the caret a frame later.
  const sel = await page.evaluate(() => {
    const pane = document.querySelector("[data-pane=preview]") as HTMLElement | null;
    const view = pane?.querySelector(".cm-editor") as HTMLElement | null;
    const fat = pane?.querySelector(".cm-fat-cursor") as HTMLElement | null;
    const wrap = pane?.querySelector("[data-testid=macro-embed-page]")?.closest(".cm-lp-macro-wrap") as HTMLElement | null;
    const cs = fat ? getComputedStyle(fat) : null;
    return {
      hideClass: view?.classList.contains("cm-atomsel-hide-fatcursor") ?? false,
      fatGlyphColor: cs ? cs.color : null,
      fatBgColor: cs ? cs.backgroundColor : null,
      ring: wrap?.classList.contains("cm-lp-atom-sel") ?? false,
    };
  });
  // Glyph and background are both hidden, since blanking only the glyph would leave a thin bar.
  expect(sel.hideClass, "the atomsel-hide-fatcursor class is applied").toBe(true);
  expect(sel.fatGlyphColor, "the fat cursor glyph is transparent").toBe("rgba(0, 0, 0, 0)");
  expect(sel.fatBgColor, "the fat cursor background is transparent").toBe("rgba(0, 0, 0, 0)");
  expect(sel.ring, "the full-card selection ring is shown").toBe(true);

  // Ctrl+Enter opens the retarget picker (no raw reveal).
  await page.keyboard.press("Control+Enter");
  await expect(page.getByTestId("embed-picker-input")).toBeVisible({ timeout: 4000 });
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).not.toContain(":::embed-page");
  await page.keyboard.press("Escape"); // close without changing the target
  await expect(page.getByTestId("embed-picker-input")).toHaveCount(0);
});

// The first hit is auto-highlighted, so Enter confirms it (cmdk with shouldFilter=false).
test("the embed picker auto-selects the first hit", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const title = `Autoselect Embed ${Date.now().toString(36)}`;
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const targetId = await createScratchPage(page, title);
  await page.goto(`/p/${targetId}?edit=1`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("autoselect body");
  await publishAndWait(page, targetId, "autoselect body");
  await sleep(1200); // search indexing

  await openScratch(page, "embed-autoselect-host");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("/embed");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.click('[data-testid="slash-item-macro:embed-page"]');
  await expect(page.getByTestId("embed-picker-input")).toBeVisible();
  await page.getByTestId("embed-picker-input").fill(title);
  const firstHit = page.getByTestId("embed-picker-item").first();
  await expect(firstHit).toBeVisible({ timeout: 10000 });
  await expect(firstHit).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("embed-picker-input")).toHaveCount(0);
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-embed-page]")).toBeVisible();
});

// The raw-id row must not take the selection: hits drop to [] for a frame on each query change, and
// the first real hit has to stay selected.
test("a single-token query selects the first real hit, not the raw id", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const token = `embedtok${Date.now().toString(36)}`; // single token, so the raw row is offered
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const targetId = await createScratchPage(page, token);
  await page.goto(`/p/${targetId}?edit=1`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("token body here");
  await publishAndWait(page, targetId, "token body here");
  await sleep(1200); // search indexing

  await openScratch(page, "embed-picker-host");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("/embed");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.click('[data-testid="slash-item-macro:embed-page"]');
  await expect(page.getByTestId("embed-picker-input")).toBeVisible();
  // Type key by key, since each query change produces that empty frame.
  await page.getByTestId("embed-picker-input").pressSequentially(token, { delay: 40 });

  const firstHit = page.getByTestId("embed-picker-item").first();
  await expect(firstHit).toBeVisible({ timeout: 10000 });
  await sleep(500); // let the query settle
  await expect(firstHit).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("embed-picker-raw")).toBeVisible();
  await expect(page.getByTestId("embed-picker-raw")).toHaveAttribute("aria-selected", "false");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("embed-picker-input")).toHaveCount(0);
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-embed-page]")).toBeVisible();
});

// The picker input does not move vertically as the candidate list changes size.
test("the picker input stays put vertically as the candidate list changes", async ({ browser }) => {
  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const targetId = await createScratchPage(page, "Embed Target Position");

  await openScratch(page, "embed-host-position");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("/embed");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.click('[data-testid="slash-item-macro:embed-page"]');

  const input = page.getByTestId("embed-picker-input");
  await expect(input).toBeVisible();
  await sleep(350); // let the open zoom animation settle
  // The dialog is a tall fixed-height centred panel, so the input sits in the upper third.
  const vh = page.viewportSize()!.height;
  const y0 = (await input.boundingBox())!.y;
  expect(y0, "the input is in the upper third of the tall centered panel").toBeLessThan(vh * 0.35);

  // Grow the list. The input must not move.
  await input.fill(targetId);
  await expect(page.getByTestId("embed-picker-raw")).toBeVisible();
  await sleep(150);
  const y1 = (await input.boundingBox())!.y;
  expect(Math.abs(y1 - y0), "the input does not shift when the list changes size").toBeLessThan(5);
});

// The modal height stays fixed as hits and preview change, and each pane scrolls on its own.
test("the embed picker height stays fixed and its panes scroll", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1360, height: 900 } })).newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await openScratch(page, "embed-fixed-height");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("/embed");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.click('[data-testid="slash-item-macro:embed-page"]');
  await expect(page.getByTestId("embed-picker-input")).toBeVisible();
  await sleep(350); // let the open zoom animation settle

  const dialog = page.getByRole("dialog").filter({ has: page.getByTestId("embed-picker-input") });
  const h0 = (await dialog.boundingBox())!.height;

  // A query with hits renders a tall preview.
  await page.getByTestId("embed-picker-input").fill("demo");
  await sleep(600);
  const h1 = (await dialog.boundingBox())!.height;

  // A raw id gives an empty preview.
  await page.getByTestId("embed-picker-input").fill("some-long-raw-page-id-1234567890abcdef");
  await sleep(400);
  const h2 = (await dialog.boundingBox())!.height;

  expect(Math.abs(h1 - h0), `modal height jittered with hits (${h0}→${h1})`).toBeLessThanOrEqual(1);
  expect(Math.abs(h2 - h0), `modal height jittered on the raw row (${h0}→${h2})`).toBeLessThanOrEqual(1);

  const previewOverflow = await page.getByTestId("embed-picker-preview").evaluate((el) => getComputedStyle(el).overflowY);
  expect(previewOverflow).toBe("auto");
});
