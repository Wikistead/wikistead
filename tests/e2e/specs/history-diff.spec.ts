import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// History "Compare" opens a split diff (DiffModal): the revision on the left, the current published body
// on the right. It is an overlay, so the editor stays mounted. A view-mode checkbox toggle (which updates
// published_md without a revision) shows as a change row.
const publishedMd = (p: Page, id: string) =>
  p.evaluate(async ({ api, id }) => {
    const r = await fetch(`${api}/pages/${id}/published`, { headers: { Authorization: "Bearer dev-token" } });
    return ((await r.json()) as { publishedMd: string | null }).publishedMd ?? "";
  }, { api: PAGE_API, id });
const revisionCount = (p: Page, id: string) =>
  p.evaluate(async ({ api, id }) => {
    const r = await fetch(`${api}/pages/${id}/revisions`, { headers: { Authorization: "Bearer dev-token" } });
    // The history is paged, and both counts come from the first page of 100.
    return ((await r.json()) as { revisions: unknown[] }).revisions.length;
  }, { api: PAGE_API, id });
const publish = (p: Page, id: string) =>
  p.evaluate(async ({ api, id }) => {
    await fetch(`${api}/pages/${id}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  }, { api: PAGE_API, id });

test("history diff shows a checkbox change and restore keeps live task progress", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const pageId = await openScratch(page, "hist-diff");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("- [ ] task one");
  await sleep(3500); // collab debounce so the publish snapshots this draft
  await publish(page, pageId); // revision 1 holds "- [ ] task one"
  await expect.poll(() => revisionCount(page, pageId), { timeout: 15_000 }).toBe(1);

  // View mode: tick the box (updates published_md, no new revision).
  await page.click("[data-testid=view-toggle]");
  await sleep(400);
  await page.getByTestId("task-checkbox").click();
  await expect.poll(() => publishedMd(page, pageId), { timeout: 5000 }).toContain("- [x] task one");
  expect(await revisionCount(page, pageId)).toBe(1); // the tick created no revision

  // History, then Compare, opens the split modal.
  await page.click("[data-testid=history-toggle]");
  await page.getByTestId("revision-diff").first().click();
  await expect(page.getByTestId("diff-modal")).toBeVisible();

  // The checkbox flip is one change row: `[ ]` on the left, `[x]` on the right.
  const changeRow = page.locator("[data-testid=diff-row][data-difftype=change]");
  await expect(changeRow.locator("[data-side=left]")).toContainText("- [ ] task one");
  await expect(changeRow.locator("[data-side=right]")).toContainText("- [x] task one");

  // The modal is an overlay. The editor is still mounted, so collab is not dropped.
  await expect(page.locator("[data-pane=preview] .cm-content")).toBeAttached();

  // Close and restore revision 1. The task list is unchanged, so the current checkbox state ([x]) is
  // kept on the restored text and published stays "- [x]".
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("diff-modal")).toHaveCount(0);
  await page.getByTestId("revision-restore").first().click();
  await page.locator("[data-testid=confirm-dialog] [data-testid=confirm-restore]").click();
  // The restore adds a revision (count 2) and keeps the task progress.
  await expect.poll(() => revisionCount(page, pageId), { timeout: 10_000 }).toBe(2);
  expect(await publishedMd(page, pageId)).toContain("- [x] task one"); // task progress kept
});
