import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Callout type picker: choosing a type rewrites the directive name in the source.
test("clicking a callout badge opens a type picker that changes the type", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "callout-badge");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n:::note\nhello body\n:::\n\nbottom\n");
  await sleep(500);
  const panel = page.locator("[data-pane=preview] .cm-lp-callout-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toHaveClass(/cm-lp-callout-note/);
  await page.getByTestId("callout-type-badge").click();
  await expect(page.getByTestId("callout-type-menu")).toBeVisible();
  await page.getByTestId("callout-type-warning").click();
  await sleep(300);
  // the variant class comes from the directive name, so this checks the source changed
  await expect(page.locator("[data-pane=preview] .cm-lp-callout-panel")).toHaveClass(/cm-lp-callout-warning/);
  await expect(page.locator("[data-pane=preview] .cm-lp-callout-panel")).not.toHaveClass(/cm-lp-callout-note/);
  await expect(page.getByTestId("callout-type-menu")).toHaveCount(0);
});

// A click on a callout reveals the raw source and a pill. The edit panel opens only from
// the pill or Ctrl+Enter.
test("Live click reveals raw + a RichUI-entry pill (not the editUI panel directly)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "callout-richui-pill");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n:::note[Heads up]\nhello body\n:::\n\nbottom\n");
  await sleep(500);
  const panel = page.locator("[data-pane=preview] .cm-lp-callout-panel");
  await expect(panel).toBeVisible();
  // rendered: no pill, no panel
  await expect(page.getByTestId("callout-richui-enter")).toHaveCount(0);
  await expect(page.getByTestId("callout-edit-type")).toHaveCount(0);

  // click the body (away from the icon badge)
  await panel.locator(".cm-lp-callout-panel-main").click();
  await sleep(250);
  const content = page.locator("[data-pane=preview] .cm-content");
  expect(await content.innerText()).toContain(":::note[Heads up]");
  await expect(page.getByTestId("callout-edit-type")).toHaveCount(0); // panel stays closed

  // the pill shows without hover
  const pill = page.getByTestId("callout-richui-enter");
  await expect(pill).toHaveCount(1);
  await expect(pill).toContainText("Ctrl+↵");
  const op = Number(await pill.evaluate((el) => getComputedStyle(el).opacity));
  expect(op).toBeGreaterThan(0.4);

  await pill.click();
  await sleep(250);
  await expect(page.getByTestId("callout-edit-type")).toBeVisible();
});

// Type choices show icon, colour and localized name in both the panel and the badge menu.
test("type choices render as icon+colour chips (editUI panel + badge menu)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "callout-type-chips");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n\n:::info\nhello body\n:::\n\nbottom\n");
  await sleep(500);

  await page.getByTestId("callout-type-badge").click();
  await expect(page.getByTestId("callout-type-menu")).toBeVisible();
  const menuWarn = page.getByTestId("callout-type-warning");
  await expect(menuWarn).toContainText("Warning");
  const menuIcon = (await menuWarn.locator(".cm-lp-callout-type-opt-icon").boundingBox())!;
  expect(menuIcon.width).toBeGreaterThan(5); // the mask icon has size
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("callout-type-menu")).toHaveCount(0);

  // same chips in the edit panel
  await page.locator("[data-pane=preview] .cm-lp-callout-panel .cm-lp-callout-panel-main").click();
  await sleep(250);
  await page.getByTestId("callout-richui-enter").click();
  await sleep(250);
  const infoChip = page.getByTestId("callout-edit-type-info");
  await expect(infoChip).toHaveAttribute("aria-pressed", "true");
  const chipIcon = (await infoChip.locator(".cm-lp-callout-type-opt-icon").boundingBox())!;
  expect(chipIcon.width).toBeGreaterThan(5);
  await page.getByTestId("callout-edit-type-danger").click();
  await sleep(300);
  await expect(page.getByTestId("callout-edit-type-danger")).toHaveAttribute("aria-pressed", "true");
  // leaving the editor re-renders the callout with the saved type
  await page.keyboard.press("Escape");
  await page.locator("[data-pane=preview] .cm-line").first().click();
  await sleep(400);
  await expect(page.locator("[data-pane=preview] .cm-lp-callout-panel")).toHaveClass(/cm-lp-callout-danger/);
});
