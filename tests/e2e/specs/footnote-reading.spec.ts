import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep, enterReading } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// In Reading, footnotes are collected at the end with numbered refs and back-links;
// the edit surface keeps definitions in place.
test("footnotes collect and jump in Reading but stay in place in edit", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "fn-reading");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("Intro with a note[^1] and another[^2].\n\nMore body text here.\n\n[^1]: the first note\n[^2]: the second note\n");
  await sleep(400);

  const content = page.locator("[data-pane=preview] .cm-content");
  const section = page.locator("[data-pane=preview] [data-testid=footnotes]");
  // Edit surface: definitions stay in place with no end section.
  expect(await content.innerText()).toContain("the first note");
  await expect(section).toHaveCount(0);

  // Reading aggregates them.
  await enterReading(page); // publish, then view
  await sleep(500);
  await expect(section).toBeVisible();
  await expect(section.locator("li#fn-1")).toContainText("the first note");
  await expect(section.locator("li#fn-2")).toContainText("the second note");
  await expect(page.locator("[data-pane=preview] [data-testid=footnote-ref-1]")).toHaveText("1");
  const reading = await content.innerText();
  expect(reading).not.toContain("[^1]:"); // raw definition hidden
  expect(reading).toContain("the first note"); // shown in the section
  await expect(section.locator("li#fn-1 .cm-lp-footnote-back")).toBeVisible();

  // The global `ol { list-style: none }` reset must not hide the numbers.
  await expect(section.locator("ol.cm-lp-footnotes-list")).toHaveCSS("list-style-type", "decimal");
  await expect(section.locator("li#fn-1")).toHaveAttribute("value", "1");
  await expect(section.locator("li#fn-2")).toHaveAttribute("value", "2");
  // Non-editable, so a click reaches the jump handler and shows a pointer.
  await expect(section).toHaveAttribute("contenteditable", "false");
  await expect(page.locator("[data-pane=preview] sup#fnref-1")).toHaveAttribute("contenteditable", "false");

  // Clicking a ref jumps without error.
  await page.locator("[data-pane=preview] [data-testid=footnote-ref-1]").click();
  await sleep(200);
  await expect(section.locator("li#fn-1")).toBeVisible();

  // Back in edit, the definitions are in place again.
  await enterEdit(page);
  await sleep(400);
  await expect(section).toHaveCount(0);
  expect(await content.innerText()).toContain("the first note");
});
