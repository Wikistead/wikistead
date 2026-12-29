import { test, expect, type Browser, type Page } from "@playwright/test";
import { createScratchPage, publishAndWait } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The live-editing server answers late, so the page is on screen before it can be edited.
async function slowPage(browser: Browser): Promise<Page> {
  const page = await (await newContext(browser)).newPage();
  await page.routeWebSocket(/\/collab/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((m) => { setTimeout(() => server.send(m), 600); });
    server.onMessage((m) => { setTimeout(() => socket.send(m), 600); });
  });
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  return page;
}
const root = (page: Page) => page.locator("[data-editor-sync]");
const lines = (page: Page) => page.locator("[data-pane=preview] .cm-line");

test("a new page can be typed in as soon as it is ready, without a click", async ({ browser }) => {
  const page = await slowPage(browser);
  const id = await createScratchPage(page, "Ready to type");
  await page.goto(`/p/${id}?edit=1`);
  await expect(root(page)).toHaveAttribute("data-editor-sync", "loading");
  await expect(page.getByTestId("editor-sync-loading")).toBeVisible();
  await expect(root(page)).toHaveAttribute("data-editor-sync", "ready");
  await page.keyboard.type("typed at once");
  await expect(lines(page).first()).toHaveText("typed at once");
});

test("a click made before the page is ready says where the text goes", async ({ browser }) => {
  const author = await (await newContext(browser)).newPage();
  const id = await createScratchPage(author, "Clicked early");
  await author.goto(`/p/${id}?edit=1`);
  await expect(root(author)).toHaveAttribute("data-editor-sync", "ready");
  await author.locator("[data-pane=preview] .cm-content").click();
  await author.keyboard.type("first line\n\nsecond line\n\nthird line");
  await publishAndWait(author, id, "third line");
  await author.close();

  const page = await slowPage(browser);
  await page.goto(`/p/${id}?edit=1`);
  await expect(root(page)).toHaveAttribute("data-editor-sync", "loading");
  const box = (await lines(page).filter({ hasText: "second line" }).boundingBox())!;
  await page.mouse.click(box.x + box.width - 2, box.y + box.height / 2);
  await expect(root(page), "the click was early").toHaveAttribute("data-editor-sync", "loading");
  await expect(root(page)).toHaveAttribute("data-editor-sync", "ready");
  await page.keyboard.press("End");
  await page.keyboard.type(" and more");
  await expect(lines(page).filter({ hasText: "second line" })).toHaveText("second line and more");
});
