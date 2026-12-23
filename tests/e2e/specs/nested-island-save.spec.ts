import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A slot island (columns/tabs) can contain a deeper slot island that writes back to its parent only on
// its own commit. A one-click exit to the outer surface must flush open nested islands (innermost first)
// before the outer one reads its body. Both nesting orders are tested.
const content = (p: any) => p.locator("[data-pane=preview] .cm-content").innerText();

// Two nested shapes. The outer container has more colons than the inner one.
const CASES = [
  {
    label: "tabs-in-column",
    doc: "top\n\n::::::columns\n:::::column\n::::tabs\n:::tab[One]\nINNER\n:::\n::::\n:::::\n:::::column\nSIDE\n:::::\n::::::\n\nbot\n",
    // Open the outer column island, then the inner tab panel.
    openOuter: (p: any) => p.locator("[data-pane=preview] .cm-lp-column").first().click(),
    openInner: (p: any) => p.locator("[data-testid=slot-edit-island] .cm-lp-tabpanel-active").click(),
  },
  {
    label: "column-in-tab",
    doc: "top\n\n::::::tabs\n:::::tab[One]\n::::columns\n:::column\nINNER\n:::\n:::column\nCCC\n:::\n::::\n:::::\n::::::\n\nbot\n",
    // Open the outer tab island, then the inner first column.
    openOuter: (p: any) => p.locator("[data-pane=preview] .cm-lp-tabpanel-active").click(),
    openInner: (p: any) => p.locator("[data-testid=slot-edit-island] .cm-lp-column").first().click(),
  },
] as const;

for (const c of CASES) {
  test(`a nested island's edit survives a one-click exit to the outermost surface — ${c.label}`, async ({ browser }) => {
    const page = await (await newContext(browser)).newPage();
    const errs: string[] = []; page.on("pageerror", (e) => errs.push(String(e)));
    await openScratch(page, `nested-save-${c.label}-${Date.now().toString(36)}`);
    await enterEdit(page);
    await page.click("[data-pane=preview] .cm-content");
    await page.keyboard.insertText(c.doc);
    await sleep(900);
    await page.getByText("bot", { exact: true }).click(); // caret out so the container widget renders
    await sleep(300);

    // 1) Open the outer slot island.
    await c.openOuter(page);
    await sleep(400);
    await expect(page.locator(".cm-lp-slot-edit-island"), "outer island mounted").toHaveCount(1);

    // 2) Open the inner slot island.
    await c.openInner(page);
    await sleep(400);
    await expect(page.locator(".cm-lp-slot-edit-island"), "inner island mounted (island-in-island)").toHaveCount(2);

    // The inner island is focused after one click, so type an edit.
    const inInner = await page.evaluate(() => {
      const islands = document.querySelectorAll("[data-testid=slot-edit-island]");
      const deepest = islands[islands.length - 1];
      return !!deepest && deepest.contains(document.activeElement);
    });
    expect(inInner, "the inner island is focused after a single click").toBe(true);
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" EDIT");
    await sleep(200);

    // 3) Click the outermost surface in one gesture.
    await page.getByText("bot", { exact: true }).click();
    await sleep(600);

    // 4) The inner edit is in the source.
    await page.getByTestId("displaymode-source").click();
    await sleep(300);
    const src = await content(page);
    expect(src, `nested edit must survive the one-click exit (${c.label})`).toContain("INNER EDIT");
    // Both container fences and the inner slot fence are intact.
    expect(src).toContain(":::tab[");
    expect(src).toContain(":::column");
    expect(errs, errs.join(" | ")).toHaveLength(0);
  });
}

// A single island also commits on a one-click exit.
test("a single island commits on a one-click outside exit", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `single-save-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n::::columns\n:::column\nAAA\n:::\n:::column\nBBB\n:::\n::::\n\nbot\n");
  await sleep(800);
  await page.getByText("bot", { exact: true }).click();
  await sleep(200);
  await page.locator("[data-pane=preview] .cm-lp-column").first().click();
  await sleep(400);
  await expect(page.locator("[data-testid=slot-edit-src]")).toBeVisible();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" MORE");
  await sleep(150);
  await page.getByText("bot", { exact: true }).click();
  await sleep(400);
  await page.getByTestId("displaymode-source").click();
  await sleep(250);
  const s = await content(page);
  expect(s).toContain("AAA MORE");
  expect(s).toContain("BBB");
});
