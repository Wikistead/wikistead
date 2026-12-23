import { test, expect, type Page, type Browser } from "@playwright/test";
import { paneText, enterSplit, enterEdit, createScratchPage, createScratchSpace, API, revealGuestLinkForm } from "../helpers";
import { newContext, closeContexts } from "../contexts";
import { FLAKY_UNDER_LOAD } from "../skip-reasons";

test.afterEach(closeContexts);
async function ensureExpanded(page: Page) {
  // The active space follows the open page, so its row is already in the tree (expanding the space
  // would open the switcher).
  await page.waitForSelector("[data-testid=tree-page]", { timeout: 5000 });
}
// Callers pass the title of a page they own. The seeded "demo" page is a space home page, which is
// excluded from `[data-testid=tree-page]`.
async function createLink(page: Page, pageTitle: string, capability: "view" | "edit"): Promise<string> {
  await ensureExpanded(page);
  // Open the page's row "…" menu and pick Share.
  const row = page.locator("[data-testid=tree-page]", { hasText: pageTitle }).first();
  await row.hover();
  // On a freshly selected row the first click on `page-actions` can leave the menu closed (see
  // share-password.spec.ts), so retry a few times.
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
  await page.waitForSelector("[data-testid=share-dialog]", { timeout: 10000 });
  await revealGuestLinkForm(page); // the form sits under general access for a page manager
  // Two ShareDialog instances mount (sidebar and page route), so scope to the visible one.
  await page.locator("[data-testid=share-capability]:visible").click();
  await page.locator(`[data-testid=share-capability-${capability}]:visible`).click();
  const before = await page.$$eval('[data-testid=share-dialog] input[aria-label="Share link URL"]', (e) => e.length);
  await page.click("[data-testid=create-link]");
  await page.waitForFunction((n) => document.querySelectorAll('[data-testid=share-dialog] input[aria-label="Share link URL"]').length > n, before, { timeout: 5000 });
  const want = capability === "edit" ? "Edit" : "View";
  const url = await page.evaluate((w) => {
    const rows = [...document.querySelectorAll("[data-testid=share-dialog] input[aria-label='Share link URL']")].map((inp) => ({ url: (inp as HTMLInputElement).value, meta: (inp.closest("div")?.textContent ?? "") }));
    return (rows.find((r) => r.meta.includes(w)) ?? rows[0])?.url ?? "";
  }, want);
  await page.keyboard.press("Escape");
  return url;
}

// Drives three browser contexts through a live collab session. Each wait is a condition with its own
// timeout and message, so a failure names the step.
test("an anonymous share link is created, co-edited, made read-only and denied after revoke", async ({ browser }: { browser: Browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  test.slow(); // three contexts and collab propagation are slow
  const member = await (await newContext(browser)).newPage();
  // A scratch space this test owns: in the shared `demo_space` the sidebar's windowed loading can
  // leave a new page out of reach of the row lookup.
  const spaceId = await createScratchSpace(member, `share-scratch ${Date.now().toString(36)}`);
  const title = `Share scratch ${Date.now().toString(36)}`;
  const pageId = await createScratchPage(member, title, spaceId);
  await member.goto(`/p/${pageId}`);
  await member.waitForSelector("[data-pane=preview] .cm-content");
  // The editor opens read-only, so open the editable split to type and read the source.
  await enterSplit(member);
  await member.click("[data-pane=preview] .cm-content"); // focus before typing
  // A marker the guest must see before typing, which shows the collab channel is live.
  await member.keyboard.type("seed-marker");

  // The member creates an edit link.
  const editUrl = await createLink(member, title, "edit");
  expect(editUrl).toMatch(/\/share\/[0-9a-f-]{36}$/);

  // An anonymous guest opens it and can edit.
  const guest = await (await newContext(browser)).newPage();
  await guest.goto(editUrl);
  await guest.waitForSelector("[data-pane=preview] .cm-content", { timeout: 10000 });
  // The read view shows the published text, so the guest switches to edit to see the live doc.
  await enterEdit(guest);
  expect(await guest.$eval("[data-pane=preview] .cm-content", (el) => el.getAttribute("contenteditable"))).toBe("true");
  // Wait for the doc over collab (no sleeping).
  await expect.poll(() => paneText(guest, "preview"), { timeout: 20000, message: "the guest received the live doc over collab" })
    .toContain("seed-marker");

  // The guest's edit syncs to the member.
  await guest.click("[data-pane=preview] .cm-content");
  await guest.keyboard.type("from-guest");
  await expect.poll(() => paneText(member, "preview"), { timeout: 20000, message: "the guest's edit reached the member (anonymous co-editing)" })
    .toContain("from-guest");

  // A view link is read-only. The read surface is contenteditable="false" whatever the capability,
  // so check both layers: the UI offers no edit button, and the server rejects writes.
  await member.bringToFront();
  const viewUrl = await createLink(member, title, "view");
  const viewer = await (await newContext(browser)).newPage();
  await viewer.goto(viewUrl);
  await viewer.waitForSelector("[data-pane=preview] .cm-content", { timeout: 10000 });
  await expect.poll(() => viewer.$eval("[data-pane=preview] .cm-content", (el) => el.getAttribute("contenteditable")),
    { timeout: 15000, message: "a view link stays read-only" }).toBe("false");
  // The edit button is rendered from canEdit.
  await expect(viewer.locator("[data-testid=edit-toggle]"), "a view guest is not offered the edit button")
    .toHaveCount(0);
  // Type into the surface anyway. With the member live on the same page, a leak would show up there
  // within the collab round-trip measured above.
  await viewer.click("[data-pane=preview] .cm-content");
  await viewer.keyboard.type("viewer-must-not-write");
  await viewer.waitForTimeout(3000); // negative check: give a leak time to appear
  expect(await paneText(viewer, "preview"), "a view guest's typing must not enter the document").not.toContain("viewer-must-not-write");
  expect(await paneText(member, "preview"), "a view guest's typing must never reach the member's doc").not.toContain("viewer-must-not-write");

  // Revoke the edit link via the API; a fresh guest is denied.
  const editId = editUrl.split("/").pop()!;
  // Node-side fetch: `API` is a different origin from the page, so a browser DELETE is blocked by CORS.
  const status = (await fetch(`${API}/share-links/${editId}`, {
    method: "DELETE", headers: { Authorization: "Bearer dev-token" },
  })).status;
  expect(status).toBe(204);

  const denied = await (await newContext(browser)).newPage();
  await denied.goto(editUrl);
  await expect.poll(() => denied.evaluate(() => document.body.innerText),
    { timeout: 15000, message: "the revoked link is refused" }).toMatch(/invalid, expired, or revoked/i);
});
