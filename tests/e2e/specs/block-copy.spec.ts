import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The right-click "Copy block" entry copies the canonical source of the innermost macro (markers
// included) without changing the doc. Ctrl+C on a clicked block does the same.

const FENCE = "```mermaid\ngraph TD; A-->B;\n```";
const NOTE = ":::note\nAAA note\n:::";

test("right-click Copy block takes the whole fence source without changing the doc", async ({ browser }) => {
  const ctx = await newContext(browser, { permissions: ["clipboard-read", "clipboard-write"] });
  const page = await ctx.newPage();
  await openScratch(page, `block-copy-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content >> nth=0");
  await page.keyboard.insertText(`top\n\n${FENCE}\n\nbot\n`);
  await sleep(1200);
  const before = await page.locator("[data-pane=preview] .cm-content").innerText();

  await page.locator("[data-testid=macro-mermaid]").first().click({ button: "right" });
  await sleep(300);
  const entry = page.getByTestId("ctx-item-copyblock");
  await expect(entry, "the Copy block entry appears on a macro block").toBeVisible();
  await entry.dispatchEvent("mousedown"); // the menu acts on mousedown, see context-menu.ts item()
  await sleep(300);
  expect(await page.evaluate(() => navigator.clipboard.readText()), "source includes the fence markers").toBe(FENCE);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText(), "copy is read-only").toBe(before);
});

test("on a nested macro the innermost block is copied", async ({ browser }) => {
  const ctx = await newContext(browser, { permissions: ["clipboard-read", "clipboard-write"] });
  const page = await ctx.newPage();
  await openScratch(page, `block-copy-nested-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content >> nth=0");
  await page.keyboard.insertText(`top\n\n::::columns\n:::column\n${NOTE}\n:::\n:::column\nBBB text\n:::\n::::\n\nbot\n`);
  await sleep(1200);
  await page.getByText("bot").click(); // caret away so the container renders as a widget
  await sleep(300);

  await page.getByText("AAA note").click({ button: "right" });
  await sleep(300);
  const entry = page.getByTestId("ctx-item-copyblock");
  await expect(entry).toBeVisible();
  await entry.dispatchEvent("mousedown");
  await sleep(300);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip, "the innermost note with fences").toBe(NOTE);
  expect(clip, "not the container").not.toContain("columns");
});

test("Ctrl+C on a clicked nested macro copies the whole block source", async ({ browser }) => {
  const ctx = await newContext(browser, { permissions: ["clipboard-read", "clipboard-write"] });
  const page = await ctx.newPage();
  await openScratch(page, `block-copy-keys-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content >> nth=0");
  await page.keyboard.insertText(`top

::::columns
:::column
${NOTE}
:::
:::column
BBB text
:::
::::

bot
`);
  await sleep(1200);
  await page.getByText("bot").click();
  await sleep(300);
  await page.getByText("AAA note").click(); // enters the slot island with the note selected
  await sleep(500);
  await page.keyboard.press("Control+c");
  await sleep(300);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip, "the whole nested block, fences included").toBe(NOTE);
});

// The tests below click the rendered block and press Ctrl+C. The copy event can target widget DOM or
// document.body (which CM drops), a click can leave the caret on a marker line, and some widgets never
// park the caret on the block.

const EXCALIDRAW = '```excalidraw\n{ "type": "excalidraw", "version": 2, "elements": [], "appState": {} }\n```';
const DETAILS = ":::details[Summary]\nDDD hidden body\n:::";
const TABS = "::::tabs\n:::tab[One]\n```mermaid\ngraph TD; X-->Y;\n```\n:::\n:::tab[Two]\nTTT text\n:::\n::::";

async function mouseCopyPage(browser: import("@playwright/test").Browser, tag: string, source: string) {
  const ctx = await newContext(browser, { permissions: ["clipboard-read", "clipboard-write"] });
  const page = await ctx.newPage();
  await openScratch(page, `block-copy-mouse-${tag}-${Date.now().toString(36)}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content >> nth=0");
  await page.keyboard.insertText(`# heading top\n\n${source}\n\nbot\n`);
  await sleep(1500);
  await page.getByText("bot").click(); // caret away so the block renders as a widget
  await sleep(400);
  await page.evaluate(() => navigator.clipboard.writeText("SENTINEL")); // so a stale clipboard is detected
  return page;
}
const readClip = (page: import("@playwright/test").Page) => page.evaluate(() => navigator.clipboard.readText());

for (const [tag, source, locate] of [
  ["mermaid fence", FENCE, (p: import("@playwright/test").Page) => p.locator("[data-pane=preview] [data-testid=macro-mermaid]").first()],
  ["excalidraw fence (parked atom)", EXCALIDRAW, (p: import("@playwright/test").Page) => p.locator("[data-pane=preview] [data-testid=macro-excalidraw]").first()],
  [":::note directive", NOTE, (p: import("@playwright/test").Page) => p.locator("[data-pane=preview] [data-testid=callout-panel]").first()],
  [":::details", DETAILS, (p: import("@playwright/test").Page) => p.locator("[data-pane=preview] .cm-lp-details-collapsible").first()],
] as const) {
  test(`clicking a ${tag} then Ctrl+C copies the whole source`, async ({ browser }) => {
    const page = await mouseCopyPage(browser, tag.split(" ")[0]!, source);
    await locate(page).click();
    await sleep(500);
    await page.keyboard.press("Control+c");
    await sleep(400);
    expect(await readClip(page), "source includes the markers").toBe(source);
  });
}

test("a block click never copies a bare ```mermaid line", async ({ browser }) => {
  const page = await mouseCopyPage(browser, "frag", FENCE);
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").first().click();
  await sleep(500);
  await page.keyboard.press("Control+c");
  await sleep(400);
  const clip = await readClip(page);
  expect(clip.trim(), "not a one-line fragment").not.toBe("```mermaid");
  expect(clip, "clipboard was written").not.toBe("SENTINEL");
});

test("arrowing onto the marker line then Ctrl+C copies the whole source", async ({ browser }) => {
  // The last-clicked-widget record is cleared by non-copy keydowns, so this exercises the marker-line
  // rule alone.
  const page = await mouseCopyPage(browser, "kbd", FENCE);
  await page.locator("[data-pane=preview] .cm-content").getByText("heading top").click(); // the `# ` marker is hidden in Live, and this skips the ToC entry
  await sleep(300);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown"); // blockEntry moves the caret into the atom, onto its opening line
  await sleep(400);
  await page.keyboard.press("Control+c");
  await sleep(400);
  expect(await readClip(page), "whole source").toBe(FENCE);
});

test("a tabs panel click then Ctrl+C copies the innermost block", async ({ browser }) => {
  const page = await mouseCopyPage(browser, "tabsp", TABS);
  await page.locator("[data-pane=preview] .cm-lp-tabs, [data-pane=preview] [data-testid=macro-tabs]").first().click();
  await sleep(500);
  await page.keyboard.press("Control+c");
  await sleep(400);
  expect(await readClip(page), "the inner fence, not the container").toBe("```mermaid\ngraph TD; X-->Y;\n```");
});

test("a tabs chrome click then Ctrl+C copies the whole container", async ({ browser }) => {
  const page = await mouseCopyPage(browser, "tabsc", TABS);
  const bb = (await page.locator("[data-pane=preview] .cm-lp-macro-wrap").first().boundingBox())!;
  await page.mouse.click(bb.x + bb.width - 6, bb.y + 4); // the wrap's top-right border, clear of slots and tab buttons
  await sleep(500);
  await page.keyboard.press("Control+c");
  await sleep(400);
  expect(await readClip(page), "container source in full").toBe(TABS);
});

test("Ctrl+C on a revealed content line copies only that line", async ({ browser }) => {
  // clicking into revealed source keeps CM's copy-the-line default
  const page = await mouseCopyPage(browser, "edit", FENCE);
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").first().click(); // reveals
  await sleep(400);
  await page.getByText("graph TD; A-->B;").click(); // a caret placement on a raw line
  await sleep(300);
  await page.keyboard.press("Control+c");
  await sleep(400);
  expect(await readClip(page), "CM's copy-the-line default").toBe("graph TD; A-->B;");
});

// The fence header's content-copy button is tested in public-page.spec.ts (`.cm-lp-code-copy`).
