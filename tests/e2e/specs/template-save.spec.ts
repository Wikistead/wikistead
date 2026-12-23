import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The "Save as template" dialog: default personal scope, a warning for shared scopes, and saving.
test("Save as template shows a dialog with a scope warning and saves", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tpl-save-src");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Weekly report\n\n- wins\n- risks\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(700);

  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("save-template-open").click();
  await expect(page.getByTestId("save-template-dialog")).toBeVisible();

  // defaults: the page title as name, personal scope, no warning
  await expect(page.getByTestId("template-name")).toHaveValue("tpl-save-src");
  // the scope rows are Radix radios, so check aria-checked
  await expect(page.getByTestId("template-scope-personal")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("template-scope-warning")).toHaveCount(0);

  // a shared scope shows the re-publish warning
  await page.getByTestId("template-scope-tenant").click();
  await expect(page.getByTestId("template-scope-warning")).toBeVisible();
  await page.getByTestId("template-scope-personal").click();
  await expect(page.getByTestId("template-scope-warning")).toHaveCount(0);

  await page.getByTestId("template-name").fill("My weekly template");
  await page.getByTestId("save-template-submit").click();
  await expect(page.getByTestId("save-template-dialog")).toHaveCount(0, { timeout: 5000 });
});

// Templates copy published content, so a never-published page has the item disabled.
test("Save as template is disabled for a draft-only page", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "tpl-save-draft");
  await page.getByTestId("page-overflow-trigger").click();
  const item = page.getByTestId("save-template-open");
  await expect(item).toBeVisible();
  await expect(item).toHaveAttribute("data-disabled", /.*/);
});
