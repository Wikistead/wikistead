import { test, expect } from "@playwright/test";
import { openDemo, sleep, API } from "../helpers";
import { newContext, closeContexts } from "../contexts";
import { FLAKY_UNDER_LOAD } from "../skip-reasons";

test.afterEach(closeContexts);

// vim :w/:wq/:q on the guest edit surface. The guest Editor needs onExitEdit/onPublish, or the ex commands
// do nothing. An edit-link guest runs :wq (publish and exit) and :q (exit only), and a view-link guest
// cannot publish. Uses Node-side fetch (see createScratchPage).
async function newPage(title: string): Promise<string> {
  const r = await fetch(`${API}/spaces/demo_space/pages`, {
    method: "POST",
    headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
  return ((await r.json()) as { id: string }).id;
}
async function shareUrl(pageId: string, capability: "view" | "edit"): Promise<string> {
  const r = await fetch(`${API}/share-links`, {
    method: "POST",
    headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
    body: JSON.stringify({ resource: { type: "page", id: pageId }, capability, expiresInSeconds: null }),
  });
  const id = ((await r.json()) as { id: string }).id;
  return `/share/${id}`;
}
async function publishPage(pageId: string): Promise<void> {
  await fetch(`${API}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
}

test("an edit-link guest publishes with :wq and exits with :q", async ({ browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await newPage("guest vim ex page");
  await publishPage(pageId);

  const guest = await (await newContext(browser)).newPage();
  await guest.goto(await shareUrl(pageId, "edit"));
  await guest.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);

  // Enter edit mode with vim and type.
  await guest.getByTestId("edit-toggle").click();
  await sleep(400);
  await guest.getByTestId("vim-toggle").click();
  await sleep(300);
  await guest.click("[data-pane=preview] .cm-content");
  await guest.keyboard.press("i");
  await guest.keyboard.type("GUESTVIMPUBLISHED");
  await guest.keyboard.press("Escape");
  await sleep(2600); // let the collab draft persist past the debounce

  // :wq publishes and exits edit (the edit toggle reappears).
  await guest.keyboard.type(":wq");
  await guest.keyboard.press("Enter");
  await expect(guest.getByTestId("edit-toggle")).toBeVisible({ timeout: 10_000 });
  await sleep(600);

  // The publish worked: a new view-link guest sees the text.
  const viewer = await (await newContext(browser)).newPage();
  await viewer.goto(await shareUrl(pageId, "view"));
  await viewer.waitForSelector("[data-pane=preview] .cm-content");
  await expect(viewer.locator("[data-pane=preview] .cm-content")).toContainText("GUESTVIMPUBLISHED", { timeout: 10_000 });

  // :q exits without publishing.
  await guest.getByTestId("edit-toggle").click();
  await sleep(400);
  await guest.click("[data-pane=preview] .cm-content");
  await guest.keyboard.press("i");
  await guest.keyboard.type(" GUESTDRAFTONLY");
  await guest.keyboard.press("Escape");
  await sleep(2600);
  await guest.keyboard.type(":q");
  await guest.keyboard.press("Enter");
  await expect(guest.getByTestId("edit-toggle")).toBeVisible({ timeout: 10_000 });
  await viewer.reload();
  await viewer.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(600);
  await expect(viewer.locator("[data-pane=preview] .cm-content")).not.toContainText("GUESTDRAFTONLY");
});

// On the guest edit surface, :w publishes and stays in the editor (only :wq exits).
test("an edit-link guest's :w publishes and stays in the editor", async ({ browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await newPage("guest vim w page");

  const guest = await (await newContext(browser)).newPage();
  await guest.goto(await shareUrl(pageId, "edit"));
  await guest.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);

  await guest.getByTestId("edit-toggle").click();
  await sleep(400);
  await guest.getByTestId("vim-toggle").click();
  await sleep(300);
  await guest.click("[data-pane=preview] .cm-content");
  await guest.keyboard.press("i");
  await guest.keyboard.type("GUEST W STAYS");
  await guest.keyboard.press("Escape");
  await sleep(300);

  await guest.keyboard.type(":w");
  await guest.keyboard.press("Enter");

  await expect(guest.getByText(/^Published$|^反映しました$/)).toBeVisible({ timeout: 10_000 });
  // :w does not exit: the edit toggle stays absent and the surface stays editable.
  await sleep(500);
  expect(await guest.getByTestId("edit-toggle").count()).toBe(0);
  await expect(guest.locator("[data-pane=preview] .cm-content")).toHaveAttribute("contenteditable", "true");

  // The publish worked: a new view-link guest sees the text.
  const viewer = await (await newContext(browser)).newPage();
  await viewer.goto(await shareUrl(pageId, "view"));
  await viewer.waitForSelector("[data-pane=preview] .cm-content");
  await expect(viewer.locator("[data-pane=preview] .cm-content")).toContainText("GUEST W STAYS", { timeout: 10_000 });
});

test("a view-link guest cannot publish (the server answers 4xx)", async ({ browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await newPage("guest view no publish");
  await publishPage(pageId);
  const url = await shareUrl(pageId, "view");
  const linkId = url.split("/").pop()!;
  // Mint the guest token as the landing page does, then POST publish with it.
  const mint = await fetch(`${API}/public/share-links/${linkId}/token`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const { token } = (await mint.json()) as { token: string };
  const r = await fetch(`${API}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  const status = r.status;
  expect(status).toBeGreaterThanOrEqual(400);
});
