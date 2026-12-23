import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep, openShareDialog, openGeneralAccess } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Public pages end to end: once the admin enables the public surface, the share dialog offers publishing
// to the web, and an anonymous visitor can then view the page.
test("admin enables the surface, a manager makes a page public via the dialog, anon views it", async ({ browser }) => {
  const authed = await (await newContext(browser)).newPage();

  // 1. Create and publish a page.
  const id = await openScratch(authed, "pubui");
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  await authed.keyboard.insertText("# Public via UI\n\nbody text\n");
  await sleep(300);
  await authed.getByTestId("publish-page").click();
  await sleep(800);

  // 2. Admin enables the public surface in the admin tab.
  await authed.goto("/admin/public");
  await expect(authed.getByTestId("admin-public")).toBeVisible();
  const surface = authed.getByTestId("public-surface-toggle");
  if (!(await surface.isChecked())) await surface.click();
  await expect(surface).toBeChecked();

  // 3. Open the share dialog and choose public access.
  await authed.goto(`/p/${id}`);
  await authed.waitForSelector("[data-pane=preview] .cm-content");
  await openShareDialog(authed); // the header's Share button
  // Public access is the share dialog's "public on the web" choice.
  await expect(authed.getByTestId("share-dialog")).toBeVisible();
  // "Published to the web" is a choice in the general access menu.
  await (await openGeneralAccess(authed, "web")).click(); // the trigger waits for the reads
  await expect(authed.getByTestId("general-access")).toHaveAttribute("data-value", "web");
  await expect(authed.getByTestId("public-url-row")).toBeVisible();

  // 4. A fresh anonymous context renders the page.
  const anon = await (await newContext(browser)).newPage();
  await anon.goto(`/pub/${id}`);
  await expect(anon.getByTestId("public-title")).toBeVisible();
  await expect(anon.getByTestId("public-body")).toContainText("body text");
});

// A draft cannot be made public: the choice is disabled with a "publish first" hint and no URL is shown.
test("a draft page disables the public toggle with a publish-first hint", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const id = await openScratch(page, "pubui-draft");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Draft public\n\nbody\n");
  await sleep(300);
  // Turn on the public surface (admin tab).
  await page.goto("/admin/public");
  const surface = page.getByTestId("public-surface-toggle");
  await expect(surface).toBeVisible();
  await sleep(500); // let the surface query load before reading its checked state
  if (!(await surface.isChecked())) await surface.click();
  await expect(surface).toBeChecked();
  // The draft page's public choice is disabled with the draft hint.
  await page.goto(`/p/${id}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await openShareDialog(page); // the header's Share button
  await expect(page.getByTestId("share-dialog")).toBeVisible();
  const web = await openGeneralAccess(page, "web"); // surface on → choice offered
  await expect(web).toHaveAttribute("data-disabled", "");
  await expect(web).toContainText(/publish|反映/i); // the reason is the choice's own line
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("public-url-row")).toHaveCount(0); // not public → no URL yet
});

// A public page's dialog shows the /pub/<id> URL with a working copy button.
test("a public page shows a copyable /pub URL", async ({ browser }) => {
  const page = await (await newContext(browser, { permissions: ["clipboard-read", "clipboard-write"] })).newPage();
  const id = await openScratch(page, "pubui-url");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Public URL\n\nbody\n");
  await sleep(300);
  await page.getByTestId("publish-page").click(); // publish in edit mode
  await sleep(800);
  // Surface on.
  await page.goto("/admin/public");
  const surface = page.getByTestId("public-surface-toggle");
  await expect(surface).toBeVisible();
  await sleep(500); // let the surface query load before reading its checked state
  if (!(await surface.isChecked())) await surface.click();
  await expect(surface).toBeChecked();
  // Make it public and the URL row appears with a copy button.
  await page.goto(`/p/${id}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await openShareDialog(page); // the header's Share button
  await (await openGeneralAccess(page, "web")).click();
  await sleep(500);
  await expect(page.getByTestId("public-url-row")).toBeVisible();
  await expect(page.getByTestId("public-url")).toHaveValue(new RegExp(`/pub/${id}$`));
  await page.getByTestId("public-url-copy").click();
  await sleep(200);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`/pub/${id}`);
});
