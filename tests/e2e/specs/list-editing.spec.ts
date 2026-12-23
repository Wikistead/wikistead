import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// List editing: nested bullets show a per-level glyph, and vim normal `o`/`O` continue the list marker
// (via Vim.defineAction, since a CM keymap cannot intercept vim normal keys).
test("nested bullets show hierarchy glyphs (•→◦→▪)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "list-glyphs");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("- top\n  - nested\n    - deep\nafter\n");
  await sleep(500);
  await page.getByText("after").click(); // caret off the list so markers render
  await sleep(200);
  const glyphs = await page.locator("[data-pane=preview] .cm-lp-bullet").allTextContents();
  expect(glyphs).toContain("•"); // level 0
  expect(glyphs).toContain("◦"); // level 1
  expect(glyphs).toContain("▪"); // level 2
});

test("vim normal o/O continue the list marker", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "list-vim-o");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("- alpha\n- beta\nplain\n");
  await sleep(500);
  await page.getByTestId("vim-toggle").click();
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");

  // o on a bullet line keeps the "- " marker on the new line below.
  await page.keyboard.press("g"); await page.keyboard.press("g"); await sleep(80);
  await page.keyboard.press("o"); await page.keyboard.type("X"); await page.keyboard.press("Escape"); await sleep(150);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText(), "o did not continue the marker").toMatch(/- X|• X/);

  // O on a bullet line keeps the marker on the new line above.
  await page.keyboard.press("g"); await page.keyboard.press("g"); await sleep(80);
  await page.keyboard.press("O"); await page.keyboard.type("Y"); await page.keyboard.press("Escape"); await sleep(150);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText(), "O did not continue the marker").toMatch(/- Y|• Y/);
});

// vim o/O on a GFM task item continues with an unchecked checkbox (`- [ ] `), matching the Enter path.
test("vim o on a task item continues with an unchecked checkbox (never clones [x])", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "list-vim-task-o");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("- [x] done\nplain\n");
  await sleep(500);
  await page.getByTestId("vim-toggle").click();
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");

  await page.keyboard.press("g"); await page.keyboard.press("g"); await sleep(80); // to the task line
  await page.keyboard.press("o"); await page.keyboard.type("next"); await page.keyboard.press("Escape"); await sleep(150);
  const text = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(text, "o did not continue the task checkbox").toContain("[ ] next"); // unchecked continuation
  expect(text, "cloned the checked box instead of a fresh one").not.toContain("[x] next");
});

// Nested ordered lists count per level (1. → a. → i.), using the tree position. Source numbers are
// ignored.
test("nested ordered lists are independent per level with 1.→a.→i. style", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "list-ordered");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // Source numbers are wrong on purpose (9., 9.).
  await page.keyboard.insertText("1. a\n2. b\n   9. n1\n   9. n2\n      9. deep\n3. c\nafter\n");
  await sleep(500);
  await page.keyboard.press("Control+End"); // caret off the list so markers render
  await sleep(200);
  const ords = await page.locator("[data-pane=preview] .cm-lp-ordinal").allTextContents();
  // Top level: decimal, independent of nested items (3. is the third top item).
  expect(ords).toContain("1.");
  expect(ords).toContain("2.");
  expect(ords).toContain("3.");
  // First nest: lower-alpha, restarted at a.
  expect(ords).toContain("a.");
  expect(ords).toContain("b.");
  // Second nest: lower-roman.
  expect(ords).toContain("i.");
  // No 4./5./6. from counting nested items into the parent run.
  expect(ords).not.toContain("4.");
  expect(ords).not.toContain("5.");
});

// Tab on an ordered item indents by the marker width (3 for `1. `) so it parses as a child list. A fixed
// 2-space indent would leave it in the parent list.
test("Tab-nesting an ordered list restarts and switches 1.→a. (not flat decimal)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "list-ordered-tab");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("1. a");
  await page.keyboard.press("Enter"); // → "2. "
  await page.keyboard.type("b");
  await page.keyboard.press("Enter"); // → "3. "
  await page.keyboard.press("Tab");   // nest: indent by marker width (3) so it parses as a child list
  await page.keyboard.type("c");
  await page.keyboard.press("Enter"); // continues the nested list
  await page.keyboard.type("d");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Shift+Tab"); // back to top level
  await page.keyboard.type("e");
  await page.keyboard.press("Enter"); // → continuation marker
  await page.keyboard.press("Enter"); // empty item → exits the list (blank line)
  await page.keyboard.type("end");
  await sleep(400);
  await page.keyboard.press("Control+End"); // caret on the trailing paragraph, so every list marker renders
  await sleep(300);

  const ords = await page.locator("[data-pane=preview] .cm-lp-ordinal").allTextContents();
  // The top level stays decimal and consecutive.
  expect(ords).toContain("1.");
  expect(ords).toContain("2.");
  expect(ords).toContain("3."); // the third top-level item (e), where the source says "5."
  // Nested items restart in lower-alpha.
  expect(ords).toContain("a.");
  expect(ords).toContain("b.");
  // No 4./5. from counting nested items into the parent run.
  expect(ords).not.toContain("4.");
  expect(ords).not.toContain("5.");
});

// The ordinal re-renders as soon as the item is nested, with the caret still on it. hideMarkerTight
// reveals the source marker only while the caret is inside it.
test("Tab-nesting re-renders the ordinal immediately (caret stays on the item)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "list-immediate");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("1. a");
  await page.keyboard.press("Enter");
  await page.keyboard.type("b");        // "2. b", caret after b (in content)
  await page.keyboard.press("Enter");   // "3. "
  await page.keyboard.press("Tab");     // nest this item
  await page.keyboard.type("c");        // "   a. c": caret in content, no Control+End
  await sleep(250);
  // The nested item shows "a." immediately.
  const afterTab = await page.locator("[data-pane=preview] .cm-lp-ordinal").allTextContents();
  expect(afterTab, "Tab shows a. at once with the caret still on the item").toContain("a.");
  expect(afterTab).not.toContain("3."); // the nested source marker "3." is not shown as an ordinal
  // Back at the top level the continuation shows "3." (the source says "5.").
  await page.keyboard.press("Enter");
  await page.keyboard.type("d");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.type("e");        // top-level "e", caret in content
  await sleep(250);
  const afterUp = await page.locator("[data-pane=preview] .cm-lp-ordinal").allTextContents();
  expect(afterUp, "the top-level continuation is 3.").toContain("3.");
  expect(afterUp).not.toContain("5.");
});
