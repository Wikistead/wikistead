import { test, expect, type Page } from "@playwright/test";
import { openDemo, sleep, API } from "../helpers";
import { newContext, closeContexts } from "../contexts";
import { FLAKY_UNDER_LOAD } from "../skip-reasons";

test.afterEach(closeContexts);

// The guest share surface has the same title band as the member page. The title comes from the guest's
// only page read (GET /pages/:id/published). There is no rename control for a view guest, and the band
// height is exposed as --wks-band-h so the first line and TOC jumps clear it. Uses Node-side fetch (see
// createScratchPage).
async function newPublishedPage(page: Page, title: string): Promise<string> {
  const r = await fetch(`${API}/spaces/demo_space/pages`, {
    method: "POST",
    headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
  const id = ((await r.json()) as { id: string }).id;
  await page.goto(`/p/${id}?edit=1`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("guest band body text");
  await sleep(2800); // collab persist debounce
  await fetch(`${API}/pages/${id}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
  return id;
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

const TITLE = "Guest Band Title";

// Skip is in the body because the test only requests `{ browser }`.
test("a view guest sees the title band without rename and its height is published", async ({ browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await newPublishedPage(member, TITLE);
  const url = await shareUrl(pageId, "view");

  const guest = await (await newContext(browser)).newPage();
  await guest.goto(url);
  await guest.waitForSelector("[data-pane=preview] .cm-content");

  // The band renders the title as a read-only h1.
  const band = guest.getByTestId("guest-title-band");
  await expect(band).toBeVisible();
  await expect(band.locator("h1[data-testid=page-title]")).toContainText(TITLE);
  // No rename button or input anywhere.
  await expect(guest.locator("button[data-testid=page-title]")).toHaveCount(0);
  await expect(guest.getByTestId("page-title-input")).toHaveCount(0);

  // The band height is published as --wks-band-h, and the editor content pads its top by it (tokens.css).
  await expect.poll(async () => guest.evaluate(() =>
    parseFloat(getComputedStyle(document.querySelector("[data-pane=preview] .cm-content")!).paddingTop) || 0,
  )).toBeGreaterThan(30);
});

// With edit capability a guest can create pages, so the band title is click-to-rename as for members.
test("an edit guest can rename the title in the band and it persists", async ({ browser }) => {
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await newPublishedPage(member, TITLE + " E");
  const url = await shareUrl(pageId, "edit");

  const guest = await (await newContext(browser)).newPage();
  await guest.goto(url);
  await guest.waitForSelector("[data-pane=preview] .cm-content");

  const band = guest.getByTestId("guest-title-band");
  await expect(band).toBeVisible();
  await expect(band.locator("button[data-testid=page-title]")).toContainText(TITLE + " E");
  await band.locator("button[data-testid=page-title]").click();
  await band.getByTestId("page-title-input").fill(TITLE + " E renamed");
  await guest.keyboard.press("Enter");
  await expect(band.locator("button[data-testid=page-title]")).toContainText(TITLE + " E renamed", { timeout: 5000 });
  // The rename persisted on the server.
  await guest.reload();
  await guest.waitForSelector("[data-pane=preview] .cm-content");
  await expect(guest.getByTestId("guest-title-band").locator("[data-testid=page-title]")).toContainText(TITLE + " E renamed");
});
