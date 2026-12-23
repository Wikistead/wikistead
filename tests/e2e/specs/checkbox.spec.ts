import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);
const content = (p: Page) => p.locator("[data-pane=preview] .cm-content").innerText();
const publishedMd = (p: Page, pageId: string) =>
  p.evaluate(async ({ api, id }) => {
    const r = await fetch(`${api}/pages/${id}/published`, { headers: { Authorization: "Bearer dev-token" } });
    return ((await r.json()) as { publishedMd: string | null }).publishedMd;
  }, { api: PAGE_API, id: pageId });
const publish = (p: Page, pageId: string) =>
  p.evaluate(async ({ api, id }) => {
    await fetch(`${api}/pages/${id}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, id: pageId });
// The server's dirty flag, which the task toggle's 409 also uses. Polling it waits until
// the draft edit has synced.
const isDirty = (p: Page, pageId: string) =>
  p.evaluate(async ({ api, id }) => {
    const r = await fetch(`${api}/pages/${id}/published`, { headers: { Authorization: "Bearer dev-token" } });
    return ((await r.json()) as { hasUnpublishedChanges: boolean }).hasUnpublishedChanges;
  }, { api: PAGE_API, id: pageId });

// Task items render as checkboxes. On the editable surface a click edits the draft.
test("clicking a task checkbox in edit mode flips the draft", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cb-edit");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("- [ ] alpha\nbeta"); // cursor on line 2, so line 1 stays rendered

  const box = page.getByTestId("task-checkbox");
  await expect(box).toBeVisible();
  await expect(box).not.toBeChecked();

  await box.click();
  await sleep(120);
  await expect(box).toBeChecked();

  // move onto the line to reveal the source
  await page.keyboard.press("ArrowUp");
  await sleep(80);
  expect(await content(page)).toContain("[x] alpha");
});

// In the published view an editor can still tick a box. It is saved to published_md without a
// new revision.
test("a viewer who can edit ticks a checkbox and it persists to published_md", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "cb-view");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("- [ ] ship it");
  await sleep(200);
  await publish(page, pageId);
  expect(await publishedMd(page, pageId)).toContain("- [ ] ship it");

  // back to the published view
  await page.click("[data-testid=view-toggle]");
  await sleep(400);

  const box = page.getByTestId("task-checkbox");
  await expect(box).toBeVisible();
  await expect(box).toBeEnabled();
  await box.click();

  await expect.poll(() => publishedMd(page, pageId), { timeout: 5000 }).toContain("- [x] ship it");
});

// With a dirty draft, the published byte offset must not be applied to the draft, or it
// would overwrite prose. The task is re-resolved by ordinal in the draft.
test("a view-mode checkbox toggle never corrupts a dirty draft's prose", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "cb-dirty");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("done here\n\n- [ ] alpha\n- [ ] beta");
  await sleep(200);
  await publish(page, pageId);
  expect(await publishedMd(page, pageId)).toContain("done here");

  // prepend text so every offset shifts against the published snapshot
  await page.keyboard.press("Control+Home");
  await page.keyboard.type("PREPEND");
  await sleep(200);
  expect(await content(page)).toContain("PREPENDdone here");

  // the draft is dirty, so the server will 409
  await page.click("[data-testid=view-toggle]");
  await sleep(400);
  const box = page.getByTestId("task-checkbox").first();
  await expect(box).toBeVisible();
  await box.click();
  await sleep(700); // optimistic flip, then revert

  // the prose must be intact and both markers well-formed. Whether the server accepts the
  // toggle depends on sync timing
  await page.click("[data-testid=edit-toggle]");
  await sleep(300);
  await page.getByTestId("displaymode-source").click(); // live preview hides task markers
  await sleep(250);
  const text = await content(page);
  expect(text).toContain("PREPENDdone here");
  expect(text).toMatch(/- \[[ x]\] alpha/);
  expect(text).toMatch(/- \[[ x]\] beta/);
});

// A dirty 409 shows the specific 'publish first' toast.
test("a dirty-draft view toggle shows the 'publish first' toast", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "cb-dirty-toast");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("done here\n\n- [ ] alpha\n- [ ] beta");
  await sleep(200);
  await publish(page, pageId);
  // wait until the server sees the dirty draft
  await page.keyboard.press("Control+Home");
  await page.keyboard.type("PREPEND");
  await expect.poll(() => isDirty(page, pageId), { timeout: 8000 }).toBe(true);

  await page.click("[data-testid=view-toggle]");
  await sleep(400);
  await page.getByTestId("task-checkbox").first().click();

  await expect(page.getByText(/Publish your draft changes first|先に下書きの変更を公開/)).toBeVisible({ timeout: 5000 });
  expect(await page.getByText(/Something went wrong|問題が発生しました/).count()).toBe(0);
});

// If the clicked task no longer exists in the draft, nothing is written there, but the
// server is still called so the dirty toast appears.
test("a removed task in the draft still shows the dirty toast", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "cb-task-removed");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("- [ ] alpha");
  await sleep(200);
  await publish(page, pageId);

  // remove the task line, so the clicked ordinal resolves to nothing in the draft
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  await page.keyboard.type("no tasks anymore");
  await expect.poll(() => isDirty(page, pageId), { timeout: 8000 }).toBe(true);

  await page.click("[data-testid=view-toggle]");
  await sleep(400);
  await page.getByTestId("task-checkbox").first().click();

  await expect(page.getByText(/Publish your draft changes first|先に下書きの変更を公開/)).toBeVisible({ timeout: 5000 });
  expect(await page.getByText(/Something went wrong|問題が発生しました/).count()).toBe(0);
  expect(await publishedMd(page, pageId)).toContain("- [ ] alpha");
});
