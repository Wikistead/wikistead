import { test, expect, type Page } from "@playwright/test";
import { openScratch, openDemo, enterEdit, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The "/" palette's "Insert template" command inserts a template body at the caret without replacing
// the page or its title.
test("slash 'insert template' inserts the body at the caret", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();

  // make a personal template from a published page
  const src = await openScratch(page, `ins-src-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Inserted heading\n\n- alpha\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(700);
  await page.goto(`/p/${src}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("save-template-open").click();
  await page.getByTestId("template-name").fill("Snippet");
  await page.getByTestId("save-template-submit").click();
  await sleep(500);

  // insert it on a fresh page that already has content
  await openScratch(page, `ins-host-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("Existing line\n");
  await sleep(200);

  await page.keyboard.type("/template");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.click('[data-testid="slash-item-insert-template"]');

  await expect(page.getByTestId("template-picker")).toBeVisible();
  const item = page.getByTestId("template-picker-item").filter({ hasText: "Snippet" }).first();
  await expect(item).toBeVisible({ timeout: 8000 });
  await item.click();
  await page.getByTestId("template-picker-use").click();
  await sleep(400);

  const content = page.locator("[data-pane=preview] .cm-content");
  await expect(content).toContainText("Existing line");
  await expect(content).toContainText("Inserted heading");
  await expect(content).toContainText("alpha");
});

async function editShareUrl(page: Page, pageId: string): Promise<string> {
  const id = await page.evaluate(async ({ api, pageId }) => {
    const r = await fetch(`${api}/share-links`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ resource: { type: "page", id: pageId }, capability: "edit", expiresInSeconds: null }),
    });
    return (await r.json()).id as string;
  }, { api: PAGE_API, pageId });
  return `/share/${id}`;
}

// Templates are member-only (a guest's request would 403), so the guest surface must not offer the
// command.
test("an edit-share guest's slash palette has no 'insert template' command", async ({ browser }) => {
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await member.evaluate(async (api) => {
    const r = await fetch(`${api}/spaces/demo_space/pages`, {
      method: "POST", headers: { Authorization: "Bearer dev-token", "content-type": "application/json" }, body: JSON.stringify({ title: `guest-tpl-${Date.now()}` }),
    });
    return (await r.json()).id as string;
  }, PAGE_API);
  const url = await editShareUrl(member, pageId);

  const guest = await (await newContext(browser)).newPage();
  await guest.goto(url);
  await guest.waitForSelector("[data-pane=preview] .cm-content", { timeout: 10000 });
  await sleep(800);
  await enterEdit(guest);
  await sleep(500);
  await guest.click("[data-pane=preview] .cm-content");
  await guest.keyboard.insertText("Existing line\n");
  await sleep(300);

  // Check the unfiltered list: a "template" query would match nothing and never open the palette.
  await guest.keyboard.type("/");
  await expect(guest.getByTestId("slash-palette")).toBeVisible({ timeout: 8000 });
  await expect(guest.getByTestId("slash-item-insert-template")).toHaveCount(0);
});
