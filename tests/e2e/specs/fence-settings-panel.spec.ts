import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The code fence settings panel: writing the info string, surviving edits, and opening from the
// keyboard, hover button and context menu. It lives in CodeMirror's tooltip layer.

const docText = (p: Page) => p.evaluate(() => {
  const ed = document.querySelector("[data-pane=preview] .cm-editor") as { cmView?: { view?: unknown } } | null;
  const view = (ed?.cmView?.view ?? (document.querySelector("[data-pane=preview] .cm-content") as { cmTile?: { view?: unknown } } | null)?.cmTile?.view) as
    { state: { doc: { toString(): string } } };
  return view.state.doc.toString();
});

async function openPanel(page: Page) {
  await page.getByText("const a = 1", { exact: true }).click({ button: "right" });
  await expect(page.getByTestId("ctx-item-codesettings")).toBeVisible({ timeout: 8000 });
  await page.getByTestId("ctx-item-codesettings").click();
  await expect(page.getByTestId("fence-settings-panel")).toBeVisible({ timeout: 8000 });
}

test("the settings panel writes the standard info string, leaving the body alone", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `fence-panel-write-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```ts\nconst a = 1\n```\n\nbelow\n");
  await sleep(600);

  await openPanel(page);

  // Controls are seeded from the macro's read().
  await expect(page.getByTestId("macro-setting-lang")).toHaveValue("ts");
  await expect(page.getByTestId("macro-setting-showLineNumbers")).not.toBeChecked();

  // A change lands as one edit of the opening line.
  await page.getByTestId("macro-setting-title").fill("app.ts");
  await page.getByTestId("macro-setting-title").blur();
  await sleep(300);
  await page.getByTestId("macro-setting-showLineNumbers").check();
  await sleep(400);

  const doc = await docText(page);
  expect(doc, "the info string carries the standard attributes").toContain('```ts title="app.ts" showLineNumbers');
  expect(doc, "the body is untouched").toContain("const a = 1");
  expect(doc.split("\n").filter((l) => l.startsWith("```")), "still exactly one fence pair").toHaveLength(2);
});

test("the panel survives a document change", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `fence-panel-survive-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```ts\nconst a = 1\n```\n\nbelow\n");
  await sleep(600);

  await openPanel(page);
  // A setting write is a document change, and the panel must survive it.
  await page.getByTestId("macro-setting-showLineNumbers").check();
  await sleep(500);
  await expect(page.getByTestId("fence-settings-panel"), "panel survived the edit").toBeVisible();

  // The right-click counts as an outside click and closes the panel. The menu item reopens it.
  await page.getByText("const a = 1", { exact: true }).click({ button: "right" });
  await expect(page.getByTestId("fence-settings-panel"), "right-click closed it").toHaveCount(0);
  await page.getByTestId("ctx-item-codesettings").click();
  await sleep(300);
  await expect(page.getByTestId("fence-settings-panel"), "menu reopens it").toBeVisible();
});

// Keyboard (Mod-Alt-Enter) and a hover button also open the panel; × and Escape close it.
test("the panel opens by keyboard or hover button and closes by × or Escape", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `fence-panel-open-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```ts\nconst a = 1\n```\n\nbelow\n");
  await sleep(600);

  // Keyboard: caret in the fence body.
  await page.getByText("const a = 1", { exact: true }).click();
  await page.keyboard.press("Control+Alt+Enter");
  await expect(page.getByTestId("fence-settings-panel"), "keyboard opened the settings").toBeVisible({ timeout: 8000 });

  // A keyboard open focuses the panel, so Escape closes it.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("fence-settings-panel"), "Escape closes it").toHaveCount(0);

  // Move in steps so CodeMirror's mousemove-based hover detection fires.
  await page.mouse.move(2, 2);
  await sleep(150);
  const codeBox = (await page.getByText("const a = 1", { exact: true }).boundingBox())!;
  await page.mouse.move(codeBox.x + 5, codeBox.y + codeBox.height / 2, { steps: 6 });
  const hint = page.getByTestId("fence-settings-hint");
  await expect(hint, "hover button shown").toBeVisible({ timeout: 8000 });
  await hint.click();
  await expect(page.getByTestId("fence-settings-panel"), "hover button opens it").toBeVisible({ timeout: 8000 });

  await page.getByTestId("fence-settings-close").click();
  await expect(page.getByTestId("fence-settings-panel"), "× closes it").toHaveCount(0);
});

// A bare ``` fence (no info string) supports all three ways in, and the language can be set from empty.
test("a bare ``` fence opens the settings by keyboard, menu and hover", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `fence-panel-bare-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```\nbare body line\n```\n\nbelow\n");
  await sleep(600);

  // Keyboard.
  await page.getByText("bare body line", { exact: true }).click();
  await page.keyboard.press("Control+Alt+Enter");
  await expect(page.getByTestId("fence-settings-panel"), "keyboard works on a bare fence").toBeVisible({ timeout: 8000 });
  // The language starts empty.
  await expect(page.getByTestId("macro-setting-lang")).toHaveValue("");
  await page.getByTestId("macro-setting-lang").selectOption("ts");
  await sleep(400);
  const doc = await docText(page);
  expect(doc, "the language landed on the opening fence").toContain("```ts");
  expect(doc, "the body is untouched").toContain("bare body line");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("fence-settings-panel")).toHaveCount(0);

  // Reset the language so the fence is bare again.
  await page.getByTestId("macro-setting-lang").waitFor({ state: "detached" });
  await page.getByText("bare body line", { exact: true }).click();
  await page.keyboard.press("Control+Alt+Enter");
  await page.getByTestId("macro-setting-lang").selectOption("");
  await sleep(400);
  await page.keyboard.press("Escape");

  // Context menu.
  await page.getByText("bare body line", { exact: true }).click({ button: "right" });
  await expect(page.getByTestId("ctx-item-codesettings"), "the context-menu item exists on a bare fence").toBeVisible({ timeout: 8000 });
  await page.keyboard.press("Escape");
  await sleep(200);

  // Hover button.
  await page.mouse.move(2, 2);
  await sleep(150);
  const codeBox = (await page.getByText("bare body line", { exact: true }).boundingBox())!;
  await page.mouse.move(codeBox.x + 5, codeBox.y + codeBox.height / 2, { steps: 6 });
  await expect(page.getByTestId("fence-settings-hint"), "the hover ✎ appears on a bare fence").toBeVisible({ timeout: 8000 });
});

test("a ~~~ fence resolves too", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `fence-panel-tilde-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("~~~\ntilde body line\n~~~\n\nbelow\n");
  await sleep(600);

  await page.getByText("tilde body line", { exact: true }).click();
  await page.keyboard.press("Control+Alt+Enter");
  await expect(page.getByTestId("fence-settings-panel"), "keyboard works on a bare ~~~ fence").toBeVisible({ timeout: 8000 });
  await expect(page.getByTestId("macro-setting-lang")).toHaveValue("");
});
