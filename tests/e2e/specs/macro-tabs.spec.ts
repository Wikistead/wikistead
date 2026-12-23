import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// ::::tabs renders as a block-widget atom with a tab bar and only the active panel. Switching tabs is
// display-only (no doc write).
test("::::tabs shows the active panel, switches display-only, and edits in an inline island", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tabs");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::tabs\n:::tab[One]\nfirst **a**\n:::\n:::tab[Two]\nsecond panel\n:::\n::::\n\nbelow\n");
  await sleep(400);

  const widget = page.locator("[data-pane=preview] [data-testid=macro-tabs]");
  await expect(widget).toBeVisible();
  expect(await widget.locator(".cm-lp-tab").count()).toBe(2);
  await expect(widget.locator(".cm-lp-tabpanel-active")).toContainText("first"); // first tab active by default
  await expect(widget.locator("strong")).toContainText("a"); // inner md rendered (S0)

  // Click the second tab: the panel switches, the widget stays rendered and no raw source shows.
  await widget.locator(".cm-lp-tab", { hasText: "Two" }).click();
  await sleep(150);
  await expect(widget.locator(".cm-lp-tabpanel-active")).toContainText("second panel");
  await expect(widget).toBeVisible();
  expect(await page.locator("[data-pane=preview] .cm-content").first().innerText()).not.toContain("::::tabs");

  // Clicking the active panel mounts an inline CM6 island in it (no raw reveal).
  await widget.locator(".cm-lp-tabpanel-active").click();
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=slot-edit-src]")).toBeVisible();
  await expect(page.locator("[data-pane=preview] [data-testid=macro-tabs]")).toBeVisible();
  await expect(page.locator("[data-pane=preview] [data-testid=layout-edit]")).toHaveCount(0); // no separate edit panel
});

// Edit a tab's panel in the inline island (commit on blur), then add a tab with the inline ＋: the edit
// survives the structural change.
test("the inline island edits the active tab and the edit survives adding a tab", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tabs-island");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::tabs\n:::tab[One]\nalpha\n:::\n:::tab[Two]\nbeta\n:::\n::::\n\nbelow\n");
  await sleep(400);
  await page.getByText("below").click(); await sleep(200); // caret out so the widget renders

  // Switch to the second tab and edit its panel.
  await page.locator("[data-pane=preview] [data-testid=macro-tabs] .cm-lp-tab", { hasText: "Two" }).click();
  await sleep(150);
  await page.locator("[data-pane=preview] [data-testid=macro-tabs] .cm-lp-tabpanel-active").click();
  await sleep(300);
  const src = page.locator("[data-pane=preview] [data-testid=slot-edit-src]");
  await expect(src).toBeVisible();
  await expect(src).toContainText("beta"); // the island holds the active tab's body only
  await src.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.type("beta-edited");
  await page.getByText("below").click(); // blur commits
  await sleep(400);

  // Add a third tab with the inline ＋; the edited tab survives.
  await page.locator("[data-pane=preview] [data-testid=macro-tabs]").hover();
  await sleep(150);
  await page.locator("[data-pane=preview] [data-testid=layout-add-tab]").click({ force: true });
  await sleep(400);
  await page.getByText("below").click();
  await sleep(200);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-tabs] .cm-lp-tab")).toHaveCount(3);
  await page.locator("[data-pane=preview] [data-testid=macro-tabs] .cm-lp-tab", { hasText: "Two" }).click();
  await expect(page.locator("[data-pane=preview] [data-testid=macro-tabs] .cm-lp-tabpanel-active")).toContainText("beta-edited");
});

// A tab panel's Markdown goes through the sanitizer (textContent and an allowlist), as for ::::columns, so
// raw HTML is literal text and <script>/<img onerror> make no element.
test("::::tabs content is sanitized: <script>/<img onerror> in a panel make no element", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tabs-xss");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::tabs\n:::tab[One]\n<script>alert(1)</script> <img src=x onerror=alert(1)>\n:::\n:::tab[Two]\nok\n:::\n::::\n\nbelow\n");
  await sleep(400);
  const widget = page.locator("[data-pane=preview] [data-testid=macro-tabs]");
  await expect(widget).toBeVisible();
  expect(await widget.locator("script").count()).toBe(0); // literal text, so no script element exists
  expect(await widget.locator("img").count()).toBe(0);    // no img → no onerror to fire
});
