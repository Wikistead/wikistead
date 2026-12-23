import { test, expect } from "@playwright/test";
import { enterEdit, createScratchPage, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Macro presence is an outline in the peer's colour plus an avatar on each occupied macro block, from a
// peer with the macro's modal open or whose caret is on the atom. It is a read-only overlay and must
// not disturb yCollab cursor sync. The modal case is unit-tested, and this covers the caret case.

test("a peer's caret on a macro atom draws an outline and avatar, and yCollab still syncs", async ({ browser }) => {
  const ctxA = await newContext(browser);
  const ctxB = await newContext(browser);
  const A = await ctxA.newPage();
  const B = await ctxB.newPage();
  try {
    await A.goto("/p/demo");
    await A.waitForSelector("[data-pane=preview] .cm-content");
    const id = await createScratchPage(A, "pres");
    for (const p of [A, B]) {
      await p.goto(`/p/${id}`);
      await p.waitForSelector("[data-pane=preview] .cm-content");
    }
    await sleep(600);
    await enterEdit(A);
    await enterEdit(B);

    // A inserts a callout (a non-modal macro).
    await A.click("[data-pane=preview] .cm-content");
    for (const line of ["intro", "", ":::note", "hello", ":::", "", "tail"]) {
      await A.keyboard.type(line);
      await A.keyboard.press("Enter");
    }
    await sleep(900);
    await expect(B.locator("[data-pane=preview] .cm-lp-callout-panel")).toBeVisible();

    // Both carets at the end: no presence on the callout.
    await B.locator("[data-pane=preview] .cm-content").click();
    await B.keyboard.press("Control+End");
    await A.keyboard.press("Control+End");
    await sleep(400);
    await expect(B.locator("[data-pane=preview] [data-testid=macro-presence]")).toHaveCount(0);

    // A clicks the callout, so A's caret is on the atom. B draws the outline and one avatar.
    await A.locator("[data-pane=preview] .cm-lp-callout-panel").click();
    await sleep(600);
    const boxB = B.locator("[data-pane=preview] [data-testid=macro-presence]");
    await expect(boxB).toHaveCount(1, { timeout: 5000 });
    await expect(boxB.locator(".cm-macro-presence-avatar")).toHaveCount(1);
    // No yCollab caret bar is drawn inside an atom, which is why the outline exists.

    // A moves off the macro and types: the presence clears and A's remote caret renders once on B.
    await A.keyboard.press("Control+End");
    await A.keyboard.type("x");
    await sleep(600);
    await expect(boxB).toHaveCount(0, { timeout: 5000 });
    expect(await B.locator("[data-pane=preview] .cm-ySelectionCaret").count()).toBe(1);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
