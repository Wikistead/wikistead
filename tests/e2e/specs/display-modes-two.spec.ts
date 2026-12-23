import { test, expect, type Page } from "@playwright/test";
import postgres from "postgres";
import { openDemo, openScratch, enterEdit, sleep, setHideMarks } from "../helpers";
import { E2E } from "../fixtures";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Live and Source are the two edit display modes. WYSIWYG is the "Hide Markdown marks" setting.

const SUB = "dev-user";
const sql = postgres(E2E.pgAdmin, { max: 1 });
test.afterEach(async () => {
  await setHideMarks(false);
  await sql`UPDATE members SET onboarding_completed_at = COALESCE(onboarding_completed_at, now()), editor_display_mode = NULL WHERE sub = ${SUB} AND tenant_id = 'tenant_dev'`;
});
test.afterAll(async () => { await sql.end(); });

// Document text without remote-caret name labels (drawn inline between U+2060).
const text = (p: Page) => p.evaluate(() => (document.querySelector("[data-pane=preview] .cm-content")?.textContent ?? "").replace(/\u2060+[^\u2060]*\u2060+/g, ""));
const fatCursors = (p: Page) => p.locator("[data-pane=preview] .cm-fat-cursor").count();

// Put the caret on a bold line, where Live reveals its marks.
async function boldLineUnderCaret(page: Page) {
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Title\n\nsome **bold** words\n\ntail\n");
  await sleep(400);
  await page.locator("[data-pane=preview]").getByText("words", { exact: false }).first().click();
  await sleep(300);
}

test("the header offers exactly Live and Source, with visible names", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "two-modes-segment");
  await enterEdit(page);
  const radios = page.getByTestId("displaymode-segment").getByRole("radio");
  await expect(radios).toHaveCount(2);
  await expect(page.getByTestId("displaymode-live")).toBeVisible();
  await expect(page.getByTestId("displaymode-source")).toBeVisible();
  await expect(page.getByTestId("displaymode-reading")).toHaveCount(0);
  await expect(page.getByTestId("displaymode-wysiwyg")).toHaveCount(0);
  expect((await page.getByTestId("displaymode-live").innerText()).trim().length, "Live carries a visible label").toBeGreaterThan(0);
});

test("hide marks applies to Live but not to Source or vim", async ({ browser }) => {
  await setHideMarks(true);
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "two-modes-hide");
  await enterEdit(page);
  await boldLineUnderCaret(page);
  expect(await text(page), "Live + hide marks: no ** even on the caret's line").not.toContain("**bold**");

  await page.getByTestId("displaymode-source").click();
  await sleep(300);
  expect(await text(page), "Source still shows everything").toContain("**bold**");

  await page.getByTestId("displaymode-live").click();
  await sleep(300);
  await page.locator("[data-pane=preview]").getByText("words", { exact: false }).first().click();
  await sleep(300);
  expect(await text(page)).not.toContain("**bold**");

  // With vim on, marks show again and a fat cursor exists.
  await expect(page.getByTestId("vim-toggle")).not.toHaveAttribute("aria-disabled", "true");
  await page.getByTestId("vim-toggle").click();
  await sleep(500);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Escape");
  await sleep(200);
  await expect.poll(() => fatCursors(page), { timeout: 4000 }).toBeGreaterThan(0);
  await page.locator("[data-pane=preview]").getByText("words", { exact: false }).first().click();
  await sleep(300);
  expect(await text(page), "vim on: the caret's line reveals its marks again (plain Live)").toContain("**bold**");

  await page.getByTestId("vim-toggle").click();
  await sleep(500);
  await page.locator("[data-pane=preview]").getByText("words", { exact: false }).first().click();
  await sleep(300);
  expect(await text(page)).not.toContain("**bold**");
});

test("without hide marks, Live reveals the marks under the caret", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "two-modes-control");
  await enterEdit(page);
  await boldLineUnderCaret(page);
  expect(await text(page)).toContain("**bold**");
});

