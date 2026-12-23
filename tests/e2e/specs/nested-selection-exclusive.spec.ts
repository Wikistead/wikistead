import { test, expect, type Page } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The outer container's atom selection and the slot island's focus are exclusive: (1) selecting the
// container and then clicking a nested macro moves the selection, and (2) the island's caret lands on
// the clicked block (position 0 would be wrong). Inside the island a clicked mermaid reveals its source
// while its sibling stays rendered.

const FIXTURE = [
  "::::columns",
  ":::column",
  "```mermaid",
  "graph TD; A-->B;",
  "```",
  "",
  "```mermaid",
  "graph TD; C-->D;",
  "```",
  ":::",
  ":::column",
  "right column text",
  ":::",
  "::::",
  "",
  "tail text below the container",
  "",
].join("\n");

async function author(page: Page): Promise<void> {
  await openScratch(page, `nested-sel-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.evaluate((text) => {
    const el = document.querySelector("[data-pane=preview] .cm-content") as { cmView?: { view?: unknown }; cmTile?: { view?: unknown } } | null;
    const view = (el?.cmView?.view ?? el?.cmTile?.view) as { state: { doc: { length: number } }; dispatch(t: unknown): void } | undefined;
    if (!view) throw new Error("no editor view to write the fixture into");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  }, FIXTURE);
  await sleep(2000); // mermaid draws async
}

const islandHead = (page: Page) =>
  page.evaluate(() => {
    type CmContent = Element & {
      cmView?: { view?: { state: { selection: { main: { head: number } }; doc: { toString(): string } } } };
      cmTile?: { view?: { state: { selection: { main: { head: number } }; doc: { toString(): string } } } };
    };
    const ic = document.querySelector(".cm-lp-slot-edit-island .cm-content") as CmContent | null;
    const v = ic?.cmView?.view ?? ic?.cmTile?.view;
    return v ? { head: v.state.selection.main.head, doc: v.state.doc.toString() } : null;
  });

async function clickSlot(page: Page, nth: number): Promise<void> {
  const slot = page.locator("[data-pane=preview] [data-mac-pos]").nth(nth);
  const box = (await slot.boundingBox())!;
  await page.mouse.click(box.x + 30, box.y + 30);
  await sleep(500);
}

async function runScenario(page: Page): Promise<void> {
  const container = page.locator("[data-pane=preview] .cm-lp-macro-wrap", { has: page.locator(".cm-lp-columns") }).first();

  // Select the container first: its atom ring shows.
  const cbox = (await container.boundingBox())!;
  await page.mouse.click(cbox.x + cbox.width - 4, cbox.y + 4);
  await sleep(300);
  await expect(container, "outer click selects the container").toHaveClass(/cm-lp-atom-sel/);

  // (1) Click the top nested macro: the selection moves.
  await clickSlot(page, 0);
  await expect(page.getByTestId("slot-edit-island"), "the slot island opened").toBeVisible();
  await expect(container, "the container's atom ring yields while the focus is inside").not.toHaveClass(/cm-lp-atom-sel/);
  await expect(container, "…dropping to the context highlight").toHaveClass(/cm-lp-nested-host/);
  expect(await page.locator("[data-pane=preview] .cm-lp-atom-sel").count(), "at most one selected block anywhere").toBeLessThanOrEqual(1);
  // The clicked block is the island's target: the caret is in the first fence.
  const topState = (await islandHead(page))!;
  expect(topState, "the island editor is live").not.toBeNull();
  expect(topState.head, "the island caret sits on the first (clicked) block").toBeLessThan(topState.doc.indexOf("C-->D"));

  // Esc closes the island and the container is selected again.
  await page.keyboard.press("Escape");
  await sleep(500);
  await expect(page.getByTestId("slot-edit-island")).toHaveCount(0);
  await expect(container, "Esc returns the selection to the container").toHaveClass(/cm-lp-atom-sel/);

  // (2) Click the bottom of the two stacked macros: it is the target.
  await clickSlot(page, 1);
  await expect(page.getByTestId("slot-edit-island")).toBeVisible();
  const bottomState = (await islandHead(page))!;
  const secondFence = bottomState.doc.indexOf("```mermaid", bottomState.doc.indexOf("A-->B"));
  expect(bottomState.head, "the island caret sits on the second (clicked) block").toBeGreaterThanOrEqual(secondFence);
  // The clicked block reveals its source and the sibling stays rendered.
  await expect(page.locator(".cm-lp-slot-edit-island .cm-lp-mermaid-fig"), "the unclicked sibling keeps its figure").toHaveCount(1);
  expect(await page.locator(".cm-lp-slot-edit-island .cm-content").innerText(), "the clicked block's source revealed").toContain("C-->D");

  // Clicking outside the container closes the island and commits.
  await page.getByText("tail text below the container").click();
  await sleep(500);
  await expect(page.getByTestId("slot-edit-island")).toHaveCount(0);
}

test("nested-macro selection is exclusive and follows the click (non-vim)", async ({ browser }) => {
  test.setTimeout(120_000);
  const page = await (await newContext(browser)).newPage();
  await author(page);
  await runScenario(page);
});

test("same exclusivity and click-targeting with vim on", async ({ browser }) => {
  test.setTimeout(120_000);
  const page = await (await newContext(browser)).newPage();
  await author(page);
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await runScenario(page);
});
