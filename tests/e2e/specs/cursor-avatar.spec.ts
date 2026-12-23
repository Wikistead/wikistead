import { test, expect, type Browser } from "@playwright/test";
import { enterEdit, createScratchPage, sleep, DEV_USER_SHOWN } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A remote collaborator's caret shows an avatar and name flag. Uses its own page so presence carets
// do not linger into other specs.
test("a remote caret shows an avatar + name flag", async ({ browser }: { browser: Browser }) => {
  const ctxA = await newContext(browser);
  const ctxB = await newContext(browser);
  const A = await ctxA.newPage();
  const B = await ctxB.newPage(); // observer
  try {
    // A real throwaway page, so no other test's ghosts appear.
    await A.goto("/p/demo");
    await A.waitForSelector("[data-pane=preview] .cm-content");
    const id = await createScratchPage(A, "cursor-avatar");
    for (const p of [A, B]) {
      await p.goto(`/p/${id}`);
      await p.waitForSelector("[data-pane=preview] .cm-content");
    }
    await sleep(600);
    await enterEdit(A);
    await enterEdit(B);

    await A.click("[data-pane=preview] .cm-content");
    await A.keyboard.type("hello from A");
    await sleep(900);

    const name = B.locator("[data-pane=preview] .cm-remoteCursorName").first();
    const avatar = B.locator("[data-pane=preview] .cm-remoteCursorAvatar").first();
    // The name and initials are CSS pseudo-element content, so assert the data-* attributes.
    // The token's `name` claim differs from its subject, so this checks the display-name path.
    await expect(name).toHaveAttribute("data-name", DEV_USER_SHOWN);
    await expect(avatar).toHaveAttribute("data-initials", "DU");
    expect(await avatar.locator("img").count()).toBe(0);

    // The flag must not add a second yCollab caret.
    expect(await B.locator("[data-pane=preview] .cm-ySelectionCaret").count()).toBe(1);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
