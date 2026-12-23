import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// ::::columns renders as a side-by-side block-widget atom whose :::column items use the sanitized
// Markdown renderer. insertText is paste-like, so auto-pairing does not alter the ::: fences.
test("::::columns renders side by side and a slot is edited in an inline island", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "columns");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::columns\n:::column\nLeft **bold**\n:::\n:::column\nRight side\n:::\n::::\n\nbelow\n");
  await sleep(400);

  const widget = page.locator("[data-pane=preview] [data-testid=macro-columns]");
  await expect(widget).toBeVisible();
  expect(await widget.locator(".cm-lp-column").count()).toBe(2);
  await expect(widget.locator("strong")).toContainText("bold"); // inner Markdown rendered
  await expect(widget.locator(".cm-lp-column").nth(1)).toContainText("Right side");
  // The ::: fences are hidden while the widget renders (the caret is at "below").
  expect(await page.locator("[data-pane=preview] .cm-content").first().innerText()).not.toContain("::::columns");

  // Clicking a slot mounts an inline CM6 editor in that cell (no raw reveal), so the other column stays
  // rendered beside it.
  await widget.locator(".cm-lp-column").first().click();
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=slot-edit-src]")).toBeVisible();
  await expect(page.locator("[data-pane=preview] [data-testid=macro-columns]")).toBeVisible(); // layout preserved
  await expect(page.locator("[data-pane=preview] .cm-lp-column")).toContainText("Right side"); // the other slot renders
  // No separate edit panel.
  await expect(page.locator("[data-pane=preview] [data-testid=layout-edit]")).toHaveCount(0);
});

// Edit a column in the inline editor (commit on blur), then add a third column with the inline ＋; the
// edit survives the structural change.
test("the inline island edits a column and the edit survives adding a column", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "columns-island");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::columns\n:::column\nleft\n:::\n:::column\nright\n:::\n::::\n\nbelow\n");
  await sleep(400);
  await page.getByText("below").click(); await sleep(200); // caret out so the widget renders

  // Edit the first column in the inline island.
  await page.locator("[data-pane=preview] [data-testid=macro-columns] .cm-lp-column").first().click();
  await sleep(300);
  const src = page.locator("[data-pane=preview] [data-testid=slot-edit-src]");
  await expect(src).toBeVisible();
  await src.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.type("left-edited");
  await page.getByText("below").click(); // blur commits
  await sleep(400);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-columns] .cm-lp-column").first()).toContainText("left-edited");

  // Add a third column. The edited first column survives.
  await page.locator("[data-pane=preview] [data-testid=macro-columns]").hover();
  await sleep(150);
  await page.locator("[data-pane=preview] [data-testid=layout-add-column]").click({ force: true });
  await sleep(400);
  await page.getByText("below").click();
  await sleep(200);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-columns] .cm-lp-column")).toHaveCount(3);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-columns] .cm-lp-column").first()).toContainText("left-edited");
});

test("::::columns inner content is sanitized: a <script> in a column makes no script element", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "columns-xss");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::columns\n:::column\n<script>alert(1)</script>\n:::\n:::column\nok\n:::\n::::\n\nbelow\n");
  await sleep(400);
  const widget = page.locator("[data-pane=preview] [data-testid=macro-columns]");
  await expect(widget).toBeVisible();
  expect(await widget.locator("script").count()).toBe(0); // rendered as literal text, so no element exists
});
