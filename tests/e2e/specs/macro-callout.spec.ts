import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// ::: container directives. A typed callout (:::note/info/tip/warning/danger) renders as a panel widget:
// with the caret outside, a flex panel (large icon, title, nested Markdown body), and with the caret inside,
// the raw ::: source. Unknown types fall back to note, and lookup is case-insensitive.
test(":::note directive: panel widget, nested Markdown and round trip", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "callout");
  await enterEdit(page);

  await page.click("[data-pane=preview] .cm-content");
  for (const line of [":::note", "Heads up **bold** inside.", ":::", "", "below the callout"]) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  await sleep(400);

  // The caret is below, so the callout renders as one panel widget.
  const panel = page.locator("[data-pane=preview] .cm-lp-callout-panel").first();
  await expect(panel).toBeVisible();
  // The body stays Markdown: **bold** renders as <strong>.
  await expect(panel.locator(".cm-lp-callout-panel-body strong")).toContainText("bold");
  const visible = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(visible).toContain("Heads up");
  expect(visible).not.toContain(":::note");

  // Round trip: enter the panel, then the caret on the opening fence reveals the ::: source.
  await panel.click();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Home");
  await sleep(250);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain(":::note");
});

// Each type has its own modifier class, a large icon column and a [label] title in a flex panel.
test(":::warning[label] renders the warning panel with an icon column and title", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "callout-warning");
  await enterEdit(page);

  await page.click("[data-pane=preview] .cm-content");
  for (const line of [":::warning[Server down]", "body text", ":::", "", "after"]) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  await sleep(400);

  const panel = page.locator("[data-pane=preview] .cm-lp-callout-warning.cm-lp-callout-panel").first();
  await expect(panel).toBeVisible();
  // The label becomes the panel title, set via textContent.
  const title = panel.locator(".cm-lp-callout-panel-title");
  await expect(title).toHaveAttribute("data-label", "Server down");
  await expect(title).toHaveText("Server down");
  // The icon column has the masked Lucide SVG (mask-image is not "none").
  const icon = panel.locator(".cm-lp-callout-panel-icon");
  await expect(icon).toHaveAttribute("data-icon", "triangle-alert");
  const mask = await icon.evaluate((el) => getComputedStyle(el).maskImage || getComputedStyle(el).webkitMaskImage);
  expect(mask).toContain("svg"); // a mask-image SVG data URI is set
  // A large icon column (~1.75em, about 28px) beside the main column in a flex row.
  const geo = await icon.evaluate((el) => ({ w: parseFloat(getComputedStyle(el).width) }));
  expect(geo.w).toBeGreaterThan(18);
  const display = await panel.evaluate((el) => getComputedStyle(el).display);
  expect(display).toBe("flex"); // one flex panel for the whole block
  const visible = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(visible).not.toContain(":::warning[Server down]"); // raw hidden (no linkification)
});

// An unknown type falls back to a note callout (as in Obsidian).
test(":::foobar (unknown type) falls back to a note callout panel", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "callout-fallback");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  for (const line of [":::foobar", "unknown type body", ":::", "", "after"]) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  await sleep(400);
  await expect(page.locator("[data-pane=preview] .cm-lp-callout-note.cm-lp-callout-panel").first()).toBeVisible();
});

// The type id is case-insensitive.
test(":::WARNING is case-insensitive (renders the warning panel)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "callout-case");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  for (const line of [":::WARNING", "shouty", ":::", "", "after"]) {
    await page.keyboard.type(line);
    await page.keyboard.press("Enter");
  }
  await sleep(400);
  await expect(page.locator("[data-pane=preview] .cm-lp-callout-warning.cm-lp-callout-panel").first()).toBeVisible();
});
