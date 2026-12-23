import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Ctrl+Enter on a container opens a slot and keeps the raw fences hidden. Columns opens the
// first column, tabs opens the visible tab.

const docText = (p: Page) => p.evaluate(() => {
  const ed = document.querySelector("[data-pane=preview] .cm-editor") as { cmView?: { view?: unknown } } | null;
  const view = (ed?.cmView?.view ?? (document.querySelector("[data-pane=preview] .cm-content") as { cmTile?: { view?: unknown } } | null)?.cmTile?.view) as
    { state: { doc: { toString(): string } } };
  return view.state.doc.toString();
});

const TABS = "::::tabs\n:::tab[One]\nfirst tab body\n:::\n:::tab[Two]\nsecond tab body\n:::\n::::\n\nbelow\n";
const COLUMNS = "::::columns\n:::column\nleft body\n:::\n:::column\nright body\n:::\n::::\n\nbelow\n";

async function ready(browser: import("@playwright/test").Browser, body: string, label: string) {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `container-enter-${label}-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(body);
  await sleep(900);
  await page.getByText("below", { exact: true }).click(); // caret off the container so it renders
  await sleep(400);
  return page;
}

test("Ctrl+Enter on columns opens the first column", async ({ browser }) => {
  const page = await ready(browser, COLUMNS, "columns");
  // Place the caret with the keyboard: clicking a slot opens the island by itself.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await sleep(300);
  await page.keyboard.press("Control+Enter");
  await sleep(600);

  const island = page.getByTestId("slot-edit-island");
  await expect(island, "the island opened rather than the raw fences").toBeVisible({ timeout: 8000 });
  // The island is a nested .cm-content, so check the outer surface only.
  await expect(page.locator("[data-pane=preview] .lp-editor-host > .cm-editor > .cm-scroller > .cm-content")).not.toContainText(":::column");

  await page.keyboard.type("XX");
  await page.getByText("below", { exact: true }).click(); // blur commits
  await sleep(700);
  const doc = await docText(page);
  expect(doc, "typing landed in the first column").toMatch(/:::column\n[^:]*XX[^:]*\n:::\n:::column\nright body/);
});

test("Ctrl+Enter on tabs opens the visible tab", async ({ browser }) => {
  const page = await ready(browser, TABS, "tabs");
  // The selected tab is display-only state that entry must follow.
  await page.getByRole("button", { name: "Two" }).click();
  await sleep(400);
  await expect(page.getByText("second tab body")).toBeVisible();

  await page.click("[data-pane=preview] .cm-content"); // focus without landing in a slot
  await page.getByText("below", { exact: true }).click();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await sleep(300);
  await page.keyboard.press("Control+Enter");
  await sleep(600);

  await expect(page.getByTestId("slot-edit-island")).toBeVisible({ timeout: 8000 });
  await page.keyboard.type("YY");
  await page.getByText("below", { exact: true }).click();
  await sleep(700);

  const doc = await docText(page);
  expect(doc, "typing landed in the visible tab").toMatch(/:::tab\[Two\]\n[^:]*YY/);
  expect(doc, "first tab untouched").toContain("first tab body");
});
