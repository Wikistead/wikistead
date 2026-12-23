import { test, expect, type Browser } from "@playwright/test";
import { enterEdit, createScratchPage, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Presence clears when a peer leaves edit mode, not only on disconnect: the collab connection stays open,
// so the edit-surface teardown clears the caret and macroEdit fields itself.
test("leaving edit mode clears the peer-visible caret and sync stays connected", async ({ browser }: { browser: Browser }) => {
  const ctxA = await newContext(browser);
  const ctxB = await newContext(browser);
  const A = await ctxA.newPage();
  const B = await ctxB.newPage(); // observer
  try {
    await A.goto("/p/demo");
    await A.waitForSelector("[data-pane=preview] .cm-content");
    const id = await createScratchPage(A, "presence-clear");
    for (const p of [A, B]) {
      await p.goto(`/p/${id}`);
      await p.waitForSelector("[data-pane=preview] .cm-content");
    }
    await sleep(600);
    await enterEdit(A);
    await enterEdit(B);

    // A places a caret and B sees one remote caret.
    await A.click("[data-pane=preview] .cm-content");
    await A.keyboard.type("presence caret");
    await sleep(900);
    await expect(B.locator("[data-pane=preview] .cm-ySelectionCaret")).toHaveCount(1, { timeout: 8000 });

    // A leaves edit mode by publishing.
    await A.getByTestId("publish-page").click();
    await expect(A.getByTestId("edit-toggle")).toBeVisible({ timeout: 8000 });

    // B: A's caret disappears while A's tab and connection stay open.
    await expect(B.locator("[data-pane=preview] .cm-ySelectionCaret")).toHaveCount(0, { timeout: 8000 });

    // The connection is still live: A re-enters edit and types. The text syncs to B and the caret returns.
    await enterEdit(A);
    await A.click("[data-pane=preview] .cm-content");
    await A.keyboard.press("End");
    await A.keyboard.type(" back");
    await sleep(1200);
    await expect(B.locator("[data-pane=preview] .cm-content")).toContainText("presence caret back", { timeout: 8000 });
    await expect(B.locator("[data-pane=preview] .cm-ySelectionCaret")).toHaveCount(1, { timeout: 8000 });
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
