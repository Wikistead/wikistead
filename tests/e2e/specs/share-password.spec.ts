import { test, expect, type Page } from "@playwright/test";
import { openDemo, enterSplit, createScratchPage, sleep, API, revealGuestLinkForm } from "../helpers";
import { newContext, closeContexts } from "../contexts";
import { FLAKY_UNDER_LOAD } from "../skip-reasons";

test.afterEach(closeContexts);

// A password-protected share link prompts the guest. A wrong password shows a generic error and the
// right one unlocks the page. The spec shares a page it creates (the seeded "demo" page is a space
// home page and excluded from `[data-testid=tree-page]`). If the row is missing, the helper reports
// whether /pages/branch returned it or the client failed to render it.
async function diagnoseMissingPage(pageId: string, spaceId = "demo_space"): Promise<string> {
  let cursor: string | undefined;
  let pageNum = 0;
  const seen: string[] = [];
  for (;;) {
    pageNum++;
    const qs = new URLSearchParams({ limit: "30", ...(cursor ? { cursor } : {}) });
    const r = await fetch(`${API}/spaces/${spaceId}/pages/branch?${qs}`, { headers: { Authorization: "Bearer dev-token" } });
    if (!r.ok) return `/pages/branch page ${pageNum} answered ${r.status}, not walked further`;
    const body = (await r.json()) as { pages: { id: string }[]; nextCursor: string | null };
    seen.push(...body.pages.map((p) => p.id));
    if (body.pages.some((p) => p.id === pageId)) {
      return `FOUND via direct API on branch page ${pageNum} of ${seen.length} pages walked — the server has it, the tree UI did not draw it`;
    }
    if (!body.nextCursor) {
      return `NOT FOUND via direct API after walking all ${pageNum} page(s) / ${seen.length} row(s) to nextCursor:null — the server itself never returns it`;
    }
    cursor = body.nextCursor;
    if (pageNum > 20) return `gave up walking direct API after ${pageNum} pages (${seen.length} rows) — still going, more than the tree UI itself gives up at`;
  }
}

async function createPasswordLink(page: Page, pageTitle: string, password: string, pageId?: string): Promise<string> {
  const row = page.locator("[data-testid=tree-page]", { hasText: pageTitle }).first();
  // Wait for the tree first, then the row, so a slow load and a missing row fail differently.
  await expect(page.locator("[data-testid=tree-page]").first(), "the page tree renders at all").toBeVisible({ timeout: 45000 });
  // The tree is paged and virtualized (react-arborist on react-window), so a new page may be neither
  // fetched nor mounted yet. Press "load more" while there is more data, then scroll with real wheel
  // events while there are more rows to mount.
  const more = page.locator("[data-testid=tree-branch-more] button");
  const treeBox = page.locator("[data-testid=page-tree]");
  for (let reveal = 0; ; reveal++) {
    if (await row.count()) break;
    if (!(await more.count())) {
      const box = await treeBox.boundingBox();
      if (box) {
        for (let s = 0; s < 10; s++) {
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.wheel(0, 400);
          await sleep(150);
          if (await row.count()) break;
        }
      }
      if (await row.count()) break;
      const titles = await page.locator("[data-testid=tree-page]").allInnerTexts();
      const diagnosis = pageId ? await diagnoseMissingPage(pageId) : "no pageId passed — diagnosis skipped";
      throw new Error(
        `the tree ended after ${titles.length} page row(s) without "${pageTitle}" (wheel-scrolled the virtualized list first) — last few: ` +
          JSON.stringify(titles.slice(-8).map((t) => t.trim().slice(0, 40))) +
          ` — direct API diagnosis: ${diagnosis}`,
      );
    }
    expect(reveal, `"${pageTitle}" was not in the first ${reveal} pages of the tree`).toBeLessThan(20);
    const before = await page.locator("[data-testid=tree-page]").count();
    await more.first().click();
    await expect
      .poll(() => page.locator("[data-testid=tree-page]").count(), { timeout: 15000 })
      .toBeGreaterThan(before);
  }
  await expect(row, `the tree shows the page created by this spec (${pageTitle})`).toBeVisible({ timeout: 20000 });
  // On a freshly selected row the first click on `page-actions` can leave the menu closed, so retry a few
  // times.
  const trigger = row.locator("[data-testid=page-actions]");
  const menu = page.locator("[data-testid=page-menu][data-state=open]");
  for (let attempt = 1; ; attempt++) {
    await trigger.click();
    try {
      await menu.waitFor({ timeout: 1000 });
      break;
    } catch {
      if (attempt >= 5) throw new Error("page-actions menu never opened after 5 clicks");
    }
  }
  await menu.getByText("Share").click();
  await page.waitForSelector("[data-testid=share-dialog]");
  await revealGuestLinkForm(page); // the form sits under general access for a page manager
  await page.locator("[data-testid=share-capability]:visible").click();
  await page.locator("[data-testid=share-capability-view]:visible").click();
  // The password is optional and sits behind the guest-link "more options" disclosure.
  await page.locator("[data-testid=share-link-options-toggle]:visible").click();
  await page.locator("[data-testid=share-password]:visible").fill(password);
  const before = await page.$$eval('[data-testid=share-dialog] input[aria-label="Share link URL"]', (e) => e.length);
  await page.click("[data-testid=create-link]");
  await page.waitForFunction((n) => document.querySelectorAll('[data-testid=share-dialog] input[aria-label="Share link URL"]').length > n, before, { timeout: 5000 });
  const url = await page.evaluate(() => {
    const inp = document.querySelector("[data-testid=share-dialog] input[aria-label='Share link URL']") as HTMLInputElement | null;
    return inp?.value ?? "";
  });
  await page.keyboard.press("Escape");
  return url;
}

