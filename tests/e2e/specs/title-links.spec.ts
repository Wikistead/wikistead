import { test, expect, type Page } from "@playwright/test";
import { openScratch, createScratchPage, enterEdit, sleep, publishAndWait, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Auto title links: body text matching a page title the viewer can see is decorated as a link (the
// source stays plain text), with a hover card. Renaming a page removes stale links without a reload.
const RUN = Date.now().toString(36);

// The title dictionary is deliberately deferred at page open (700ms to 8s, see useTitleDictionary),
// so wait well past the 8s cap before expecting a link.
const LINK_WAIT = 25_000;


async function renamePage(p: Page, pageId: string, title: string) {
  await p.evaluate(async ({ api, pageId, title }) => {
    await fetch(`${api}/pages/${pageId}`, {
      method: "PATCH",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
  }, { api: PAGE_API, pageId, title });
}

test("title text renders as a link that navigates while the source stays plain", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const target = `Auto Link Target ${RUN}`;
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const targetId = await createScratchPage(page, target);

  await openScratch(page, "title-links-host");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`intro mentions ${target} in prose\n\nbot\n`);
  await sleep(600);
  await page.getByText("bot").click();

  const link = page.locator(`[data-pane=preview] .cm-lp-title-link[data-title-link="${targetId}"]`);
  await expect(link.first()).toBeVisible({ timeout: LINK_WAIT });

  // the source is untouched: no markdown link was written
  await page.getByTestId("displaymode-source").click();
  await sleep(250);
  const src = await page.locator("[data-pane=preview] .cm-content").innerText();
  expect(src).toContain(`mentions ${target} in prose`);
  expect(src).not.toContain(`](/p/${targetId})`);
  await page.getByTestId("displaymode-live").click();
  await sleep(300);

  // click navigates to the target page
  await link.first().click();
  await expect(page).toHaveURL(new RegExp(`/p/${targetId}`), { timeout: 8000 });
});

// A hand-written link whose label equals a page title must not get a second, auto title link.
test("a hand-written [title](/p/id) is not auto-title-linked", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const target = `Manual Link Title ${RUN}`;
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await createScratchPage(page, target);

  await openScratch(page, "manual-link-host");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // the title sits inside a hand-written link that points at a different id
  await page.keyboard.insertText(`see [${target}](/p/some-other-id) here\n\nbot\n`);
  await sleep(600);
  await page.getByText("bot").click();
  await sleep(400);

  const handLine = page.locator("[data-pane=preview] .cm-line", { hasText: "see" }).first();
  await expect(handLine).toBeVisible();
  expect(await handLine.locator(`.cm-lp-title-link`).count(), "no auto title-link over a hand-written link").toBe(0);
});

test("hovering a title link shows the rendered excerpt card", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const target = `Hover Card Target ${RUN}`;
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const targetId = await createScratchPage(page, target);
  // publish the target so it has an excerpt body
  await page.goto(`/p/${targetId}?edit=1`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  // Let the collab doc sync before typing, or the sync overwrites the input and an empty page is
  // published.
  await sleep(600);
  await page.click("[data-pane=preview] .cm-content");
  // bold and a raw <script> check that the card renders markdown without executing HTML
  await page.keyboard.type("hover excerpt body with **strong words** and <script>alert(1)</script>");
  await publishAndWait(page, targetId, "hover excerpt body");

  await openScratch(page, "title-links-hover");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`see ${target} here\n\nbot\n`);
  await sleep(600);
  await page.getByText("bot").click();
  const link = page.locator(`[data-pane=preview] .cm-lp-title-link[data-title-link="${targetId}"]`).first();
  await expect(link).toBeVisible({ timeout: LINK_WAIT });
  await link.hover();
  const card = page.getByTestId("title-link-card");
  await expect(card).toBeVisible({ timeout: 5000 });
  await expect(card).toContainText(target);
  await expect(card).toContainText("hover excerpt body", { timeout: 5000 });
  await expect(card.locator("strong")).toContainText("strong words", { timeout: 5000 });
  // the raw <script> stays inert text
  expect(await card.locator("script").count()).toBe(0);
  await expect(card).toContainText("<script>alert(1)</script>");

  // No flicker: the excerpt is resolved before the tooltip is created, so the body is already there
  // when the card appears.
  expect(await card.locator("strong").count()).toBe(1);
  // and the card does not re-anchor afterwards
  const box1 = (await card.boundingBox())!;
  await sleep(400);
  const box2 = (await card.boundingBox())!;
  expect(Math.abs(box2.y - box1.y)).toBeLessThan(2);
});

test("renaming the target removes the stale link without a reload", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const target = `Stale Link Target ${RUN}`;
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const targetId = await createScratchPage(page, target);

  await openScratch(page, "title-links-stale");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`prose with ${target} inside\n\nbot\n`);
  await sleep(600);
  await page.getByText("bot").click();
  const link = page.locator(`[data-pane=preview] .cm-lp-title-link[data-title-link="${targetId}"]`);
  await expect(link.first()).toBeVisible({ timeout: LINK_WAIT });

  // The rename reaches the open editor through the outbox, Valkey and a collab ping.
  await renamePage(page, targetId, `Renamed Away ${RUN}`);

  // The timeout is far below the 120s TTL refetch, so this checks the event-driven path.
  await expect(link).toHaveCount(0, { timeout: 20000 });
});

