import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The /templates page lists a saved template with its scope badge and lets the owner preview, rename
// and delete it.
test("a saved template appears on /templates and can be renamed and deleted", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const src = await openScratch(page, `tpl-mgmt-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // The XSS payload exercises the preview's sanitized rendering.
  await page.keyboard.insertText("# Sprint template\n\n- goals\n\n<img src=x onerror=alert(1)>\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(700);

  // Save it as a personal template via the ⋯ menu.
  await page.goto(`/p/${src}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("save-template-open").click();
  await page.getByTestId("template-name").fill("My sprint template");
  await page.getByTestId("save-template-submit").click();
  await sleep(500);

  await page.goto("/templates");
  await page.waitForSelector("[data-testid=templates-page]");
  const row = page.getByTestId("template-row").filter({ hasText: "My sprint template" }).first();
  await expect(row).toBeVisible({ timeout: 8000 });
  await expect(row.getByTestId("template-scope-badge")).toBeVisible();

  // The preview is a read-only editor, so the heading is a styled line. There is no <h1>.
  await row.getByTestId("template-preview").click();
  const body = page.getByTestId("template-preview-body");
  await expect(body).toBeVisible({ timeout: 8000 });
  await expect(body.locator(".cm-content")).toBeVisible({ timeout: 8000 });
  await expect(body.getByText("Sprint template")).toBeVisible();
  // Raw <img onerror> stays inert text. Exclude CodeMirror's own img.cm-widgetBuffer spacers.
  await expect(body.locator("img:not(.cm-widgetBuffer)")).toHaveCount(0);
  await expect(body.locator("img[onerror]")).toHaveCount(0);
  await expect(body).toContainText("onerror=alert(1)");
  await page.getByTestId("template-preview-close").click();

  await row.getByTestId("template-rename").click();
  const input = page.locator("[data-testid=rename-dialog] input").first();
  await input.fill("Renamed sprint template");
  await page.keyboard.press("Enter");
  await sleep(500);
  await expect(page.getByTestId("template-row").filter({ hasText: "Renamed sprint template" }).first()).toBeVisible({ timeout: 8000 });

  const row2 = page.getByTestId("template-row").filter({ hasText: "Renamed sprint template" }).first();
  await row2.getByTestId("template-delete").click();
  await page.getByTestId("confirm-delete").click();
  await sleep(600);
  await expect(page.getByTestId("template-row").filter({ hasText: "Renamed sprint template" })).toHaveCount(0);
});
