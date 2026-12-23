import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";

const docText = (p: Page) => p.evaluate(() => {
  const ed = document.querySelector("[data-pane=preview] .cm-editor") as { cmView?: { view?: unknown } } | null;
  const view = (ed?.cmView?.view ?? (document.querySelector("[data-pane=preview] .cm-content") as { cmTile?: { view?: unknown } } | null)?.cmTile?.view) as
    { state: { doc: { toString(): string } } };
  return view.state.doc.toString();
});

// Closing the panel with the mouse keeps the typed title, and a fence with no language does not read
// its first attribute as the language.
async function seedBareFence(page: Page) {
  await openScratch(page, `fence-title-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```\nconst a = 1\n```\n\nbelow\n");
  await sleep(600);
}

test("a typed title survives closing the panel with the mouse", async ({ page }) => {
  await seedBareFence(page);
  await page.getByText("const a = 1", { exact: true }).click({ button: "right" });
  await expect(page.getByTestId("ctx-item-codesettings")).toBeVisible({ timeout: 8000 });
  await page.getByTestId("ctx-item-codesettings").click();
  await expect(page.getByTestId("fence-settings-panel")).toBeVisible({ timeout: 8000 });

  await page.getByTestId("macro-setting-title").fill("AA");
  await page.getByText("below", { exact: true }).click(); // close by clicking outside
  await expect(page.getByTestId("fence-settings-panel")).toHaveCount(0, { timeout: 5000 });
  await sleep(400);

  // The title was committed despite the mouse close.
  const doc = await docText(page);
  expect(doc, "outside-click close commits the title").toContain('title="AA"');
  // The empty language written by the panel parses back with the title.
  await expect(page.locator(".cm-lp-code-title").first()).toHaveText("AA", { timeout: 5000 });
});

test("a fence with only showLineNumbers numbers its lines", async ({ page }) => {
  await openScratch(page, `fence-numbers-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```showLineNumbers\nconst a = 1\nconst b = 2\n```\n\nbelow\n");
  await sleep(600);
  await page.getByText("below", { exact: true }).click();
  await sleep(300);
  expect(await page.locator(".cm-lp-code-numbered").count(), "line numbers").toBeGreaterThanOrEqual(2);
});
