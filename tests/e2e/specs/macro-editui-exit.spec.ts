import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A fence macro's inline editUI (mermaid/plantuml) needs its own exit, because the widget's
// ignoreEvent()=true swallows Escape. The host wires Escape and a Done button that commit and re-render.
async function openMermaidEditUI(page: any) {
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```mermaid\nflowchart TD\n  A --> B\n```\n\nbelow\n");
  await sleep(500);
  await page.locator("[data-pane=preview] [data-testid=macro-mermaid]").hover();
  await sleep(150);
  await page.locator("[data-pane=preview] [data-testid=macro-edit]").first().click({ force: true });
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=mermaid-edit-src]")).toBeVisible();
}

test("Escape exits the mermaid editUI and commits the edit", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "editui-esc");
  await enterEdit(page);
  await openMermaidEditUI(page);
  await page.locator("[data-pane=preview] [data-testid=mermaid-edit-src]").click();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("flowchart TD\n  X --> Y");
  await sleep(200);
  await page.keyboard.press("Escape");
  await sleep(600);
  // Back to the rendered widget, textarea gone.
  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid]")).toBeVisible();
  expect(await page.locator("[data-pane=preview] [data-testid=mermaid-edit-src]").count()).toBe(0);
  // The edit was committed (read via Source).
  await page.getByTestId("displaymode-source").click();
  await sleep(250);
  expect(await page.locator("[data-pane=preview] .cm-content").innerText()).toContain("X --> Y");
});

test("the Done button exits the editUI back to the rendered diagram", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "editui-done");
  await enterEdit(page);
  await openMermaidEditUI(page);
  await expect(page.locator("[data-pane=preview] [data-testid=editui-done]")).toBeVisible();
  await page.locator("[data-pane=preview] [data-testid=editui-done]").click({ force: true });
  await sleep(600);
  await expect(page.locator("[data-pane=preview] [data-testid=macro-mermaid]")).toBeVisible();
  expect(await page.locator("[data-pane=preview] [data-testid=mermaid-edit-src]").count()).toBe(0);
});

// Typing an invalid diagram does not collapse the editUI preview to a one-line error: the pane keeps its
// height during the async re-render, which is debounced.
test("the mermaid editUI preview keeps its height while typing an invalid diagram", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "editui-height");
  await enterEdit(page);
  await openMermaidEditUI(page);
  const preview = page.locator("[data-pane=preview] [data-testid=mermaid-edit-preview]");
  await sleep(500); // the initial valid diagram renders
  const h0 = await preview.evaluate((el) => el.getBoundingClientRect().height);
  expect(h0).toBeGreaterThan(40); // a rendered SVG with real height

  // Replace the source with text mermaid cannot parse, so the debounced render fails.
  await page.locator("[data-pane=preview] [data-testid=mermaid-edit-src]").click();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("this is definitely not a valid mermaid diagram");
  await sleep(500); // > debounce (150ms) + render
  const h1 = await preview.evaluate((el) => el.getBoundingClientRect().height);
  // The pane keeps its height (min-height).
  expect(h1).toBeGreaterThanOrEqual(h0 - 8);
});

// mermaid.render with no container appends a ~150px in-flow node to <body> to measure text, which
// overflows the window. Rendering uses an off-flow sandbox (position:fixed, visibility:hidden) instead.
test("mermaid renders measure off-flow and the window never overflows", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "editui-body");
  await enterEdit(page);
  await openMermaidEditUI(page);
  await sleep(400);
  // Install the watcher after mount so only the renders below are measured.
  await page.evaluate(() => {
    const rec = { inflow: 0, baseOver: document.documentElement.scrollHeight - document.documentElement.clientHeight, maxOver: 0 };
    (window as Window & typeof globalThis & { __overflowRecord?: typeof rec }).__overflowRecord = rec;
    const mo = new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of Array.from(m.addedNodes)) {
          if (n.nodeType !== 1) continue;
          const el = n as HTMLElement;
          if (el.parentElement !== document.body) continue; // only direct body children
          const cs = getComputedStyle(el);
          // An in-flow, visible node that takes space would overflow the window.
          if ((cs.position === "static" || cs.position === "relative") && cs.visibility !== "hidden" && el.offsetHeight > 0) rec.inflow++;
        }
      }
      const over = document.documentElement.scrollHeight - document.documentElement.clientHeight;
      if (over > rec.maxOver) rec.maxOver = over;
    });
    mo.observe(document.body, { childList: true });
  });
  // Several distinct renders, each with a new measuring node.
  await page.locator("[data-pane=preview] [data-testid=mermaid-edit-src]").click();
  for (const t of ["flowchart TD\n  A-->B\n  B-->C", "flowchart LR\n  X-->Y", "flowchart TD\n  P-->Q\n  Q-->R\n  R-->S"]) {
    await page.keyboard.press("Control+a");
    await page.keyboard.type(t);
    await sleep(350); // > debounce + render
  }
  const rec = await page.evaluate(() => (window as Window & typeof globalThis & { __overflowRecord?: { inflow: number; baseOver: number; maxOver: number } }).__overflowRecord!);
  expect(rec.inflow, "mermaid appended an in-flow node to <body> during render (window scrollbar flash)").toBe(0);
  expect(rec.maxOver, "the document overflowed vertically during a render").toBeLessThanOrEqual(rec.baseOver + 2);
});
