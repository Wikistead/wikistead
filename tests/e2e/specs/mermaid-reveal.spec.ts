import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Mermaid and plantuml reveal like callouts: a caret inside shows the editable raw source and the
// rich-editor entry pill (✎ / Ctrl+↵). Excalidraw has a modal editUI and stays a single-stop atom
// (atom-motion.spec).
const headLine = (page: any) => page.evaluate(() => (window as any).__lpHeadLine);

test("a caret inside a rendered mermaid reveals its raw source and the entry pill", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "reveal-mermaid");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```mermaid\nflowchart TD\n  A --> B\n```\nbelow\n");
  await sleep(700);
  // rendered as an atom while the caret is outside
  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid]")).toBeVisible();
  // Clicking the diagram puts the caret inside and reveals the raw source.
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").click();
  await sleep(250);
  expect(await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").count()).toBe(0); // no longer rendered
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("```mermaid"); // raw shown
  await expect(page.locator("[data-pane=preview] [data-testid=fence-richui-enter]")).toBeVisible(); // the pill
});

test("moving the caret out re-renders the diagram (enter-to-edit, like a callout)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "reveal-leave");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```mermaid\nflowchart TD\n  A --> B\n```\nbelow\n");
  await sleep(700);
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").click(); // reveal
  await sleep(250);
  expect(await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").count()).toBe(0);
  // Clicking the line below moves the caret out and the diagram re-renders.
  await page.getByText("below", { exact: true }).click();
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid]")).toBeVisible();
});

test("the RichUI-entry pill opens the editUI (rich edit), not raw", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "reveal-pill");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```mermaid\nflowchart TD\n  A --> B\n```\nbelow\n");
  await sleep(700);
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").click(); // reveal → pill
  await sleep(250);
  await page.locator("[data-pane=preview] [data-testid=fence-richui-enter]").click({ force: true });
  await sleep(400);
  await expect(page.locator("[data-pane=preview] [data-testid=mermaid-edit-src]")).toBeVisible(); // the editUI
});

// After the editUI exits (Escape / Done) the caret is placed on the line after the block, so the
// caret-in reveal does not fire again and the rendered diagram is shown.
test("exiting the editUI drops the caret below the block so the diagram shows (not raw)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "reveal-exit");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```mermaid\nflowchart TD\n  A --> B\n```\n\nbelow\n");
  await sleep(700);
  // Open the editUI via ✎ on the rendered atom.
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").hover();
  await sleep(150);
  await page.locator("[data-pane=preview] [data-testid=macro-edit]").first().click({ force: true });
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=mermaid-edit-src]")).toBeVisible();
  // Exit via Done.
  await page.locator("[data-pane=preview] [data-testid=editui-done]").click({ force: true });
  await sleep(500);
  // The diagram re-rendered and the reveal did not fire again on exit.
  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid]")).toBeVisible();
  expect(await page.locator("[data-pane=preview] [data-testid=mermaid-edit-src]").count()).toBe(0);
  // The caret is on line 5, the blank line after the block that ends on line 4.
  expect(await headLine(page)).toBeGreaterThanOrEqual(5);
});

// In a revealed tall mermaid, vim j advances exactly one doc line per key, with no jump across the
// rendered widget's height.
test("motion inside a revealed tall mermaid is one doc line per key (no warp)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "reveal-motion");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```mermaid\nflowchart TD\n  A --> B\n  B --> C\n  C --> D\n```\nbelow\n");
  await sleep(2000); // the SVG mounts → the widget is tall while rendered
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").click(); // reveal the raw source
  await sleep(300);
  expect(await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").count()).toBe(0);
  await page.getByTestId("vim-toggle").click();
  await page.click("[data-pane=preview] .cm-content");
  // Start on the opening fence line (line 2) and step down through the source.
  await page.keyboard.press("Escape");
  await page.keyboard.press("g"); await page.keyboard.press("g"); await sleep(120); // line 1 (top)
  await page.keyboard.press("j"); await sleep(120); // line 2 (```mermaid): revealed, editable
  let prev = await headLine(page);
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("j");
    await sleep(90);
    const cur = await headLine(page);
    expect(cur, `step ${i}: ${prev}→${cur}`).toBe(prev + 1); // exactly one doc line, no warp across the tall region
    prev = cur;
  }
});

