import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Vim dd/yy/p on a fence, table header or delimiter line of a revealed block act on the whole block, so
// no dangling `:::` or headerless table is left. Body lines behave as ordinary text.

const VIEW = `(() => { const c = document.querySelector("[data-pane=preview] .cm-content"); return c.cmTile?.view ?? document.querySelector("[data-pane=preview] .cm-editor").cmView?.view; })()`;
const doc = (p: Page) => p.evaluate(`${VIEW}.state.doc.toString()`) as Promise<string>;
const caretTo = (p: Page, pos: number) => p.evaluate(`(() => { const v = ${VIEW}; v.dispatch({ selection: { anchor: ${pos} } }); v.focus(); })()`);

const BLOCKS: Record<string, string> = {
  todo: ":::todo[Tasks]\n- [ ] one\n- [ ] two\n- [x] three\n- [ ] four\n:::",
  callout: ":::note[Title]\nline one\nline two\nline three\n:::",
  details: ":::details[Sum]\nline one\nline two\n:::",
  tagged: ":::tagged[x]\n:::",
  mermaid: "```mermaid\ngraph TD\nA-->B\nA-->C\nB-->D\n```",
  plantuml: "```plantuml\n@startuml\nA -> B\nB -> C\n@enduml\n```",
  gfm: "| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |",
};
const TAIL = "\n\nbot\n\n:::warning\nlater\n:::\n";
const BODY = `top\n\n${Object.values(BLOCKS).join("\n\n")}${TAIL}`;

async function setup(browser: import("@playwright/test").Browser, label: string) {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `vim-line-op-${label}-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.evaluate(`(() => { const v = ${VIEW}; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(BODY)} } }); })()`);
  await sleep(900);
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  return page;
}

// opener and closer lines of a block (header and delimiter rows for a table)
function structureLines(name: string): number[] {
  const src = BLOCKS[name]!;
  const at = BODY.indexOf(src);
  if (name === "gfm") return [at, at + src.indexOf("| ---")];
  return [at, at + src.lastIndexOf("\n") + 1];
}

test("dd on a macro fence or table header/delimiter row deletes the whole block", async ({ browser }) => {
  const page = await setup(browser, "dd");
  for (const name of Object.keys(BLOCKS)) {
    for (const pos of structureLines(name)) {
      await caretTo(page, pos);
      await page.keyboard.press("Escape");
      await sleep(250);
      await page.keyboard.type("dd");
      await sleep(300);
      const after = await doc(page);
      const expected = BODY.replace(`${BLOCKS[name]}\n`, "");
      expect(after, `${name} dd at offset ${pos}`).toBe(expected);
      await page.keyboard.press("u");
      await sleep(300);
      expect(await doc(page), `${name}: undo restores`).toBe(BODY);
    }
  }
});

test("dd on a body line of a revealed macro stays a one-line delete", async ({ browser }) => {
  const page = await setup(browser, "body");
  await caretTo(page, BODY.indexOf("- [ ] two"));
  await page.keyboard.press("Escape");
  await sleep(250);
  await page.keyboard.type("dd");
  await sleep(300);
  expect(await doc(page)).toBe(BODY.replace("- [ ] two\n", ""));
});

test("yy on a revealed macro's fence yanks the whole block, which p puts after it and P before", async ({ browser }) => {
  const page = await setup(browser, "yy");
  for (const name of Object.keys(BLOCKS)) {
    const src = BLOCKS[name]!;
    const [open] = structureLines(name);
    await caretTo(page, open!);
    await page.keyboard.press("Escape");
    await sleep(250);
    await page.keyboard.type("yy");
    await sleep(200);
    await page.keyboard.press("p");
    await sleep(300);
    expect(await doc(page), `${name}: yy p duplicates the block below itself`).toBe(BODY.replace(`${src}\n`, `${src}\n${src}\n`));
    await page.keyboard.press("u");
    await sleep(300);
    await caretTo(page, open!);
    await page.keyboard.press("Escape");
    await sleep(250);
    await page.keyboard.press("P");
    await sleep(300);
    expect(await doc(page), `${name}: P puts the block above itself`).toBe(BODY.replace(`${src}\n`, `${src}\n${src}\n`));
    await page.keyboard.press("u");
    await sleep(300);
    expect(await doc(page), `${name}: undo restores`).toBe(BODY);
  }
});

test("yy on a closing fence, then G p, appends the whole block at the end", async ({ browser }) => {
  const page = await setup(browser, "yyG");
  const close = structureLines("todo")[1]!;
  await caretTo(page, close);
  await page.keyboard.press("Escape");
  await sleep(250);
  await page.keyboard.type("yy");
  await sleep(200);
  await page.keyboard.press("G");
  await sleep(200);
  await page.keyboard.press("p");
  await sleep(300);
  expect((await doc(page)).endsWith(`${BLOCKS.todo}\n`) || (await doc(page)).endsWith(BLOCKS.todo!)).toBe(true);
  expect((await doc(page)).startsWith(BODY.trimEnd())).toBe(true);
});

// Vim's own put would land inside a collapsed atom's hidden source.
test("yy then p on a collapsed :::table atom puts the copy after the whole table", async ({ browser }) => {
  const table = ":::table\n<table>\n<tr><th>A</th><th>B</th></tr>\n<tr><td>1</td><td>2</td></tr>\n<tr><td>3</td><td>4</td></tr>\n</table>\n:::";
  const body = `top\n\n${table}\n\n${BLOCKS.callout}\n\nbot\n`;
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `vim-line-op-atom-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.evaluate(`(() => { const v = ${VIEW}; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(body)} } }); })()`);
  await sleep(900);
  await page.getByTestId("vim-toggle").click();
  await sleep(300);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.keyboard.type("gg");
  await page.keyboard.press("j"); await sleep(150);
  await page.keyboard.press("j"); await sleep(250); // on the table atom
  expect(await page.locator("[data-pane=preview] .cm-lp-atom-sel").count(), "the selection ring is on the table").toBe(1);
  await page.keyboard.type("yy"); await sleep(200);
  await page.keyboard.press("p"); await sleep(400);
  expect(await doc(page)).toBe(body.replace(`${table}\n`, `${table}\n${table}\n`));
});
