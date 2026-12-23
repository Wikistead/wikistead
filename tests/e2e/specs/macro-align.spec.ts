import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A rendered diagram fence (mermaid/plantuml/excalidraw) is centred by default. `align=` moves it left or
// right (centre writes no attribute). Alignment is column flex on the macro wrap.
test("a diagram fence is centered by default and the align fence attr overrides it", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "macro-align");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // Three mermaid fences: default, align=left, align=right.
  await page.keyboard.insertText(
    "```mermaid\ngraph TD; A-->B\n```\n\n```mermaid align=left\ngraph TD; C-->D\n```\n\n```mermaid align=right\ngraph TD; E-->F\n```\n\nbelow\n",
  );
  await sleep(700);
  // Caret off the macros.
  await page.getByText("below").click();
  await sleep(300);

  const wraps = page.locator("[data-pane=preview] .cm-lp-macro-wrap");
  await expect(wraps).toHaveCount(3);
  // Default is centre.
  await expect(wraps.nth(0)).toHaveClass(/cm-lp-align-center/);
  expect(await wraps.nth(0).evaluate((el) => getComputedStyle(el).alignItems)).toBe("center");
  // align=left and align=right come from the fence attribute.
  await expect(wraps.nth(1)).toHaveClass(/cm-lp-align-left/);
  expect(await wraps.nth(1).evaluate((el) => getComputedStyle(el).alignItems)).toBe("flex-start");
  await expect(wraps.nth(2)).toHaveClass(/cm-lp-align-right/);
  expect(await wraps.nth(2).evaluate((el) => getComputedStyle(el).alignItems)).toBe("flex-end");
});

// The ✎ and align controls share one flex row, so the wider "Ctrl+↵" hint cannot make them overlap.
test("the ✎ and align buttons flow in one row and never overlap", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "macro-btnrow");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```mermaid\ngraph TD; A-->B\n```\n\nbelow\n");
  await sleep(700);
  await page.getByText("below").click();
  await sleep(300);

  const wrap = page.locator("[data-pane=preview] .cm-lp-macro-wrap").first();
  await wrap.hover(); // show the hover buttons
  const edit = wrap.getByTestId("macro-edit");
  const align = wrap.getByTestId("macro-align");
  await expect(edit).toBeVisible();
  await expect(align).toBeVisible();
  // Both are inside the flex row.
  await expect(wrap.locator(".cm-lp-macro-btnrow [data-testid=macro-edit]")).toHaveCount(1);
  await expect(wrap.locator(".cm-lp-macro-btnrow [data-testid=macro-align]")).toHaveCount(1);
  // Align sits to the right of the ✎.
  const e = (await edit.boundingBox())!;
  const a = (await align.boundingBox())!;
  expect(a.x).toBeGreaterThanOrEqual(e.x + e.width - 1); // align.left ≥ edit.right → disjoint
});

// The align control is a three-button segment that highlights the active side. A click picks a side.
test("the align control highlights the active side and a click picks a side", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "align-seg");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```mermaid\ngraph TD; A-->B\n```\n\nbelow\n");
  await sleep(700);
  await page.getByText("below").click();
  await sleep(300);
  const wrap = page.locator("[data-pane=preview] .cm-lp-macro-wrap").first();
  await wrap.hover();

  // Three side buttons, with centre active by default.
  await expect(wrap.getByTestId("macro-align-left")).toBeVisible();
  await expect(wrap.getByTestId("macro-align-center")).toBeVisible();
  await expect(wrap.getByTestId("macro-align-right")).toBeVisible();
  await expect(wrap.getByTestId("macro-align-center")).toHaveAttribute("aria-pressed", "true");
  await expect(wrap.getByTestId("macro-align-right")).toHaveAttribute("aria-pressed", "false");

  // Clicking right picks it: the wrap aligns right and the right button is active.
  await wrap.getByTestId("macro-align-right").click({ force: true });
  await sleep(200);
  await expect(wrap).toHaveClass(/cm-lp-align-right/);
  await expect(wrap.getByTestId("macro-align-right")).toHaveAttribute("aria-pressed", "true");
  await expect(wrap.getByTestId("macro-align-center")).toHaveAttribute("aria-pressed", "false");
});
