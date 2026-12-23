import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Nested editors, in the real DOM (factory parity is in nested-editor-factory.test.ts): host-only CSS
// applies to the top-level .cm-content only, switching tabs commits an open slot island, and the layout
// × brightens on hover.

const content = (p: any) => p.locator("[data-pane=preview] .cm-content").first().innerText();

test("only the top-level .cm-content keeps clearances and the reading column", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "nested-css-scope"); await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n::::columns\n:::column\nAAA\n:::\n:::column\nBBB\n:::\n::::\n\nbot\n");
  await sleep(700);
  await page.getByText("bot").click(); await sleep(200);

  // The top-level surface keeps the floating-controls room (72px) and the 740px reading column.
  const outer = await page.evaluate(() => {
    const el = document.querySelector("[data-pane=preview] .lp-editor-host > .cm-editor > .cm-scroller > .cm-content") as HTMLElement;
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { paddingBottom: cs.paddingBottom, maxWidth: cs.maxWidth };
  });
  expect(outer, "top-level .cm-content found via the direct-child chain").not.toBeNull();
  expect(outer!.paddingBottom, "outer keeps the floating-controls clearance").toBe("72px");
  expect(outer!.maxWidth, "outer keeps the reading column").toBe("740px");

  // The slot island's nested .cm-content inherits neither.
  await page.locator("[data-pane=preview] .cm-lp-column").first().click();
  await sleep(400);
  const nested = await page.evaluate(() => {
    const el = document.querySelector("[data-testid=slot-edit-island] .cm-content") as HTMLElement;
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, maxWidth: cs.maxWidth };
  });
  expect(nested, "island .cm-content found").not.toBeNull();
  expect(nested!.paddingTop, "no header-band clearance inside the island").toBe("0px");
  expect(nested!.paddingBottom, "no floating-controls clearance inside the island").toBe("0px");
  expect(nested!.maxWidth, "no reading-column measure inside the island").toBe("none");
});

test("the mermaid editUI source pane inherits no host clearance (own 6px padding only)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "nested-css-mermaid"); await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```mermaid\nflowchart TD\n```\n\nbelow\n");
  await sleep(700);
  await page.getByText("below", { exact: true }).click(); await sleep(200);
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").hover(); await sleep(150);
  await page.locator("[data-pane=preview] [data-testid=macro-edit]").first().click({ force: true });
  await sleep(400);
  const pad = await page.evaluate(() => {
    const el = document.querySelector(".cm-lp-mermaid-edit-src .cm-content") as HTMLElement;
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { top: parseFloat(cs.paddingTop), bottom: parseFloat(cs.paddingBottom) };
  });
  expect(pad, "mermaid source pane .cm-content found").not.toBeNull();
  // Its own code theme is 6px. The host clearance would be 72px.
  expect(pad!.bottom, `pane padding-bottom ${pad!.bottom}px must come from its own theme`).toBeLessThan(20);
  expect(pad!.top, `pane padding-top ${pad!.top}px must come from its own theme`).toBeLessThan(20);
});

// Switching tabs while the island is open commits its text and closes it.
test("switching tabs commits and closes the open slot island", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const errs: string[] = []; page.on("pageerror", (e) => errs.push(String(e)));
  await openScratch(page, "tab-switch-island"); await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::tabs\n:::tab[One]\nalpha\n:::\n:::tab[Two]\nbeta\n:::\n::::\n\ntail\n");
  await sleep(700);
  await page.getByText("tail", { exact: true }).click(); await sleep(200);

  // Open the island in tab One and type (no blur).
  await page.locator("[data-pane=preview] .cm-lp-tabpanel-active").first().click();
  await sleep(400);
  const island = page.locator("[data-testid=slot-edit-island]");
  await expect(island).toBeVisible();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" EDIT");
  await sleep(150);

  // Switch to tab Two: the island commits and unmounts.
  await page.locator("[data-pane=preview] .cm-lp-tab", { hasText: "Two" }).click();
  await sleep(500);
  await expect(page.locator("[data-testid=slot-edit-island]"), "island closed on tab switch").toHaveCount(0);
  const active = page.locator("[data-pane=preview] .cm-lp-tabpanel-active");
  await expect(active, "the new tab renders after the switch").toContainText("beta");

  // The text landed in tab One's body.
  await page.getByTestId("displaymode-source").click();
  await sleep(300);
  const s = await content(page);
  expect(s).toContain("alpha EDIT");
  expect(s).toContain("beta");
  expect(errs, errs.join(" | ")).toHaveLength(0);
});

// Clicking the edited tab's own header commits the island and opens the inline rename.
test("clicking the edited tab's header commits and opens rename", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tab-same-island"); await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("::::tabs\n:::tab[One]\nalpha\n:::\n:::tab[Two]\nbeta\n:::\n::::\n\ntail\n");
  await sleep(700);
  await page.getByText("tail", { exact: true }).click(); await sleep(200);
  await page.locator("[data-pane=preview] .cm-lp-tabpanel-active").first().click();
  await sleep(400);
  await expect(page.locator("[data-testid=slot-edit-island]")).toBeVisible();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" EDIT");
  await sleep(150);
  await page.locator("[data-pane=preview] .cm-lp-tab", { hasText: "One" }).click();
  await sleep(500);
  await expect(page.locator("[data-testid=slot-edit-island]"), "the island committed and closed").toHaveCount(0);
  await expect(page.getByTestId("tab-rename-input"), "the inline rename opened").toHaveCount(1);
  await page.keyboard.press("Escape");
  await sleep(300);
  await page.getByTestId("displaymode-source").click();
  await sleep(300);
  const s = await page.locator("[data-pane=preview] .cm-content").first().innerText();
  expect(s, "the island edit was committed, not discarded").toContain("alpha EDIT");
});

// The layout × brightens on hover.
test("the column × brightens on hover", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "remove-hover"); await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n::::columns\n:::column\nAAA\n:::\n:::column\nBBB\n:::\n::::\n\nbot\n");
  await sleep(700);
  await page.getByText("bot").click(); await sleep(200);
  const x = page.locator("[data-pane=preview] [data-testid=layout-remove-column]").first();
  await page.locator("[data-pane=preview] .cm-lp-column").first().hover();
  await sleep(200);
  await x.hover();
  await sleep(200);
  const filter = await x.evaluate((el) => getComputedStyle(el).filter);
  expect(filter, `hover filter is ${filter}`).toContain("brightness(1.3)");
});

// A callout typed inside the island renders as on the outer surface (shared decoration layer).
test("a callout typed inside the island renders as a callout (shared factory)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "island-nested-macro"); await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n::::columns\n:::column\nAAA\n:::\n:::column\nBBB\n:::\n::::\n\nbot\n");
  await sleep(700);
  await page.getByText("bot").click(); await sleep(200);
  await page.locator("[data-pane=preview] .cm-lp-column").first().click();
  await sleep(400);
  const island = page.locator("[data-testid=slot-edit-island]");
  await expect(island).toBeVisible();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\n\n:::note\ninner callout\n:::\nplain");
  await sleep(400);
  // The island uses the same callout panel class as the outer surface.
  await expect(island.locator(".cm-lp-callout-panel").first()).toBeVisible();
  await expect(island.locator(".cm-lp-callout-panel-body").first()).toContainText("inner callout");
});