// The editUI's source pane follows the outer editor's vim setting. With vim on it opens in normal mode,
// so `x` deletes a character.
test("the mermaid editUI CM6 source pane follows the outer vim setting", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "editui-vim");
  await enterEdit(page);
  await page.getByTestId("vim-toggle").click(); // outer editor vim on
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.keyboard.insertText("```mermaid\nflowchart TD\n```\n\nbelow\n");
  await sleep(600);
  await page.getByText("below", { exact: true }).click(); // caret out → the atom renders
  await sleep(200);
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").hover();
  await sleep(150);
  await page.locator("[data-pane=preview] [data-testid=macro-edit]").first().click({ force: true }); // ✎ → editUI
  const src = page.locator("[data-pane=preview] [data-testid=mermaid-edit-src]");
  await expect(src).toBeVisible();
  await sleep(300); // let the CM6 focus + vim (normal mode) settle
  const before = await src.textContent();
  expect(before).toContain("flowchart TD"); // seeded
  // In normal mode `x` deletes. A non-vim editor would insert "x".
  await page.keyboard.press("x");
  await sleep(200);
  const after = await src.textContent();
  expect(after, `vim x should be a command, not inserted text (was: ${before}, now: ${after})`).not.toContain("x");
});

// In the vim editUI the first Escape goes from insert to normal and the panel stays. Only a normal-mode
// Escape exits (the host defers to the controller's handlesEscape()).
test("in the vim editUI the first Escape does insert→normal (stays), the second exits", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "editui-vim-esc");
  await enterEdit(page);
  await page.getByTestId("vim-toggle").click(); // outer editor vim on
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await page.keyboard.insertText("```mermaid\nflowchart TD\n```\n\nbelow\n");
  await sleep(600);
  await page.getByText("below", { exact: true }).click();
  await sleep(200);
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").hover();
  await sleep(150);
  await page.locator("[data-pane=preview] [data-testid=macro-edit]").first().click({ force: true }); // ✎ → editUI
  const src = page.locator("[data-pane=preview] [data-testid=mermaid-edit-src]");
  await expect(src).toBeVisible();
  await sleep(300);
  await page.keyboard.press("i"); // NORMAL → INSERT
  await page.keyboard.type("XYZ");
  await sleep(150);
  // First Escape: insert to normal, with the panel still open.
  await page.keyboard.press("Escape");
  await sleep(250);
  await expect(src).toBeVisible(); // still editing in the panel
  expect(await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").count()).toBe(0); // not exited
  // Second Escape exits the editUI; a vim Escape returns onto the block with the source revealed.
  await page.keyboard.press("Escape");
  await sleep(450);
  expect(await src.count()).toBe(0);
  expect(await headLine(page)).toBe(1);
});

// Leaving a revealed diagram downward re-mounts the atom, whose SVG renders later and ends up taller than
// the source. The editor must scroll once it settles, or the caret line is pushed out of view.
test("leaving a tall diagram downward keeps the caret on screen after re-render", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 900, height: 440 } })).newPage();
  await openScratch(page, "reveal-reanchor");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // 16 stacked nodes make the SVG far taller than its ~19-line source. Trailing text keeps `BELOWLINE`
  // from being the last line.
  const chain = Array.from({ length: 16 }, (_, i) => `  N${i} --> N${i + 1}`).join("\n");
  await page.keyboard.insertText(`top\n\`\`\`mermaid\nflowchart TD\n${chain}\n\`\`\`\nBELOWLINE\ntail\n`);
  await sleep(1500); // the SVG mounts → the widget is tall while rendered
  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid]")).toBeVisible();

  // Reveal the source by clicking the diagram, then leave downward with Ctrl+End.
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").click();
  await sleep(300);
  expect(await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").count()).toBe(0); // revealed (raw)
  await page.keyboard.press("Control+End"); // exit downward past the fence
  await sleep(1500); // async mermaid render + height settle + the re-anchor within the settle window

  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid]")).toBeVisible(); // re-rendered (atom)
  const vh = page.viewportSize()!.height;
  const rect = await page.evaluate(() => {
    const c = document.querySelector("[data-pane=preview] .cm-cursor-primary") as HTMLElement | null;
    if (!c) return null;
    const r = c.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom };
  });
  expect(rect, "no primary cursor rect").not.toBeNull();
  // The caret is within the viewport after the settle.
  expect(rect!.bottom, `caret bottom ${rect!.bottom} > viewport ${vh} (pushed off-screen)`).toBeLessThanOrEqual(vh);
  expect(rect!.top, `caret top ${rect!.top} < 0 (above viewport)`).toBeGreaterThanOrEqual(0);
});

test("plantuml also reveals its raw source on caret-in (parity with mermaid)", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "reveal-plantuml");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("top\n```plantuml\n@startuml\nA -> B\n@enduml\n```\nbelow\n");
  await sleep(700);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-plantuml]")).toBeVisible();
  await page.locator("[data-pane=preview] [data-testid=macro-plantuml]").click();
  await sleep(250);
  expect(await page.locator("[data-pane=preview] [data-testid=macro-plantuml]").count()).toBe(0);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("```plantuml");
  await expect(page.locator("[data-pane=preview] [data-testid=fence-richui-enter]")).toBeVisible();
});
