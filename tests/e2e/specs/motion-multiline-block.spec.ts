import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// vim j/k through pipe tables, plain code blocks and callouts must step one doc line per key, with no skip
// in either direction. Checked in a real browser (happy-dom has no layout engine).
const head = (page: any) => page.evaluate(() => (window as any).__lpHeadLine);
async function vimOn(page: any) {
  await page.getByTestId("vim-toggle").click();
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
}
// Press `key` n times from the current caret and return the head line numbers.
async function motionSeq(page: any, key: string, n: number) {
  const seq = [await head(page)];
  for (let i = 0; i < n; i++) { await page.keyboard.press(key); await sleep(90); seq.push(await head(page)); }
  return seq as number[];
}
// A run that steps by ±1 has no skipped line. A skip shows as a gap (e.g. 1→3).
function isConsecutive(seq: number[], dir: 1 | -1) {
  for (let i = 1; i < seq.length; i++) if (seq[i] !== seq[i - 1] + dir) return false;
  return true;
}
// Content shapes (line 1, a multi-line block, trailing lines) that j from the top and k from the bottom
// must traverse one line at a time.
const CASES: Record<string, string> = {
  pipe: "top\n| A | B |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\nmid\nbot\n",
  code: "top\n```js\nconst a = 1\nconst b = 2\nconst c = 3\n```\nmid\nbot\n",
  callout: "top\n:::info\naa\naa\n:::\nmid\nbot\n",
  // Several block widgets in a row (display math, callout, code fence) can add up motion drift.
  dense: "top\n$$x^2$$\n:::info\naa\naa\n:::\n```js\nconst a = 1\n```\nmid\nbot\n",
  // The code card's header bar is the opening line and every card line has padding and borders. Several
  // tall cards with a rendered widget between them, so padding missing from the heightMap would add up.
  codeCards: "top\n```ts\nconst a = 0\nconst a = 1\nconst a = 2\nconst a = 3\nconst a = 4\nconst a = 5\nconst a = 6\nconst a = 7\nconst a = 8\nconst a = 9\nconst a = 10\nconst a = 11\nconst a = 12\nconst a = 13\n```\n$$x^2$$\n```\nplain 0\nplain 1\nplain 2\nplain 3\nplain 4\nplain 5\nplain 6\nplain 7\nplain 8\nplain 9\nplain 10\nplain 11\n```\nmid\n```py showLineNumbers {2}\nprint( 0\nprint( 1\nprint( 2\nprint( 3\nprint( 4\nprint( 5\nprint( 6\nprint( 7\nprint( 8\nprint( 9\nprint( 10\nprint( 11\nprint( 12\nprint( 13\n```\nbot\n",
};

for (const [name, text] of Object.entries(CASES)) {
  test(`vim j/k step one line through a ${name} block`, async ({ browser }) => {
    const page = await (await newContext(browser)).newPage();
    await openScratch(page, `motion-${name}`);
    await enterEdit(page);
    await page.click("[data-pane=preview] .cm-content");
    await page.keyboard.insertText(text);
    await sleep(500);
    const lines = text.replace(/\n$/, "").split("\n").length;
    await vimOn(page);
    // From the top, every j advances one doc line.
    await page.keyboard.press("g"); await page.keyboard.press("g"); await sleep(120);
    const down = await motionSeq(page, "j", lines - 1);
    expect(isConsecutive(down, 1), `j-seq warped: ${JSON.stringify(down)}`).toBe(true);
    // From the bottom, every k goes back one doc line (an upward skip can be arbitrarily large).
    await page.keyboard.press("G"); await sleep(120);
    const up = await motionSeq(page, "k", lines - 1);
    expect(isConsecutive(up, -1), `k-seq warped: ${JSON.stringify(up)}`).toBe(true);
  });
}