test("vim toggles in both modes without dropping collab", async ({ browser }) => {
  const A = await (await newContext(browser)).newPage();
  const B = await (await newContext(browser)).newPage();
  const id = await openScratch(A, "two-modes-vim-collab");
  await B.goto(`/p/${id}`);
  await B.waitForSelector("[data-pane=preview] .cm-content");
  await enterEdit(A); await enterEdit(B);
  await A.click("[data-pane=preview] .cm-content");
  await A.keyboard.insertText("hello");
  await expect.poll(() => text(B), { timeout: 8000 }).toContain("hello");

  for (const mode of ["live", "source"] as const) {
    await A.getByTestId(`displaymode-${mode}`).click();
    await sleep(300);
    await A.getByTestId("vim-toggle").click();
    await sleep(500);
    await expect(A.getByTestId("vim-toggle")).toHaveAttribute("aria-pressed", "true");
    // Normal-mode `A` appends, and the edit must reach B.
    await A.click("[data-pane=preview] .cm-content");
    await A.keyboard.press("Escape");
    await A.keyboard.press("A");
    await A.keyboard.type(`-${mode}`);
    await A.keyboard.press("Escape");
    await expect.poll(() => text(B), { timeout: 8000 }).toContain(`-${mode}`);
    await A.getByTestId("vim-toggle").click();
    await sleep(400);
    await expect(A.getByTestId("vim-toggle")).toHaveAttribute("aria-pressed", "false");
  }
  expect(await A.locator("[data-pane=preview] .cm-content").count(), "never remounted").toBe(1);
});

test("the hide-marks switch persists and startup has no WYSIWYG option", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await page.goto("/settings/account/editor");
  const sw = page.getByTestId("account-hide-marks");
  await expect(sw).toBeVisible({ timeout: 10000 });
  await expect(sw).toHaveAttribute("aria-checked", "false");
  await sw.click();
  await expect(sw).toHaveAttribute("aria-checked", "true");
  await expect.poll(async () => (await sql<{ editor_hide_marks: boolean }[]>`SELECT editor_hide_marks FROM members WHERE sub = ${SUB} AND tenant_id = 'tenant_dev'`)[0]?.editor_hide_marks).toBe(true);
  await expect(page.getByTestId("account-displaymode-wysiwyg")).toHaveCount(0);
  await expect(page.getByTestId("account-displaymode-live")).toBeVisible();
  await expect(page.getByTestId("account-chrome-mode-live")).toHaveCount(0); // there is no per-mode visibility setting
  await expect(page.getByTestId("account-chrome-vim")).toBeVisible(); // the vim button switch stays
});

test("a stored WYSIWYG startup mode opens as Live with the marks hidden", async ({ browser }) => {
  await sql`UPDATE members SET editor_display_mode = 'wysiwyg', editor_hide_marks = false WHERE sub = ${SUB} AND tenant_id = 'tenant_dev'`;
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "two-modes-migrated");
  await enterEdit(page);
  await expect(page.getByTestId("displaymode-segment")).toHaveAttribute("data-mode", "live");
  await boldLineUnderCaret(page);
  expect(await text(page)).not.toContain("**bold**");
});

test("a device that remembered Reading opens edit in Live", async ({ browser }) => {
  const ctx = await newContext(browser);
  await ctx.addInitScript(() => { try { if (!sessionStorage.getItem("seeded")) { localStorage.setItem("wks.editorDisplayMode", "reading"); sessionStorage.setItem("seeded", "1"); } } catch { /* no storage */ } });
  const page = await ctx.newPage();
  await openScratch(page, "two-modes-reading-ls");
  await enterEdit(page);
  await expect(page.getByTestId("displaymode-segment")).toHaveAttribute("data-mode", "live");
  expect(await page.evaluate(() => localStorage.getItem("wks.editorDisplayMode"))).toBe("live");
});

test("no persona modal, even for a member who never completed onboarding", async ({ browser }) => {
  await sql`UPDATE members SET onboarding_completed_at = NULL, editor_chrome = NULL WHERE sub = ${SUB} AND tenant_id = 'tenant_dev'`;
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  await enterEdit(page);
  await sleep(1500);
  await expect(page.getByTestId("onboarding-dialog")).toHaveCount(0);
  await expect(page.getByTestId("onboarding-banner")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
