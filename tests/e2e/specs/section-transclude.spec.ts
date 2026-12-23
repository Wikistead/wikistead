import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// `:::embed-page` with a `pageId#slug` fragment transcludes one section (the heading through the next
// same-or-higher heading), read-only. The widget fetches from the view-gated endpoint asynchronously.

test(":::embed-page with #slug transcludes just that section, not the whole page", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  // Source page with two top-level sections.
  const src = await openScratch(page, "sx-src");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Alpha\n\nalpha body here\n\n# Beta\n\nbeta body here\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(700);

  // The host page transcludes only the Beta section.
  await openScratch(page, "sx-host");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`host\n\n:::embed-page\n${src}#beta\n:::\n\nbelow\n`);
  await sleep(400);
  await page.keyboard.press("Control+End"); // caret away → the atom widget renders
  await sleep(600);

  // The transcluded fragment shows Beta (heading and body) but not Alpha's body.
  const host = page.locator("[data-pane=preview] .cm-content");
  await expect(host).toContainText("Beta", { timeout: 10000 });
  await expect(host).toContainText("beta body here");
  await expect(host).not.toContainText("alpha body here");
});

// An unknown slug renders the same placeholder as a denied page, so it reveals nothing.
test(":::embed-page with an unknown #slug renders the denied placeholder (no section oracle)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const src = await openScratch(page, "sx-src2");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Only Section\n\nbody\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(700);

  await openScratch(page, "sx-host2");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`host\n\n:::embed-page\n${src}#no-such-section\n:::\n\nbelow\n`);
  await sleep(400);
  await page.keyboard.press("Control+End");
  await sleep(600);
  await expect(page.getByTestId("macro-embed-page-denied")).toBeVisible({ timeout: 10000 });
});

// A block-reference `^id` marker is hidden in the live display (revealed on the caret line), and
// `:::embed-page pageId#^id` transcludes just that block.
test(":::embed-page with #^id transcludes just that block and hides the ^id marker", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const src = await openScratch(page, "sx-block-src");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Alpha\n\nalpha para\n\ntarget block body ^myblk\n\nmore text\n");
  await sleep(300);
  await page.keyboard.press("Control+End"); // caret off the marker line, so the ` ^myblk` marker hides
  await sleep(300);
  // The marker is hidden in the rendered text.
  const host0 = page.locator("[data-pane=preview] .cm-content");
  await expect(host0).toContainText("target block body");
  await expect(host0).not.toContainText("^myblk");
  await page.getByTestId("publish-page").click();
  await sleep(700);

  // The host page transcludes only that block via #^id.
  await openScratch(page, "sx-block-host");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`host\n\n:::embed-page\n${src}#^myblk\n:::\n\nbelow\n`);
  await sleep(400);
  await page.keyboard.press("Control+End");
  await sleep(600);
  const host = page.locator("[data-pane=preview] .cm-content");
  await expect(host).toContainText("target block body", { timeout: 10000 });
  await expect(host).not.toContainText("alpha para"); // only the one block
  await expect(host).not.toContainText("^myblk"); // the marker is stripped from the transcluded block
});

// "Copy block reference" in the context menu appends a ` ^id` marker if needed and copies `pageId#^id`,
// which transcludes exactly that block elsewhere.
test("Copy block reference appends ^id and copies a pageId#^id ref that transcludes the block", async ({ browser }) => {
  const ctx = await newContext(browser);
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
  const page = await ctx.newPage();
  const src = await openScratch(page, "sx-copyref-src");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("first para\n\ncopy this block\n\nlast para\n");
  await sleep(300);
  // Right-click the middle paragraph (caret placed there first).
  await page.getByText("copy this block", { exact: false }).click();
  await sleep(150);
  await page.getByText("copy this block", { exact: false }).click({ button: "right" });
  await expect(page.getByTestId("context-menu")).toBeVisible();
  await expect(page.getByTestId("ctx-item-copyblockref")).toBeVisible();
  await page.getByTestId("ctx-item-copyblockref").click();
  await sleep(250);
  // The clipboard holds `<src>#^<id>` and the marker was appended to the block's line.
  const ref = await page.evaluate(() => navigator.clipboard.readText());
  expect(ref).toMatch(new RegExp(`^${src}#\\^[a-z0-9-]{3,24}$`));
  // Publish so the marker is in published_md, which transclusion reads.
  await page.getByTestId("publish-page").click();
  await sleep(700);

  // Transclude via the copied ref on a host page: just that block.
  await openScratch(page, "sx-copyref-host");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`host top\n\n:::embed-page\n${ref}\n:::\n\nhost bottom\n`);
  await sleep(400);
  await page.keyboard.press("Control+End");
  await sleep(600);
  const host = page.locator("[data-pane=preview] .cm-content");
  await expect(host).toContainText("copy this block", { timeout: 10000 });
  await expect(host).not.toContainText("first para");
  await expect(host).not.toContainText("last para");
});

// Transcluded content lines up with ordinary paragraphs: the embed needs the same 6px left padding as
// `.cm-line`. The painted glyph x is measured with a Range, since the box edge differs by that padding.
test("transcluded content aligns with normal body text (no 6px left drift)", async ({ browser }) => {
  // 820px is narrow but still desktop chrome (mobile below 768), and the drift is a fixed 6px.
  const page = await (await newContext(browser, { viewport: { width: 820, height: 800 } })).newPage();
  const src = await openScratch(page, "sx-align-src");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Section\n\nembedded body text\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(700);

  await openScratch(page, "sx-align-host");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`normal paragraph line\n\n:::embed-page\n${src}\n:::\n\n`);
  await sleep(400);
  await page.keyboard.press("Control+End");
  await sleep(700);

  // Painted x of the first text node containing `needle`.
  const glyphLeft = (needle: string) => page.evaluate((needle) => {
    const walk = document.createTreeWalker(document.querySelector("[data-pane=preview] .cm-content")!, NodeFilter.SHOW_TEXT);
    let n: Node | null;
    while ((n = walk.nextNode())) {
      if ((n.textContent ?? "").includes(needle)) {
        const r = document.createRange();
        r.selectNodeContents(n);
        return r.getBoundingClientRect().left;
      }
    }
    return -1;
  }, needle);

  const normalX = await glyphLeft("normal paragraph line");
  const embedX = await glyphLeft("embedded body text");
  expect(normalX).toBeGreaterThan(0);
  expect(embedX).toBeGreaterThan(0);
  // A missing padding shows as ~6px.
  expect(Math.abs(embedX - normalX), `embed glyph left ${embedX} should match normal ${normalX} (±1px)`).toBeLessThanOrEqual(1);
});
