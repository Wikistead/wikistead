import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// mermaid and plantuml follow the callout edit routing:
//   - a bare caret inside (a click or a vim motion) reveals the raw, vim-editable source
//   - Ctrl+Enter and the ✎ button both open the rich editUI (source editor and live preview)
test("mermaid reveals raw on caret-in and opens the editUI from Ctrl+Enter or ✎", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "raw-vs-editui");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```mermaid\ngraph TD\nA-->B\n```\nbot\n");
  await sleep(600);

  // Caret off the block: it renders as an atom.
  await page.getByText("bot").click();
  await sleep(200);
  await expect(page.getByTestId("macro-mermaid").first()).toBeVisible();
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).not.toContain("```mermaid");
  await expect(page.getByTestId("mermaid-edit-src")).toHaveCount(0);

  // A caret inside (click) reveals the raw fence while the editUI stays closed.
  await page.getByTestId("macro-mermaid").first().click();
  await sleep(250);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("```mermaid");
  await expect(page.getByTestId("mermaid-edit-src")).toHaveCount(0);

  // Ctrl+Enter opens the editUI.
  await page.keyboard.press("Control+Enter");
  await sleep(300);
  await expect(page.getByTestId("mermaid-edit-src")).toHaveCount(1);
  expect(await page.getByTestId("mermaid-edit-src").textContent()).toContain("graph TD"); // CM6 content

  // Done re-renders the atom, then the ✎ button opens the same editUI.
  await page.getByTestId("editui-done").click({ force: true });
  await sleep(400);
  await expect(page.getByTestId("macro-mermaid").first()).toBeVisible();
  await page.getByTestId("macro-mermaid").first().hover();
  await sleep(120);
  await page.getByTestId("macro-edit").first().click({ force: true });
  await sleep(300);
  await expect(page.getByTestId("mermaid-edit-src")).toHaveCount(1); // the editUI source editor
  expect(await page.getByTestId("mermaid-edit-src").textContent()).toContain("graph TD"); // CM6 content
});

// plantuml uses the same routing.
test("plantuml reveals raw on caret-in and opens the editUI from Ctrl+Enter or ✎", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "plantuml-raw-vs-editui");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```plantuml\n@startuml\nA -> B\n@enduml\n```\nbot\n");
  await sleep(500);

  // Caret off: rendered as the atom (a degraded code block).
  await page.getByText("bot").click();
  await sleep(200);
  await expect(page.getByTestId("macro-plantuml").first()).toBeVisible();
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).not.toContain("```plantuml");
  await expect(page.getByTestId("plantuml-edit-src")).toHaveCount(0);

  // A caret inside reveals the raw fence.
  await page.getByTestId("macro-plantuml").first().click();
  await sleep(250);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("```plantuml");
  await expect(page.getByTestId("plantuml-edit-src")).toHaveCount(0);

  // Ctrl+Enter opens the editUI source editor.
  await page.keyboard.press("Control+Enter");
  await sleep(300);
  await expect(page.getByTestId("plantuml-edit-src")).toHaveCount(1);
  expect(await page.getByTestId("plantuml-edit-src").textContent()).toContain("@startuml"); // CM6 content

  // Done returns to the atom, and the ✎ button opens the same editUI.
  await page.getByTestId("editui-done").click({ force: true });
  await sleep(400);
  await page.getByTestId("macro-plantuml").first().hover();
  await sleep(120);
  await page.getByTestId("macro-edit").first().click({ force: true });
  await sleep(250);
  await expect(page.getByTestId("plantuml-edit-src")).toHaveCount(1);
  expect(await page.getByTestId("plantuml-edit-src").textContent()).toContain("@startuml"); // CM6 content
});
