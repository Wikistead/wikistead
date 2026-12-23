import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// In vim, leaving a mermaid/plantuml edit panel with Escape puts the caret back on the block. Landing on the
// line below it is the regression.

const VIEW = `(() => { const c = document.querySelector("[data-pane=preview] .cm-content"); return c.cmTile?.view ?? document.querySelector("[data-pane=preview] .cm-editor").cmView?.view; })()`;
const doc = (p: Page) => p.evaluate(`${VIEW}.state.doc.toString()`) as Promise<string>;
const headLine = (p: Page) => p.evaluate(`(() => { const v = ${VIEW}; return v.state.doc.lineAt(v.state.selection.main.head).number; })()`) as Promise<number>;

const MERMAID = "```mermaid\ngraph TD\nA-->B\nA-->C\nB-->D\n```";
const PLANTUML = "```plantuml\n@startuml\nA -> B\nB -> C\n@enduml\n```";
// lines: 1 top · 2 blank · 3-8 mermaid · 9 blank · 10-15 plantuml · 16 blank · 17-22 mermaid · 23 blank · 24 below
const BODY = `top\n\n${MERMAID}\n\n${PLANTUML}\n\n${MERMAID}\n\nbelow\nbot\n`;

for (const [name, firstLine, edited] of [["mermaid", 17, "Zgraph TD"], ["plantuml", 10, "Z@startuml"]] as const) {
  test(`Escape from the ${name} edit panel returns the caret onto the block`, async ({ browser }) => {
    const page = await (await newContext(browser)).newPage();
    await openScratch(page, `vim-diagram-exit-${name}-${Date.now()}`);
    await enterEdit(page);
    await page.click("[data-pane=preview] .cm-content");
    await page.evaluate(`(() => { const v = ${VIEW}; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(BODY)} } }); })()`);
    await sleep(900);
    await page.getByTestId("vim-toggle").click();
    await sleep(300);
    await page.click("[data-pane=preview] .cm-content");
    await page.keyboard.press("Escape");
    await page.keyboard.press("G"); await sleep(200);
    // walk up with k to the block's opening fence line
    for (let i = 0; i < 40 && (await headLine(page)) !== firstLine; i++) { await page.keyboard.press("k"); await sleep(90); }
    expect(await headLine(page), "the caret is on the block's opening line").toBe(firstLine);

    await page.keyboard.press("Control+Enter"); await sleep(500);
    const panel = page.locator(`[data-pane=preview] [data-testid=${name}-edit-src]`);
    await expect(panel).toBeVisible();
    await page.keyboard.press("i"); await sleep(100);
    await page.keyboard.type("Z"); await sleep(150);
    await page.keyboard.press("Escape"); await sleep(250); // insert to normal. The panel stays
    await expect(panel).toBeVisible();
    await page.keyboard.press("Escape"); await sleep(500); // closes the panel

    expect(await panel.count(), "the panel closed").toBe(0);
    expect(await doc(page), "the edit was committed").toContain(edited);
    expect(await headLine(page), "the caret is back on the block it entered").toBe(firstLine);
    // the next motion is relative to the block
    await page.keyboard.press("k"); await sleep(150);
    expect(await headLine(page)).toBe(firstLine - 1);
  });
}
