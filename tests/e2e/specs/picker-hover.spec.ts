import { test, expect, type Page } from "@playwright/test";
import { openScratch, createScratchPage, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Pointer movement in the [[ picker keeps the hover selection as keyboard navigation does (userNavRef);
// otherwise auto-select pulls the highlight back to the first hit and clicks seem to do nothing.
const srcText = async (p: Page) => {
  await p.getByTestId("displaymode-source").click();
  await sleep(250);
  return p.locator("[data-pane=preview] .cm-content").innerText();
};

// Hovering a row moves the highlight to it and keeps it there.
test("hovering a non-first hit keeps it highlighted", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await createScratchPage(page, "KeptHover One");
  await createScratchPage(page, "KeptHover Two");

  await openScratch(page, "picker-hover-e");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("see [[");
  await expect(page.getByTestId("embed-picker-input")).toBeVisible();
  await page.getByTestId("embed-picker-input").fill("KeptHover");
  const items = page.getByTestId("embed-picker-item");
  await expect(items.nth(1)).toBeVisible({ timeout: 10000 });
  await expect(items.first()).toHaveAttribute("aria-selected", "true"); // auto-select of the first hit
  await items.nth(1).hover();
  await sleep(250); // let any revert effect run
  await expect(items.nth(1)).toHaveAttribute("aria-selected", "true"); // the hovered row stays highlighted
  await expect(items.first()).toHaveAttribute("aria-selected", "false");
});

// The mouse hovers across items (many pointermoves), then clicks the hovered item.
test("hover across items, then click the hovered one", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await createScratchPage(page, "SweptHover One");
  await createScratchPage(page, "SweptHover Two");
  await createScratchPage(page, "SweptHover Three");

  await openScratch(page, "picker-hover-c");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("see [[");
  await expect(page.getByTestId("embed-picker-input")).toBeVisible();
  await page.getByTestId("embed-picker-input").fill("SweptHover");
  const items = page.getByTestId("embed-picker-item");
  await expect(items.nth(2)).toBeVisible({ timeout: 10000 });
  // Move the mouse down the list in small steps, ending on item 2.
  const b0 = (await items.nth(0).boundingBox())!;
  const b2 = (await items.nth(2).boundingBox())!;
  await page.mouse.move(b0.x + 40, b0.y + 4);
  await page.mouse.move(b0.x + 40, b2.y + b2.height / 2, { steps: 25 });
  await sleep(150);
  await page.mouse.down();
  await sleep(40);
  await page.mouse.up();
  await expect(page.getByTestId("embed-picker-input")).toHaveCount(0, { timeout: 3000 });
  const s = await srcText(page);
  expect(s).toContain("(/p/");
});

// The cursor is already where the list will appear. Hits render under it and the click has no
// pointermove.
test("items that appear under a stationary cursor can be clicked with no mouse move", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await createScratchPage(page, "StillCursor One");
  await createScratchPage(page, "StillCursor Two");

  await openScratch(page, "picker-hover-d");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("see [[");
  await expect(page.getByTestId("embed-picker-input")).toBeVisible();
  // Find where the second item will be: type once, park the mouse there, clear, retype, and click
  // without moving.
  await page.getByTestId("embed-picker-input").fill("StillCursor");
  const items = page.getByTestId("embed-picker-item");
  await expect(items.nth(1)).toBeVisible({ timeout: 10000 });
  const b1 = (await items.nth(1).boundingBox())!;
  const px = b1.x + 60, py = b1.y + b1.height / 2;
  await page.mouse.move(px, py);
  await page.getByTestId("embed-picker-input").fill("");
  await sleep(400); // list empties (debounce + refetch)
  await page.getByTestId("embed-picker-input").fill("StillCursor");
  await expect(items.nth(1)).toBeVisible({ timeout: 10000 });
  await sleep(100); // items re-rendered under the stationary cursor, so do not move the mouse
  await page.mouse.down();
  await sleep(40);
  await page.mouse.up();
  await expect(page.getByTestId("embed-picker-input")).toHaveCount(0, { timeout: 3000 });
  const s = await srcText(page);
  expect(s).toContain("(/p/");
});