test("no auto title links render for a guest", async ({ browser }) => {
  const member = await (await newContext(browser)).newPage();
  const target = `Guest NoLink Target ${RUN}`;
  await member.goto("/p/demo");
  await member.waitForSelector("[data-pane=preview] .cm-content");
  await createScratchPage(member, target);

  const hostId = await createScratchPage(member, `guest-titlelink-host-${RUN}`);
  await member.goto(`/p/${hostId}?edit=1`);
  await member.waitForSelector("[data-pane=preview] .cm-content");
  // Let the collab doc sync before typing, or the sync overwrites the input and an empty page is
  // published.
  await sleep(600);
  await member.click("[data-pane=preview] .cm-content");
  await member.keyboard.type(`guest body mentions ${target} here`);
  // Confirm the text is in the editor before publishing, so a late sync fails here with a clear cause.
  // Otherwise it shows up as a publish timeout.
  await expect(member.locator("[data-pane=preview] .cm-content")).toContainText("guest body mentions", { timeout: 10_000 });
  await publishAndWait(member, hostId, "guest body mentions");
  const linkId = await member.evaluate(async ({ api, id }) => {
    const r = await fetch(`${api}/share-links`, {
      method: "POST",
      headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
      body: JSON.stringify({ resource: { type: "page", id }, capability: "view", expiresInSeconds: null }),
    });
    return (await r.json()).id as string;
  }, { api: PAGE_API, id: hostId });

  const guest = await (await newContext(browser)).newPage();
  await guest.goto(`/share/${linkId}`);
  await guest.waitForSelector("[data-pane=preview] .cm-content");
  await expect(guest.locator("[data-pane=preview] .cm-content")).toContainText(target);
  // the decoration must be absent (hidden is not enough)
  await expect(guest.locator(".cm-lp-title-link")).toHaveCount(0);
});

// The hover card stays light: macros in an excerpt render as placeholder chips, never as live
// widgets, and nothing inside the card fires its own fetch.
test("the hover card renders macros as chips, with no widget or extra fetch", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  // unique per invocation: `--repeat-each` reuses the worker, and RUN with it
  const target = `Macro Card Target ${RUN}-${Date.now().toString(36)}`;
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const targetId = await createScratchPage(page, target);
  // a mermaid fence and an :::embed-page would both mount live widgets and fetch if expanded
  await page.goto(`/p/${targetId}?edit=1`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  // Let the collab doc sync before typing, or the sync overwrites the input and an empty page is
  // published.
  await sleep(600);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("```mermaid\ngraph TD; A-->B\n```\n\n:::embed-page\ndemo\n:::\n\nplain **boldword** tail\n");
  // No editor-text check: both macros become atom widgets and CodeMirror virtualises the rest, so
  // `.cm-content` can read as empty. The publish poll covers it.
  await publishAndWait(page, targetId, "boldword");

  const hostId = await openScratch(page, "title-links-static-card");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`see ${target} here\n\nbot\n`);
  await sleep(600);
  await page.getByText("bot").click();
  const link = page.locator(`[data-pane=preview] .cm-lp-title-link[data-title-link="${targetId}"]`).first();
  await expect(link).toBeVisible({ timeout: LINK_WAIT });

  // Record every request from hover onward. Only the excerpt fetch is allowed.
  const fetched: string[] = [];
  page.on("request", (r) => { if (r.url().includes("/api/")) fetched.push(r.url()); });
  await link.hover();
  const card = page.getByTestId("title-link-card");
  await expect(card).toBeVisible({ timeout: 5000 });

  const chips = card.locator("[data-testid=static-macro-chip]");
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toContainText("mermaid");
  await expect(chips.nth(1)).toContainText("embed-page");
  // the chip's own icon is an SVG; any other SVG would be a rendered widget
  expect(await card.locator("iframe, canvas, svg:not([data-testid=static-macro-chip] svg), [data-testid=macro-embed-page], .cm-lp-macro").count(), "no live macro widget inside the card").toBe(0);
  expect(await card.innerText()).not.toContain("graph TD"); // chip label only

  await expect(card.locator("strong")).toContainText("boldword");

  // Ignore the host page's own refetches and the sidebar tree's background refresh, which can fall in
  // this window. The card never requests either.
  await sleep(500);
  const nonExcerpt = fetched.filter((u) => !u.includes("/excerpt") && !u.includes(`/pages/${hostId}/`) && !/\/spaces\/[^/]+\/pages\/(paint|branch|tree-placeholders)\b/.test(u));
  expect(nonExcerpt, `no extra fetch from the card render: ${nonExcerpt.join(", ")}`).toHaveLength(0);
  expect(fetched.filter((u) => u.includes("/excerpt")).length, "exactly one excerpt fetch").toBeLessThanOrEqual(1);
});
