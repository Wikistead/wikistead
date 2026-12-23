import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// An embed-external nested in tabs or details resolves through the host instead of staying on the
// "…" placeholder. With no allowlist it degrades to a link.
const URL = "https://not-allowlisted.example/thing";
const DOC = `::::tabs
:::tab{title="A"}
:::embed-external
${URL}
:::
:::
::::

::::details{summary="More"}
:::embed-external
${URL}
:::
::::
`;

test("nested embed-external renders the degrade link, not the placeholder", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `embed-nested-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content >> nth=0");
  await page.keyboard.insertText(DOC);
  // Move the caret out of both containers.
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\ntail");
  await sleep(800); // widgets rebuild after the caret leaves

  const pane = page.locator("[data-pane=preview]");
  await expect(pane.locator("[data-testid=macro-embed-degrade]").first()).toBeVisible({ timeout: 5000 });
  const counts = await pane.evaluate((root) => ({
    degrades: root.querySelectorAll("[data-testid=macro-embed-degrade]").length,
    dots: [...root.querySelectorAll("*")].filter((el) => el.textContent === "…" && el.children.length === 0).length,
  }));
  expect(counts.degrades, "both nested embeds (tabs + details) resolved through the host").toBeGreaterThanOrEqual(2);
  expect(counts.dots, "no … placeholder survives anywhere").toBe(0);
});
