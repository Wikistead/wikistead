import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Entering a slot island must not expose the raw markers (``` or :::) of a macro at the start of the
// slot. The island mounts with an unchosen caret at 0, which the reveal rules ignore until the first
// real click or keystroke. Entry clicks land on the slot's plain text, since clicking the nested macro
// reveals it on purpose.
const DOC = "::::columns\n:::column\n```mermaid\ngraph TD; A-->B;\n```\nafter fence\n:::\n:::column\nBBB\n:::\n::::\n\n::::tabs\n:::tab[One]\n:::note\nhello\n:::\nafter note\n:::\n:::tab[Two]\ntwo\n:::\n::::\n";

// Variant: fence inside tabs, table directive inside columns.
const DOC2 = "::::columns\n:::column\n:::table\n<table><tr><td>x</td></tr></table>\n:::\nafter table\n:::\n:::column\nBBB\n:::\n::::\n\n::::tabs\n:::tab[One]\n```mermaid\ngraph TD; C-->D;\n```\nafter fence2\n:::\n:::tab[Two]\ntwo\n:::\n::::\n";

async function islandRawMarkers(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const island = document.querySelector(".cm-lp-slot-edit-island");
    if (!island) return null;
    const walker = document.createTreeWalker(island, NodeFilter.SHOW_TEXT);
    const visible: string[] = [];
    let n: Node | null;
    while ((n = walker.nextNode())) {
      const el = (n.parentElement as HTMLElement);
      const cs = getComputedStyle(el);
      // The vim fat cursor's glyph is hidden with a transparent colour, so transparent text is excluded.
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0 || cs.color === "rgba(0, 0, 0, 0)") continue;
      const t = (n.textContent || "").trim();
      if (t) visible.push(t);
    }
    const joined = visible.join("|");
    // anyBacktick / anyColon: in vim the fat cursor can paint a single "`" or ":", which "```" detection
    // misses. The fixtures have no other visible colon.
    return { backticks: joined.includes("```"), colons: /(^|\|):{3}/.test(joined), anyBacktick: joined.includes("`"), anyColon: joined.includes(":") };
  });
}

async function setupPage(browser: import("@playwright/test").Browser, doc: string, tag: string, vim = false) {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `island-entry-${tag}-${Date.now().toString(36)}`);
  await enterEdit(page);
  if (vim) {
    await page.getByTestId("vim-toggle").click();
    await expect(page.getByTestId("vim-toggle")).toHaveAttribute("aria-pressed", "true");
  }
  await page.click("[data-pane=preview] .cm-content >> nth=0");
  if (vim) await page.keyboard.press("i"); // insert mode
  await page.keyboard.insertText(doc);
  if (vim) await page.keyboard.press("Escape"); // back to normal mode
  await sleep(1500);
  return page;
}

test("a columns island whose slot begins with a fence opens with the fence rendered", async ({ browser }) => {
  const page = await setupPage(browser, DOC, "a");
  await page.locator("[data-pane=preview] .cm-lp-columns .cm-lp-column").first().getByText(/after (fence$|table)/).click(); // enter via plain text, away from the macro
  await sleep(900);
  const r = await islandRawMarkers(page);
  expect(r, "the island opened").not.toBeNull();
  expect(r!.backticks, "no raw backticks on entry").toBe(false);
  expect(r!.colons, "no raw ::: on entry").toBe(false);
});

test("a tabs island whose slot begins with a callout opens with the callout rendered", async ({ browser }) => {
  const page = await setupPage(browser, DOC, "b");
  await page.locator("[data-pane=preview] .cm-lp-tabs .cm-lp-tabpanel-active").first().getByText(/after (note|fence2)/).click(); // enter via plain text, away from the macro
  await sleep(900);
  const r = await islandRawMarkers(page);
  expect(r).not.toBeNull();
  expect(r!.colons, "no raw ::: on entry").toBe(false);
  expect(r!.backticks).toBe(false);
});

test("table-in-columns and fence-in-tabs enter clean too", async ({ browser }) => {
  const page = await setupPage(browser, DOC2, "c");
  await page.locator("[data-pane=preview] .cm-lp-columns .cm-lp-column").first().getByText(/after (fence$|table)/).click(); // enter via plain text, away from the macro
  await sleep(900);
  const r1 = await islandRawMarkers(page);
  expect(r1).not.toBeNull();
  expect(r1!.colons, "columns × :::table: no raw markers").toBe(false);
  // leave the island, then enter the tabs island
  await page.keyboard.press("Escape");
  await sleep(700);
  await page.locator("[data-pane=preview] .cm-lp-tabs .cm-lp-tabpanel-active").first().getByText(/after (note|fence2)/).click(); // enter via plain text, away from the macro
  await sleep(900);
  const r2 = await islandRawMarkers(page);
  expect(r2).not.toBeNull();
  expect(r2!.backticks, "tabs × fence: no raw backticks").toBe(false);
});

test("a real interaction still reveals, in the island and at top level", async ({ browser }) => {
  const page = await setupPage(browser, DOC, "d");
  // Top level: clicking the rendered mermaid reveals its raw source.
  await page.locator("[data-pane=preview] .cm-lp-columns .cm-lp-column").first().getByText(/after (fence$|table)/).click(); // enter via plain text, away from the macro
  await sleep(900);
  // Inside the island, clicking the rendered nested mermaid reveals it, as at top level.
  const nested = page.locator(".cm-lp-slot-edit-island [data-testid=macro-mermaid], .cm-lp-slot-edit-island .cm-lp-macro-wrap").first();
  await nested.click();
  await sleep(700);
  const r = await islandRawMarkers(page);
  expect(r).not.toBeNull();
  expect(r!.backticks, "a deliberate click still reveals the fence").toBe(true);
});

// vim: the island mounts and paints without a transaction, so the fat cursor could paint the fence char
// under the mount caret. The guard is set through editorAttributes, which survive CodeMirror's focus
// className rebuild. Every entry case is repeated with vim on.
test("with vim on, entering a fence in columns shows no raw glyph", async ({ browser }) => {
  const page = await setupPage(browser, DOC, "va", true);
  await page.locator("[data-pane=preview] .cm-lp-columns .cm-lp-column").first().getByText(/after (fence$|table)/).click(); // enter via plain text, away from the macro
  await sleep(900);
  const r = await islandRawMarkers(page);
  expect(r, "the island opened").not.toBeNull();
  expect(r!.anyBacktick, "no visible backtick, including the fat cursor's glyph").toBe(false);
  expect(r!.colons).toBe(false);
});

test("with vim on, entering a callout in tabs is clean", async ({ browser }) => {
  const page = await setupPage(browser, DOC, "vb", true);
  await page.locator("[data-pane=preview] .cm-lp-tabs .cm-lp-tabpanel-active").first().getByText(/after (note|fence2)/).click(); // enter via plain text, away from the macro
  await sleep(900);
  const r = await islandRawMarkers(page);
  expect(r).not.toBeNull();
  expect(r!.anyColon, "no visible colon, including the fat cursor's glyph").toBe(false);
  expect(r!.anyBacktick).toBe(false);
});

test("with vim on, table-in-columns and fence-in-tabs enter clean", async ({ browser }) => {
  const page = await setupPage(browser, DOC2, "vc", true);
  await page.locator("[data-pane=preview] .cm-lp-columns .cm-lp-column").first().getByText(/after (fence$|table)/).click(); // enter via plain text, away from the macro
  await sleep(900);
  const r1 = await islandRawMarkers(page);
  expect(r1).not.toBeNull();
  expect(r1!.anyColon, "vim: columns × :::table clean (single glyph included)").toBe(false);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape"); // the first Esc may only change mode
  await sleep(700);
  await page.locator("[data-pane=preview] .cm-lp-tabs .cm-lp-tabpanel-active").first().getByText(/after (note|fence2)/).click(); // enter via plain text, away from the macro
  await sleep(900);
  const r2 = await islandRawMarkers(page);
  expect(r2).not.toBeNull();
  expect(r2!.anyBacktick, "vim: tabs × fence clean").toBe(false);
});

test("island editing still works with vim on", async ({ browser }) => {
  const page = await setupPage(browser, DOC, "vd", true);
  await page.locator("[data-pane=preview] .cm-lp-columns .cm-lp-column").first().getByText(/after (fence$|table)/).click(); // enter via plain text, away from the macro
  await sleep(900);
  const island = page.locator("[data-testid=slot-edit-island]");
  await expect(island).toHaveCount(1);
  // A deliberate caret move (j) then insert. The guard must not block normal vim editing.
  await page.keyboard.press("j");
  await sleep(200);
  await page.keyboard.press("i");
  await page.keyboard.type("VIMEDIT ");
  await sleep(300);
  expect(await island.locator(".cm-content").first().innerText(), "typed text landed in the island").toContain("VIMEDIT");
  // A deliberate motion still reveals: Esc to normal, gg to the fence head.
  await page.keyboard.press("Escape");
  await page.keyboard.type("gg");
  await sleep(500);
  const r = await islandRawMarkers(page);
  expect(r).not.toBeNull();
  expect(r!.backticks, "a deliberate vim motion onto the fence still reveals").toBe(true);
});
