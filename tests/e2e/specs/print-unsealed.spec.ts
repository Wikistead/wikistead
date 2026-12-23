import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, publishAndWait } from "../helpers";

// Printing uses the rendered export document. The live surface is virtualised, so only a screenful
// of it would print. Checks that the Print item is enabled and takes that path.
const BODY = `# Print me

:::note[Labelled]
callout body
:::

- [x] a finished task
- [ ] an unfinished one

Inline math $E = mc^2$ and a table:

| A | B |
|---|---|
| 1 | 2 |

tail
`;

test("the Print menu item is enabled", async ({ page }) => {
  const id = await openScratch(page, `print-menu-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(BODY);
  await page.getByText("tail", { exact: true }).click();
  await sleep(600);
  await publishAndWait(page, id, "Print me");

  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("export-menu").click(); // Markdown / HTML / Print·PDF live in the Export submenu
  const item = page.getByTestId("print-page");
  await expect(item, "the print entry is offered").toBeVisible({ timeout: 8000 });
  // The item is not disabled and has no hint.
  await expect(item).not.toHaveAttribute("data-disabled", /.*/);
  await expect(item).toBeEnabled();
});

test("printing renders the export document, not the virtualised live surface", async ({ page }) => {
  const id = await openScratch(page, `print-unsealed-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(BODY);
  await page.getByText("tail", { exact: true }).click();
  await sleep(600);
  await publishAndWait(page, id, "Print me");

  // Printing builds the export document in an offscreen iframe and calls print() on that window.
  // Stubbing print on every frame captures the document.
  await page.addInitScript(() => {
    const w = window as unknown as { print: () => void; __printedHtml?: string };
    w.print = () => { w.__printedHtml = document.documentElement.outerHTML; };
  });
  await page.reload();
  // Wait for the published body first. Without it the handler falls back to printing the live surface,
  // which the last assertion catches.
  await expect(page.getByText("tail", { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  await sleep(1500);

  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("export-menu").click(); // Markdown / HTML / Print·PDF live in the Export submenu
  await page.getByTestId("print-page").click();

  // The printed document has the rendered constructs and none of the raw markers.
  const printed = await page.waitForFunction(() => {
    for (const f of [...document.querySelectorAll("iframe")]) {
      const w = f.contentWindow as unknown as { __printedHtml?: string } | null;
      if (w?.__printedHtml) return w.__printedHtml;
    }
    return null;
  }, undefined, { timeout: 15_000 }).then((h) => h.jsonValue() as Promise<string>);

  expect(printed.length, "something was handed to the printer").toBeGreaterThan(0);
  expect(printed, "the callout is rendered, not a raw directive").not.toMatch(/:::note/);
  expect(printed, "the checklist is a checkbox, not a literal marker").not.toMatch(/\[[ xX]\] a finished/);
  expect(printed, "math is rendered, not raw TeX").not.toContain("$E = mc^2$");
  // It is the standalone export: it has the page title and no app chrome. (`cm-lp-*` classes can appear,
  // since the export is built from the rendered DOM.)
  expect(printed, "the export document is titled after the page").toContain("Print me");
  expect(printed, "and carries none of the app chrome").not.toContain("page-overflow-trigger");
});
