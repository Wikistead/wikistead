import { test, expect, type Browser } from "@playwright/test";
import { enterEdit, createScratchPage, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Typing does not re-render <Editor/>, and rapid page switching leaks no remote carets.
test("typing does not re-render React and page switching leaks no cursors", async ({ browser }: { browser: Browser }) => {
  const O = await (await newContext(browser)).newPage(); // observer
  const E = await (await newContext(browser)).newPage(); // switches pages

  // Client-side route switch, no full reload.
  const nav = (page: typeof E, path: string) =>
    page.evaluate((p) => { history.pushState({}, "", p); window.dispatchEvent(new PopStateEvent("popstate")); }, path);

  // Two throwaway pages, so no other test's cursors show up.
  await O.goto("/p/demo");
  await O.waitForSelector("[data-pane=preview] .cm-content");
  const a = await createScratchPage(O, "fdn-a");
  const b = await createScratchPage(O, "fdn-b");

  await O.goto(`/p/${a}`);
  await E.goto(`/p/${a}`);
  for (const p of [O, E]) await p.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(1200);

  // The observer must be in edit: view mode renders the published snapshot without awareness carets.
  await enterEdit(O);

  // Capture the render baseline after entering edit, so only typing is measured.
  await enterEdit(E);
  // Typing must not re-render React, because content lives in Y.Text.
  const r0 = await E.evaluate(() => (window as any).__editorRenders ?? 0);
  await E.click("[data-pane=preview] .cm-content");
  await E.keyboard.type("the quick brown fox");
  await sleep(300);
  const r1 = await E.evaluate(() => (window as any).__editorRenders ?? 0);
  expect(r1).toBe(r0);

  // After rapid A/B switching the observer must see exactly one remote caret.
  for (let i = 0; i < 5; i++) {
    await nav(E, `/p/${b}`);
    await sleep(250);
    await nav(E, `/p/${a}`);
    await E.waitForSelector("[data-pane=preview] .cm-content");
    // Switching remounts the editor in view mode, so re-enter edit to publish the caret.
    await enterEdit(E);
    await E.click("[data-pane=preview] .cm-content");
    await E.keyboard.press("ArrowRight");
    await sleep(250);
  }
  await sleep(800);
  const ghosts = await O.evaluate(() => document.querySelectorAll("[data-pane=preview] .cm-ySelectionCaret").length);
  expect(ghosts).toBe(1);
});
