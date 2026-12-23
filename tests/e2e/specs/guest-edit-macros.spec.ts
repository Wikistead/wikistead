import { test, expect } from "@playwright/test";
import { openDemo, enterEdit, sleep, API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Macros render on the guest edit-share surface. mermaid is client-only, so a rendered diagram shows the
// live-preview extension is active there. Server-rendered macros (plantuml/Kroki, transclude) get pageId
// on the guest Editor, but the e2e stack has no Kroki, so they are checked by hand. Uses Node-side fetch
// because `member` is still on about:blank (see createScratchPage).
async function newPage(title: string): Promise<string> {
  const r = await fetch(`${API}/spaces/demo_space/pages`, {
    method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" }, body: JSON.stringify({ title }),
  });
  return ((await r.json()) as { id: string }).id;
}
async function editShareUrl(pageId: string): Promise<string> {
  const r = await fetch(`${API}/share-links`, {
    method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
    body: JSON.stringify({ resource: { type: "page", id: pageId }, capability: "edit", expiresInSeconds: null }),
  });
  const id = ((await r.json()) as { id: string }).id;
  return `/share/${id}`;
}

test("an edit-share guest renders a mermaid diagram on the guest surface", async ({ browser }) => {
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await newPage("guest-macro");
  await member.goto(`/p/${pageId}`);
  await member.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(300);
  await enterEdit(member);
  await member.click("[data-pane=preview] .cm-content");
  await member.keyboard.insertText("top\n```mermaid\nflowchart TD\n  A --> B\n```\nbelow\n");
  await sleep(2800); // collab debounce so the edit guest loads this draft

  const url = await editShareUrl(pageId);
  const guest = await (await newContext(browser)).newPage();
  await guest.goto(url);
  await guest.waitForSelector("[data-pane=preview] .cm-content", { timeout: 10000 });
  await sleep(800);
  await enterEdit(guest);
  await sleep(500);
  await guest.getByText("below").click(); // caret off the block so the diagram renders

  // The diagram renders as an <svg> on the guest surface.
  await expect(guest.locator("[data-pane=preview] [data-testid=macro-mermaid] svg").first()).toBeVisible({ timeout: 15000 });
  expect(await guest.locator("[data-pane=preview] .cm-content").innerText()).not.toContain("flowchart TD"); // rendered
});
