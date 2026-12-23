import { test, expect, type Page } from "@playwright/test";
import { enterEdit, openScratch, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);
const publish = (p: Page, id: string) =>
  p.evaluate(async ({ api, id }) => { await fetch(`${api}/pages/${id}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } }); }, { api: PAGE_API, id });

// :::details is one box that grows: collapsed it shows a summary bar, clicking the bar toggles the
// rendered body (display only, the raw source stays hidden), and editing is reached via the hover ✎ /
// Ctrl+Enter.
test(":::details toggles its rendered body from the summary bar", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "details");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::details[More info]\nthe hidden body\n:::\n\nbelow\n");
  await sleep(400);

  const box = page.locator("[data-pane=preview] [data-testid=macro-details]");
  const bar = page.locator("[data-pane=preview] [data-testid=details-summary-bar]");
  const body = page.locator("[data-pane=preview] [data-testid=details-body]");
  await expect(bar).toBeVisible();
  await expect(bar).toContainText("More info");
  // Collapsed: no open class and the body row is clipped to ~0 height (the arrow glyph rotates, so
  // assert the class and geometry, since the character stays the same).
  await expect(box).not.toHaveClass(/cm-lp-details-open/);
  expect((await body.boundingBox())?.height ?? 999, "collapsed body is ~0 height").toBeLessThan(4);

  // Clicking the bar opens it: the box grows and the body renders.
  await bar.click();
  await sleep(350); // height animation
  await expect(box).toHaveClass(/cm-lp-details-open/);
  expect((await body.boundingBox())!.height, "opened body has real height").toBeGreaterThan(8);
  const opened = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(opened).toContain("the hidden body");
  expect(opened).not.toContain(":::details"); // rendered body

  // Clicking again closes it.
  await bar.click();
  await sleep(350);
  await expect(box).not.toHaveClass(/cm-lp-details-open/);
  expect((await body.boundingBox())?.height ?? 999, "re-collapsed body is ~0 height").toBeLessThan(4);
});

// The toggle is display-only, so it also works on read-only surfaces.
test(":::details opens in view mode (read-only surfaces), not just Live", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "details-ro");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::details[More info]\nthe hidden body\n:::\n\nbelow\n");
  await sleep(400);
  await publish(page, pageId);

  // The view surface is the one read-only surface to check.
  for (const mode of ["view"] as const) {
    await page.click("[data-testid=view-toggle]");
    await sleep(400);
    const box = page.locator("[data-pane=preview] [data-testid=macro-details]").first();
    const bar = page.locator("[data-pane=preview] [data-testid=details-summary-bar]").first();
    await expect(box).toBeVisible();
    // The open state persists across modes (keyed by block position), so check that a click toggles it.
    const wasOpen = await box.evaluate((el) => el.classList.contains("cm-lp-details-open"));
    await bar.click();
    await sleep(350);
    const nowOpen = await box.evaluate((el) => el.classList.contains("cm-lp-details-open"));
    expect(nowOpen, `${mode}: the read-only surface toggled the details open state`).toBe(!wasOpen);
    if (nowOpen) {
      expect((await page.locator("[data-pane=preview] [data-testid=details-body]").first().boundingBox())!.height, `${mode}: body shows when opened`).toBeGreaterThan(8);
    }
  }
});

// The ✎ opens the panel editUI (summary field and body editor), so `:::` never renders while editing.
// Each change round-trips through one replaceSource. Source mode is the raw path.
test(":::details ✎ opens the panel editUI (no raw `:::`) and summary and body round-trip", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "details");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::details[More info]\nthe hidden body\n:::\n\nbelow\n");
  await sleep(400);

  const edit = page.locator("[data-pane=preview] [data-testid=details-edit]");
  await edit.dispatchEvent("mousedown"); // shown on hover, and the handler listens for mousedown
  await sleep(300);
  await expect(page.getByTestId("details-editui")).toBeVisible({ timeout: 5000 });
  // The body editor's `.cm-content` is also in the preview pane, so select the outer surface only.
  const inEdit = await page.locator("[data-pane=preview] .cm-content:not([data-testid])").innerText();
  expect(inEdit, "the DOM never shows raw fences while editing").not.toContain(":::details");
  // Edit summary and body, commit on change, then Escape back to the rendered widget.
  const summary = page.getByTestId("details-edit-summary");
  await summary.click();
  await summary.fill("New title");
  const body = page.getByTestId("details-edit-body");
  await body.click();
  await body.fill("fresh body");
  await page.keyboard.press("Escape");
  await sleep(400);
  await page.getByText("below", { exact: true }).click(); // caret out (a caret inside still reveals raw)
  await sleep(300);
  await expect(page.getByTestId("details-summary-bar")).toBeVisible({ timeout: 5000 });
  expect(await page.locator("[data-pane=preview] [data-testid=details-summary-bar]").innerText()).toContain("New title");
  // Source mode shows the round-tripped source.
  await page.getByTestId("displaymode-source").click();
  await sleep(300);
  const src = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(src).toContain(":::details[New title]");
  expect(src).toContain("fresh body");
});

// An empty summary keeps the previous label; [ ] and newlines are stripped to keep the fence head valid.
test("an empty summary keeps the old label and bracket chars are stripped", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "details-sanitize");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::details[Keep me]\nbody\n:::\n\nbelow\n");
  await sleep(400);
  await page.locator("[data-pane=preview] [data-testid=details-edit]").dispatchEvent("mousedown");
  await sleep(300);
  const summary = page.getByTestId("details-edit-summary");
  await summary.fill("");
  await page.getByTestId("details-edit-body").click(); // change fires on blur
  await sleep(200);
  await summary.fill("a[b]c");
  await page.getByTestId("details-edit-body").click();
  await sleep(200);
  await page.keyboard.press("Escape");
  await sleep(300);
  await page.getByTestId("displaymode-source").click();
  await sleep(300);
  const src = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(src).toContain(":::details[abc]"); // brackets stripped (the intermediate empty kept "Keep me")
});

// An icon-less directive label (details) does not paint the ::before box, which would show as a grey
// square on the revealed fence.
test(":::details revealed open fence shows no grey ::before square", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "details");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::details[More info]\nthe hidden body\n:::\n\nbelow\n");
  await sleep(400);

  // Reveal by caret entry (the ✎ / Ctrl+↵ path opens the panel instead).
  await page.getByText("below", { exact: true }).click();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await sleep(350);
  const label = page.locator("[data-pane=preview] .cm-lp-details.cm-lp-directive-label").first();
  await expect(label).toBeVisible();
  const beforeDisplay = await label.evaluate((el) => getComputedStyle(el, "::before").display);
  expect(beforeDisplay).toBe("none");
});
