import { test, expect } from "@playwright/test";
import { openScratch, enterEdit } from "../helpers";

// The floating display-mode pill keeps round 28px segments and keyboard behaviour on the DS
// radiogroup. Checked against computed layout.

const segment = (page: import("@playwright/test").Page, mode: string) =>
  page.getByTestId(`displaymode-${mode}`);

test("the pill segments are round and arrow keys work", async ({ page }) => {
  await openScratch(page, "pill shape");
  await enterEdit(page); // the pill lives on the edit surface
  await expect(segment(page, "live")).toBeVisible({ timeout: 15000 });

  const box = await segment(page, "live").boundingBox();
  expect(box, "the segment is laid out").not.toBeNull();
  // Allow sub-pixel rounding.
  expect(Math.round(box!.width), `width was ${box!.width}`).toBe(28);
  expect(Math.round(box!.height), `height was ${box!.height}`).toBe(28);

  const radius = await segment(page, "live").evaluate((el) => getComputedStyle(el).borderTopLeftRadius);
  // rounded-full resolves to a huge radius.
  expect(parseFloat(radius), `radius was ${radius}`).toBeGreaterThanOrEqual(14);

  await expect(segment(page, "live")).toHaveAttribute("aria-checked", "true");
  await segment(page, "live").focus();
  await page.keyboard.press("ArrowRight");
  await expect(segment(page, "source"), "the first arrow press still moves the selection").toHaveAttribute("aria-checked", "true");
});

test("the checked segment is a tab stop from the first paint", async ({ page }) => {
  await openScratch(page, "pill tab stop");
  await enterEdit(page);
  await expect(segment(page, "live")).toBeVisible({ timeout: 15000 });

  // Radix gives every item tabindex -1 until one is focused, so check before any interaction.
  const tabIndexes = await page.evaluate(() =>
    [...document.querySelectorAll('[data-testid^="displaymode-"]')].map((el) => el.getAttribute("tabindex")),
  );
  expect(tabIndexes.length, "the pill is on screen").toBeGreaterThan(1);
  expect(tabIndexes.filter((t) => t === "0"), "exactly one tab stop, before any interaction").toHaveLength(1);
  expect(await segment(page, "live").getAttribute("tabindex"), "and it is the checked one").toBe("0");
});
