import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Vim `/` search must stop on a collapsed macro atom (never inside its hidden source), and character
// edits on an atom must not change the document.

const VIEW = `(() => { const c = document.querySelector("[data-pane=preview] .cm-content"); return c.cmTile?.view ?? document.querySelector("[data-pane=preview] .cm-editor").cmView?.view; })()`;
const doc = (p: Page) => p.evaluate(`${VIEW}.state.doc.toString()`) as Promise<string>;
const head = (p: Page) => p.evaluate(`${VIEW}.state.selection.main.head`) as Promise<number>;
const blocks = (p: Page) =>
  p.evaluate(`(() => { const v = ${VIEW}; let out = []; for (const f of v.state.values) { const b = f && f.blocks; if (Array.isArray(b)) out = out.concat(b); } return out; })()`) as Promise<{ from: number; to: number }[]>;

const TABLE = [
  ":::table",
  "<table>",
  "<tr><th>Head A</th><th>Head B</th></tr>",
  "<tr><td>needle one</td><td>cell b1</td></tr>",
  "<tr><td>cell a2</td><td>cell b2</td></tr>",
  "<tr><td>cell a3</td><td>cell b3</td></tr>",
  "</table>",
  ":::",
].join("\n");
const COLUMNS = "::::columns\n:::column\nleft needle text\nmore left\n:::\n:::column\nright text\nmore right\n:::\n::::";
const EMBED = ":::embed-external\nhttps://example.com/needle\n:::";
const EXCALIDRAW = '```excalidraw\n{"type":"excalidraw","version":2,"elements":[],"appState":{"needle":1}}\n```';
const BODY = `top\n\n${TABLE}\n\n${COLUMNS}\n\n${EMBED}\n\n${EXCALIDRAW}\n\nbot needle after\n`;

async function setup(browser: import("@playwright/test").Browser, label: string) {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `vim-atom-search-${label}-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.evaluate(`(() => { const v = ${VIEW}; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(BODY)} } }); })()`);
  await sleep(900);
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.keyboard.type("gg");
  await sleep(200);
  const bs = await blocks(page);
  expect(bs.length, `four collapsed atoms (got ${JSON.stringify(bs)})`).toBe(4);
  return page;
}

async function search(page: Page, key: string) {
  if (key === "/") { await page.keyboard.type("/needle"); await page.keyboard.press("Enter"); }
  else await page.keyboard.press(key);
  await sleep(250);
}

test("/ and n stop on each atom, then reach the text after them", async ({ browser }) => {
  const page = await setup(browser, "walk");
  const bs = await blocks(page);
  const visits: number[] = [];
  await search(page, "/");
  visits.push(await head(page));
  for (let i = 0; i < 4; i++) { await search(page, "n"); visits.push(await head(page)); }
  const text = (await doc(page)).indexOf("needle after");
  // Each atom once, at its first offset, then the text match.
  expect(visits, `caret stops (atoms at ${JSON.stringify(bs.map((b) => b.from))})`).toEqual([...bs.map((b) => b.from), text]);
  expect(await page.locator("[data-pane=preview] .cm-lp-atom-sel").count()).toBe(0);
  await search(page, "N");
  expect(await head(page)).toBe(bs[3]!.from);
  await search(page, "N");
  expect(await head(page)).toBe(bs[2]!.from);
});

test("x after a search that matched inside an atom leaves the document untouched", async ({ browser }) => {
  const page = await setup(browser, "x");
  const before = await doc(page);
  await search(page, "/");
  for (let i = 0; i < 4; i++) {
    const at = await head(page);
    const onAtom = (await blocks(page)).find((b) => at >= b.from && at <= b.to);
    expect(onAtom, `stop ${i} is on an atom`).toBeTruthy();
    expect(at, `stop ${i} rests on the atom's first offset, not in its hidden source`).toBe(onAtom!.from);
    for (const key of ["x", "X", "~", "J", "D"]) { await page.keyboard.press(key); await sleep(120); }
    await page.keyboard.press("r"); await page.keyboard.press("Z"); await sleep(120);
    expect(await doc(page), `nothing edited on atom ${i}`).toBe(before);
    await page.keyboard.press("Escape");
    await search(page, "n");
  }
});

test("k from below rests on the atom's last line, and x there edits nothing either", async ({ browser }) => {
  const page = await setup(browser, "below");
  const before = await doc(page);
  await page.keyboard.press("G"); await sleep(150);
  await page.keyboard.press("k"); await sleep(150);
  await page.keyboard.press("k"); await sleep(150);
  await page.keyboard.press("k"); await sleep(250);
  const bs = await blocks(page);
  const at = await head(page);
  expect(bs.some((b) => at > b.from && at <= b.to), "caret is on the last atom, entered from below").toBe(true);
  await page.keyboard.press("x"); await sleep(200);
  expect(await doc(page)).toBe(before);
});