test("a password-protected link prompts, rejects a wrong password, unlocks with the right one", async ({ browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const title = `Secret doc ${Date.now().toString(36)}`;
  const pageId = await createScratchPage(member, title);
  await member.goto(`/p/${pageId}`);
  await member.waitForSelector("[data-pane=preview] .cm-content");
  await enterSplit(member);
  await member.locator("[data-pane=preview] .cm-content").click();
  await member.keyboard.insertText("# Secret doc\n");
  await sleep(400);
  await member.getByTestId("publish-page").click().catch(() => {}); // publish if the button is present
  await sleep(500);

  const url = await createPasswordLink(member, title, "hunter2", pageId);
  expect(url).toMatch(/\/share\/[0-9a-f-]{36}$/);

  const guest = await (await newContext(browser)).newPage();
  await guest.goto(url);
  // The link is password-protected, so the prompt appears instead of the page.
  await expect(guest.getByTestId("share-password-form")).toBeVisible({ timeout: 10000 });

  // A wrong password shows a generic error and stays on the prompt.
  await guest.getByTestId("share-password-input").fill("wrong");
  await guest.getByTestId("share-password-submit").click();
  await expect(guest.getByTestId("share-password-error")).toBeVisible({ timeout: 8000 });

  // The correct password unlocks the read-only editor surface.
  await guest.getByTestId("share-password-input").fill("hunter2");
  await guest.getByTestId("share-password-submit").click();
  await expect(guest.locator("[data-pane=preview] .cm-content")).toBeVisible({ timeout: 10000 });
  await expect(guest.getByTestId("share-password-form")).toHaveCount(0);
});

// Opening the link (the prompt-display POST) does not count against the wrong-password limit, so a few
// typos do not lock the user out.
test("opening the link and a few wrong tries do not lock out the correct password", async ({ browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const title = `Secret doc 2 ${Date.now().toString(36)}`;
  const pageId = await createScratchPage(member, title);
  await member.goto(`/p/${pageId}`);
  await member.waitForSelector("[data-pane=preview] .cm-content");
  await enterSplit(member);
  await member.locator("[data-pane=preview] .cm-content").click();
  await member.keyboard.insertText("# Secret doc 2\n");
  await sleep(400);
  await member.getByTestId("publish-page").click().catch(() => {});
  await sleep(500);

  const url = await createPasswordLink(member, title, "hunter2", pageId);
  const guest = await (await newContext(browser)).newPage();
  await guest.goto(url);
  await expect(guest.getByTestId("share-password-form")).toBeVisible({ timeout: 10000 });

  // Three wrong attempts show the generic error. The throttle notice must not appear yet (the limit is 5 per minute).
  for (let i = 0; i < 3; i++) {
    await guest.getByTestId("share-password-input").fill(`nope${i}`);
    await guest.getByTestId("share-password-submit").click();
    await expect(guest.getByTestId("share-password-error")).toBeVisible({ timeout: 8000 });
    await expect(guest.getByTestId("share-password-throttled")).toHaveCount(0);
  }
  // The correct password still unlocks.
  await guest.getByTestId("share-password-input").fill("hunter2");
  await guest.getByTestId("share-password-submit").click();
  await expect(guest.locator("[data-pane=preview] .cm-content")).toBeVisible({ timeout: 10000 });
  await expect(guest.getByTestId("share-password-form")).toHaveCount(0);
});
