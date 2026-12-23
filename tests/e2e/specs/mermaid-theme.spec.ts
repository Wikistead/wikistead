import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";

// mermaid is a singleton whose theme is set by initialize(), so loadMermaid re-initializes on a theme
// change, or a light/dark switch would leave diagrams in the old theme even though the widget rebuilds.
// Reads a node's computed fill before and after switching.
const nodeFill = (page: import("@playwright/test").Page) =>
  page
    .locator("[data-pane=preview] [data-testid=macro-mermaid] svg .node rect, [data-pane=preview] [data-testid=macro-mermaid] svg rect")
    .first()
    .evaluate((el) => getComputedStyle(el as Element).fill);

test("a rendered mermaid diagram follows a mid-session theme switch", async ({ page }) => {
  await openScratch(page, "mermaid-theme");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```mermaid\nflowchart TD\n  A[Start] --> B[End]\n```\n");
  await page.keyboard.press("Control+Home"); // caret on the "top" line, so the diagram renders as an atom
  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid] svg").first()).toBeVisible({ timeout: 15000 });
  await sleep(400);
  const lightFill = await nodeFill(page);
  expect(lightFill).toBeTruthy();

  // Switch to dark from the account menu.
  await page.getByTestId("user-menu").click();
  await page.getByTestId("user-menu-theme").click();
  await page.getByTestId("user-menu-theme-dark").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  // The node fill changes. Poll, since the re-render is async.
  await expect
    .poll(async () => nodeFill(page), { timeout: 15000, intervals: [400, 600, 800, 1000] })
    .not.toBe(lightFill);
});
