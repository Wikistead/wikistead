import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep, enterHideMarks, setHideMarks } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The hide-marks setting lives on the shared dev member, so reset it.
test.afterEach(async () => { await setHideMarks(false); });

// Atom behaviour in hide-marks mode: copying frontmatter carries the whole `---` fence, and every
// selected atom uses the shared cm-lp-atom-sel ring.

async function setUp(page: any, name: string, content: string) {
  await openScratch(page, name);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(content);
  await sleep(700);
  await enterHideMarks(page); // hide-marks mode
  await sleep(600);
}

// Click the "Tags" label: the block's centre is the add-tag input, which would take focus instead.
const clickFrontmatterAtom = (page: any) => page.locator(".cm-lp-frontmatter .cm-lp-frontmatter-label").first().click();

test("copying a frontmatter atom keeps the fence and cut removes it", async ({ browser }) => {
  const ctx = await newContext(browser, { permissions: ["clipboard-read", "clipboard-write"] });
  const page = await ctx.newPage();
  await setUp(page, "frontmatter-copy", "---\ntags: [zap]\n---\n\nbody line\n\ntail\n");
  await clickFrontmatterAtom(page);
  await sleep(300);
  await page.keyboard.press("Control+c");
  await sleep(300);
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied, "copy carries the whole fence").toBe("---\ntags: [zap]\n---");
  await page.keyboard.press("Control+x");
  await sleep(400);
  const txt = await page.locator("[data-pane=preview] .cm-content").first().innerText();
  expect(txt, "cut removed the whole block").not.toContain("tags:");
  expect(txt).toContain("body line");
});

test("frontmatter and callout atoms share the selection ring", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await setUp(page, "atom-ring", "---\ntags: [zap]\n---\n\n:::warning[w]\ninner\n:::\n\ntail\n");
  // select the frontmatter atom
  await clickFrontmatterAtom(page);
  await sleep(300);
  await expect(page.locator(".cm-lp-frontmatter.cm-lp-atom-sel"), "frontmatter rings").toHaveCount(1);
  await expect(page.locator(".cm-lp-atom-selected"), "no legacy ring class").toHaveCount(0);
  // select the callout atom
  await page.locator(".cm-lp-callout-panel").first().click();
  await sleep(300);
  await expect(page.locator(".cm-lp-callout-panel.cm-lp-atom-sel"), "callout panel rings").toHaveCount(1);
  // the ring follows the caret away
  await page.getByText("tail", { exact: true }).click();
  await sleep(300);
  await expect(page.locator(".cm-lp-atom-sel"), "ring clears when the caret leaves").toHaveCount(0);
});
