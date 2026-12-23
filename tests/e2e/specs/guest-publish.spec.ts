import { test, expect, type Browser } from "@playwright/test";
import { openDemo, enterEdit, sleep, API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Guest share links: a view guest sees the published snapshot and never the live draft (the guest
// never joins the collab room), and an edit guest can publish.
const PNG_1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

// Node-side fetch: a browser fetch is subject to the app's same-origin CORS policy and `API` is on a
// different port (see createScratchPage).
async function newPage(title: string): Promise<string> {
  const r = await fetch(`${API}/spaces/demo_space/pages`, {
    method: "POST",
    headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
  return ((await r.json()) as { id: string }).id;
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
async function publishPage(pageId: string): Promise<void> {
  await fetch(`${API}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
}

test("guest view link shows the published version, never the live draft", async ({ browser }: { browser: Browser }) => {
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await newPage("guest view page");
  await member.goto(`/p/${pageId}`);
  await member.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(300);
  await enterEdit(member);
  await member.click("[data-pane=preview] .cm-content");
  await member.keyboard.type("PUBLISHEDFORGUEST");
  await sleep(2800);
  // Publish, then add draft-only content.
  await publishPage(pageId);
  await member.keyboard.type(" DRAFTONLYFORGUEST");
  await sleep(2800);

  const url = await shareUrl(pageId, "view");
  const guest = await (await newContext(browser)).newPage();
  await guest.goto(url);
  await guest.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(800);
  const text = await guest.locator("[data-pane=preview] .cm-content").innerText();
  expect(text).toContain("PUBLISHEDFORGUEST");        // the published snapshot
  expect(text).not.toContain("DRAFTONLYFORGUEST");    // the live draft never reaches a view guest
  // It is read-only.
  expect(await guest.$eval("[data-pane=preview] .cm-content", (el) => el.getAttribute("contenteditable"))).toBe("false");
});

test("guest view link renders a published image", async ({ browser }: { browser: Browser }) => {
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await newPage("guest image page");
  await member.goto(`/p/${pageId}`);
  await member.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(300);

  // Upload an image via the attachments panel, opened from the ⋯ menu.
  await member.click("[data-testid=page-overflow-trigger]");
  await member.click("[data-testid=attachments-toggle]");
  await member.waitForSelector("[data-testid=attachments-panel]");
  await sleep(200);
  await member.setInputFiles("[data-testid=attachments-panel] input[type=file]", { name: "g.png", mimeType: "image/png", buffer: Buffer.from(PNG_1x1, "base64") });
  await member.waitForFunction(() => [...document.querySelectorAll("[data-testid=attach-item]")].some((e) => (e as HTMLElement).innerText.includes("g.png")), undefined, { timeout: 8000 });
  const list = (await (await fetch(`${API}/spaces/demo_space/pages/${pageId}/attachments`, { headers: { Authorization: "Bearer dev-token" } })).json()) as { filename: string; id: string }[];
  const attId = list.find((a) => a.filename === "g.png")!.id;

  // Reference it in the draft, then publish.
  await enterEdit(member);
  await member.click("[data-pane=preview] .cm-content");
  await member.keyboard.type(`![pic](wks-attachment:${attId})`);
  await sleep(2800);
  await publishPage(pageId);

  // The guest opens the view link, where the published image renders and loads.
  const url = await shareUrl(pageId, "view");
  const guest = await (await newContext(browser)).newPage();
  await guest.goto(url);
  await guest.waitForSelector("[data-pane=preview] .cm-content");
  const img = guest.locator("[data-pane=preview] img.cm-lp-image");
  await expect(img).toBeVisible({ timeout: 8000 });
  await expect.poll(async () => img.evaluate((el: HTMLImageElement) => el.naturalWidth), { timeout: 8000 }).toBeGreaterThan(0);
});

test("guest edit link can publish", async ({ browser }: { browser: Browser }) => {
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await newPage("guest edit publish page");

  const url = await shareUrl(pageId, "edit");
  const guest = await (await newContext(browser)).newPage();
  await guest.goto(url);
  await guest.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(800);
  await enterEdit(guest);
  await guest.click("[data-pane=preview] .cm-content");
  await guest.keyboard.type("PUBLISHEDBYGUEST");
  await sleep(2800);
  await guest.click("[data-testid=publish-page]"); // Publish in the edit-mode toolbar

  // Publishing is an async flush (collab req/ack), so poll the member API for the content.
  await expect
    .poll(
      async () => {
        const res = await fetch(`${API}/pages/${pageId}/published`, { headers: { Authorization: "Bearer dev-token" } });
        return ((await res.json()) as { publishedMd: string | null }).publishedMd ?? "";
      },
      { timeout: 15_000 },
    )
    .toContain("PUBLISHEDBYGUEST");
});

// The "unpublished" badge works for guests as on the member surface.
test("an edit-link guest sees the unpublished badge until publishing", async ({ browser }: { browser: Browser }) => {
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await newPage("guest unpublished badge page");
  // Published once already, so the badge can only appear because of the guest's edit.
  await member.goto(`/p/${pageId}`);
  await member.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(300);
  await enterEdit(member);
  await member.click("[data-pane=preview] .cm-content");
  await member.keyboard.type("ALREADYPUBLISHED");
  await sleep(2800);
  await publishPage(pageId);

  const url = await shareUrl(pageId, "edit");
  const guest = await (await newContext(browser)).newPage();
  await guest.goto(url);
  await guest.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(800);
  // Nothing diverges yet: the badge is absent.
  await expect(guest.getByTestId("unpublished-badge")).toHaveCount(0);

  await enterEdit(guest);
  await guest.click("[data-pane=preview] .cm-content");
  await guest.keyboard.type(" GUESTDIVERGES");
  // Wait for the badge itself (it polls every 1500ms).
  await expect(guest.getByTestId("unpublished-badge")).toBeVisible({ timeout: 8_000 });

  await guest.click("[data-testid=publish-page]");
  await expect(guest.getByTestId("unpublished-badge")).toHaveCount(0, { timeout: 8_000 });
});

test("a view-link guest never sees the unpublished badge", async ({ browser }: { browser: Browser }) => {
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await newPage("guest view no badge page");
  await member.goto(`/p/${pageId}`);
  await member.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(300);
  await enterEdit(member);
  await member.click("[data-pane=preview] .cm-content");
  await member.keyboard.type("VIEWERSEESNOTHING");
  await sleep(2800);
  // Not published: a view guest must not be told about the draft.
  const url = await shareUrl(pageId, "view");
  const guest = await (await newContext(browser)).newPage();
  await guest.goto(url);
  await guest.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(800);
  await expect(guest.getByTestId("unpublished-badge")).toHaveCount(0);
  await expect(guest.getByTestId("draft-badge")).toHaveCount(0);
});
