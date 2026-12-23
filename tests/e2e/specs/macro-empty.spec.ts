import { test, expect, type Page } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Empty-macro placeholders share one localized wording, are full width (not shrunk by diagram centring),
// and the advertised click or key enters the macro.
test("empty placeholders share one wording pattern, sit full-width, and click enters the macro", async ({ browser }) => {
  const page: Page = await (await newContext(browser)).newPage();
  await openScratch(page, `empty-macro-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // One empty diagram and one empty directive.
  await page.keyboard.insertText("```mermaid\n```\n\n:::embed-external\n:::\n\nbelow\n");
  await sleep(400);
  await page.getByText("below", { exact: true }).click();
  await sleep(400);

  const empties = page.getByTestId("macro-empty");
  await expect(empties).toHaveCount(2);

  // 1. One wording pattern (localized, based on Ctrl+↵).
  const texts = await empties.allTextContents();
  for (const t of texts) {
    expect(t, `unified pattern (got "${t}")`).toMatch(/Ctrl\+↵ to (edit|open|add)|Ctrl\+↵ で/);
    expect(t).not.toContain("✎");
    expect(t.toLowerCase()).not.toContain("click");
  }

  // 2. Both placeholders span about the content column. The mermaid one is not shrunk to its text.
  const content = (await page.locator("[data-pane=preview] .cm-content").boundingBox())!;
  const wraps = page.locator("[data-pane=preview] .cm-lp-macro-wrap", { has: page.getByTestId("macro-empty") });
  await expect(wraps).toHaveCount(2);
  for (let i = 0; i < 2; i++) {
    const b = (await wraps.nth(i).boundingBox())!;
    expect(b.width, `placeholder ${i} spans the column`).toBeGreaterThan(content.width * 0.85);
  }

  // 3. The ✎/Ctrl+↵ button on the empty wrap opens the macro editor (for mermaid, its source editUI).
  await wraps.first().hover();
  await sleep(200);
  await wraps.first().locator(".cm-lp-macro-edit").first().click({ force: true });
  await expect(page.locator("[data-pane=preview] [data-testid=mermaid-edit-src]")).toBeVisible({ timeout: 5000 });
});

// A rendered diagram still centres.
test("a rendered diagram keeps its centre alignment", async ({ browser }) => {
  const page: Page = await (await newContext(browser)).newPage();
  await openScratch(page, `empty-macro-c-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```mermaid\nflowchart TD\n  A-->B\n```\n\nbelow\n");
  await sleep(600);
  await page.getByText("below", { exact: true }).click();
  await sleep(600);
  const wrap = page.locator("[data-pane=preview] .cm-lp-macro-wrap").first();
  await expect(wrap).toHaveClass(/cm-lp-align-center/, { timeout: 8000 });
});

// Alignment applies to the rendered diagram, never to the empty placeholder, in both toDOM and the
// in-place updateDOM path.
test("aligning an empty macro leaves its placeholder full width", async ({ browser }) => {
  const page: Page = await (await newContext(browser)).newPage();
  await openScratch(page, `empty-macro-align-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```mermaid\n```\n\nbelow\n");
  await sleep(600);
  await page.getByText("below", { exact: true }).click();
  await sleep(400);

  const wrap = page.locator("[data-pane=preview] .cm-lp-macro-wrap").first();
  await expect(page.getByTestId("macro-empty").first(), "the macro is empty").toBeVisible({ timeout: 8000 });
  await expect(wrap, "and starts full width").not.toHaveClass(/cm-lp-align-(left|right|center)/);

  // An align-only change goes through updateDOM (which keeps the rendered SVG), so it needs its own check.
  await page.getByTestId("macro-empty").first().click({ button: "right" });
  await expect(page.getByTestId("ctx-item-align-right")).toBeVisible({ timeout: 8000 });
  await page.getByTestId("ctx-item-align-right").click();
  await sleep(600);

  const wrap2 = page.locator("[data-pane=preview] .cm-lp-macro-wrap").first();
  await expect(wrap2, "the empty hint is still full width").not.toHaveClass(/cm-lp-align-(left|right|center)/);

  // The source records the choice for when the macro has content.
  const doc = await page.evaluate(() => {
    const ed = document.querySelector("[data-pane=preview] .cm-editor") as { cmView?: { view?: unknown } } | null;
    const view = (ed?.cmView?.view ?? (document.querySelector("[data-pane=preview] .cm-content") as { cmTile?: { view?: unknown } } | null)?.cmTile?.view) as
      { state: { doc: { toString(): string } } };
    return view.state.doc.toString();
  });
  expect(doc, "the align choice is written to the fence").toContain("align=right");
});
