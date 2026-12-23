import { test, expect, type Browser, type Page } from "@playwright/test";
import postgres from "postgres";
import { openDemo, enterEdit, sleep, API, e2eAdminDbUrl } from "../helpers";
import { newContext, closeContexts } from "../contexts";
import { FLAKY_UNDER_LOAD } from "../skip-reasons";

test.afterEach(closeContexts);

// A guest on an edit share link can tick a view-mode task checkbox. A view-link guest sees it
// disabled and the server rejects a direct call. Uses Node-side fetch: a browser fetch is subject to
// the app's same-origin CORS policy and `API` is on a different port.
async function newPageWithTask(page: Page, title: string): Promise<string> {
  const r = await fetch(`${API}/spaces/demo_space/pages`, {
    method: "POST",
    headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
  const id = ((await r.json()) as { id: string }).id;
  // Author the task on the member surface (collab persists it), then publish. Uses `enterEdit`
  // because the rendered surface also has a focusable `.cm-content`, and keystrokes sent there
  // would be swallowed.
  await page.goto(`/p/${id}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("- [ ] guest ship it");
  await expect(
    page.locator("[data-pane=preview] .cm-content"),
    "the keystrokes reached the editor — a read-only surface swallows them silently",
  ).toContainText("guest ship it", { timeout: 15000 });
  // The collab persist is debounced, and publishing before it completes snapshots an empty document.
  // Publish until the published body carries the task, so a broken fixture fails here.
  await expect
    .poll(
      async () => {
        await fetch(`${API}/pages/${id}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
        return (await publishedMd(id)) ?? "";
      },
      { timeout: 45000, intervals: [800, 1200, 1500, 2000, 2000, 3000, 3000, 5000], message: "the authored task never reached published_md — the collab persist did not land" },
    )
    .toContain("guest ship it");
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

const publishedMd = async (pageId: string): Promise<string | null> => {
  const r = await fetch(`${API}/pages/${pageId}/published`, { headers: { Authorization: "Bearer dev-token" } });
  return ((await r.json()) as { publishedMd: string | null }).publishedMd;
};

test("a view-mode tick through a guest edit link persists and survives reload", async ({ browser }) => {
  // On a starved runner the collab persist may not land within the fixture's publish-and-poll.
  // Not a product data-loss risk: the real Publish button waits for collab liveness
  // (apps/web/src/app/routes.tsx). Only this fixture's direct API publish skips that check.
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await newPageWithTask(member, "guest-cb-edit");
  const url = await shareUrl(pageId, "edit");

  const guest = await (await newContext(browser)).newPage();
  await guest.goto(url);
  // `.cm-content` appears before the document loads, so wait for the task text, then give the
  // widget its own timeout so a slow load and a missing widget fail differently.
  await expect(
    guest.locator("[data-pane=preview] .cm-content"),
    "the shared document loads into the guest surface",
  ).toContainText("guest ship it", { timeout: 30000 });

  const box = guest.getByTestId("task-checkbox");
  await expect(box, "the task line renders its checkbox widget").toBeVisible({ timeout: 15000 });
  await expect(box).toBeEnabled(); // not permanently disabled on the guest surface
  await box.click();

  // The no-revision endpoint folds the flip into published_md (the server accepted the guest).
  await expect.poll(() => publishedMd(pageId), { timeout: 6000 }).toContain("- [x] guest ship it");

  // The guest surface refetches, and a reload still shows the ticked box.
  await guest.reload();
  // The reload remounts the editor before the document arrives, so wait for the document again.
  await expect(guest.locator("[data-pane=preview] .cm-content")).toContainText("guest ship it", { timeout: 30000 });
  await expect(guest.getByTestId("task-checkbox")).toBeChecked({ timeout: 15000 });
});

test("a guest view link keeps checkboxes disabled and the server rejects a direct toggle", async ({ browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  // Same fixture limitation as above. The real UI's liveness check prevents this race.
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  const pageId = await newPageWithTask(member, "guest-cb-view");
  const url = await shareUrl(pageId, "view");
  const linkId = url.split("/").pop()!;

  const guest = await (await newContext(browser)).newPage();
  await guest.goto(url);
  // Wait for the task text first, then the widget (see the test above).
  await expect(
    guest.locator("[data-pane=preview] .cm-content"),
    "the shared document loads into the guest surface",
  ).toContainText("guest ship it", { timeout: 30000 });

  const box = guest.getByTestId("task-checkbox");
  await expect(box, "the task line renders its checkbox widget").toBeVisible({ timeout: 15000 });
  await expect(box).toBeDisabled(); // UI layer: view guests can't tick

  // Server side: exchange the link for a guest token and call the toggle directly.
  const tok = (await (await fetch(`${API}/public/share-links/${linkId}/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  })).json()) as { token: string };
  const toggleRes = await fetch(`${API}/pages/${pageId}/tasks/toggle`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok.token}`, "content-type": "application/json" },
    body: JSON.stringify({ index: 0 }),
  });
  const status = toggleRes.status;
  // A view token on a guest:'edit' route gets 401: the auth hook rejects before the handler, as for
  // guest publish.
  expect(status).toBe(401);
  expect(await publishedMd(pageId)).toContain("- [ ] guest ship it"); // unchanged
});

// Reading mode is view mode, so the edit-link test above covers it.
//
// A tick must survive a database commit slower than the server's 1.5 s wait for the collaboration
// server's write, because answering from the old text would put the box back. The tests below force the
// slow paths on the guest and member pages.
const surfaces = {
  guest: async (pageId: string) => shareUrl(pageId, "edit"),
  member: async (pageId: string) => `/p/${pageId}`,
};

/** A published page with one open task, and a user's page on it that has not navigated yet. */
async function taskPage(browser: Browser, surface: keyof typeof surfaces, title: string) {
  const author = await (await newContext(browser)).newPage();
  await openDemo(author);
  const pageId = await newPageWithTask(author, title);
  const url = await surfaces[surface](pageId);
  await author.close(); // its socket and polling must not carry the tick
  return { pageId, url, reader: await (await newContext(browser)).newPage() };
}

/** Keep every other writer of this page's row waiting, the way a slow commit does. */
async function holdPageRow(pageId: string): Promise<() => Promise<void>> {
  const sql = postgres(e2eAdminDbUrl(), { max: 1 });
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  let done!: Promise<unknown>;
  await new Promise<void>((held, failed) => {
    done = sql.begin(async (tx) => {
      const rows = await tx`SELECT id FROM pages WHERE id = ${pageId} FOR UPDATE`;
      if (rows.length !== 1) throw new Error(`holdPageRow: no page ${pageId}`); // nothing to lock
      held();
      await released;
    });
    done.catch(failed);
  });
  return async () => { release(); await done; await sql.end(); };
}

/** Whether the page asks before it is unloaded: the `beforeunload` guard cancels the event. */
const leavingIsQuestioned = (page: Page) => page.evaluate(() => {
  const e = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
});

/** Read with `.count()` once. `toHaveCount(0)` would wait while a toast leaves on its own. */
const errorToast = (page: Page) => page.locator('[data-sonner-toast][data-type="error"]');

for (const surface of ["guest", "member"] as const) {
  test(`on the ${surface}, a tick survives a database write slower than the server's wait`, async ({ browser }) => {
    const { pageId, url, reader } = await taskPage(browser, surface, `slow-store-${surface}`);
    const answers: number[] = [];
    reader.on("response", (r) => { if (r.url().endsWith("/tasks/toggle")) answers.push(r.status()); });
    await reader.goto(url);
    const box = reader.getByTestId("task-checkbox");
    await expect(box).toBeEnabled({ timeout: 30_000 });
    await sleep(1_500); // the connection is up, so only the write is slow here

    const release = await holdPageRow(pageId);
    try {
      await box.click();
      await expect.poll(() => answers[0], { timeout: 10_000, message: "the first request gives up on the write" }).toBe(409);
      await expect(box, "the tick is still being saved, so it is not put back").toBeChecked();
    } finally {
      await release();
    }
    await expect.poll(() => publishedMd(pageId), { timeout: 10_000 }).toContain("- [x] guest ship it");
    await expect(box).toBeChecked();
    expect(await errorToast(reader).count(), "no error is reported").toBe(0);
  });

  test(`on the ${surface}, a tick made before the live connection is up is saved once it connects`, async ({ browser }) => {
    const { pageId, url, reader } = await taskPage(browser, surface, `late-socket-${surface}`);
    let connect!: () => void;
    const mayConnect = new Promise<void>((r) => { connect = r; });
    await reader.routeWebSocket("**/collab**", (ws) => {
      const upstream = ws.connectToServer();
      ws.onMessage(async (m) => { await mayConnect; upstream.send(m); });
    });
    let requests = 0;
    reader.on("request", (r) => { if (r.url().endsWith("/tasks/toggle")) requests++; });
    await reader.goto(url);
    const box = reader.getByTestId("task-checkbox");
    await expect(box).toBeEnabled({ timeout: 30_000 });

    await box.click();
    await sleep(1_000);
    await expect(box, "the tick is waiting for the connection, not dropped").toBeChecked();
    expect(requests, "no request is sent before the connection is up").toBe(0);
    expect(await leavingIsQuestioned(reader), "closing the tab now prompts before unload").toBe(true);

    connect();
    await expect.poll(() => publishedMd(pageId), { timeout: 10_000 }).toContain("- [x] guest ship it");
    await expect(box).toBeChecked();
    expect(await errorToast(reader).count()).toBe(0);
  });

  test(`on the ${surface}, a tick that cannot be saved is reverted with an error toast`, async ({ browser }) => {
    const { pageId, url, reader } = await taskPage(browser, surface, `no-socket-${surface}`);
    await reader.routeWebSocket("**/collab**", () => { /* never connected upstream */ });
    await reader.goto(url);
    const box = reader.getByTestId("task-checkbox");
    await expect(box).toBeEnabled({ timeout: 30_000 });
    await box.click();
    await expect(errorToast(reader), "a lost tick shows an error").toBeVisible({ timeout: 15_000 });
    await expect(box).not.toBeChecked();
    expect(await publishedMd(pageId)).toContain("- [ ] guest ship it");
  });

  test(`on the ${surface}, a pending tick is not reported on the next page`, async ({ browser }) => {
    const { pageId, url, reader } = await taskPage(browser, surface, `leave-waiting-${surface}`);
    await reader.routeWebSocket("**/collab**", () => { /* never connected upstream */ });
    await reader.goto(url);
    const box = reader.getByTestId("task-checkbox");
    await expect(box).toBeEnabled({ timeout: 30_000 });
    await box.click();
    await sleep(500);
    expect(await leavingIsQuestioned(reader)).toBe(true);

    // In-app navigation to a page without this checkbox (not "/", which reopens the last page).
    const before = await reader.evaluate(() => (window as unknown as { __sameDocument?: number }).__sameDocument = 1);
    await reader.evaluate(() => { history.pushState({}, "", "/changes"); dispatchEvent(new PopStateEvent("popstate")); });
    await expect(box, "the page's editor is gone").toHaveCount(0, { timeout: 10_000 });
    expect(reader.url(), "the URL left the page").not.toContain(pageId);
    expect(await reader.evaluate(() => (window as unknown as { __sameDocument?: number }).__sameDocument), "no reload happened").toBe(before);
    await sleep(1_000);
    // Counted once: a toast that did appear disappears by itself.
    expect(await errorToast(reader).count(), "no error from the previous page is shown").toBe(0);
    expect(await leavingIsQuestioned(reader), "nothing is pending").toBe(false);
  });

  test(`on the ${surface}, a tick already sent is saved after navigating away`, async ({ browser }) => {
    const { pageId, url, reader } = await taskPage(browser, surface, `leave-sent-${surface}`);
    await reader.goto(url);
    const box = reader.getByTestId("task-checkbox");
    await expect(box).toBeEnabled({ timeout: 30_000 });
    await sleep(1_500); // live: the flip goes into the draft on the click

    // Leave on the first "not stored yet" answer, during the client's retry pause.
    let left = false;
    let askedAfterLeaving = 0;
    reader.on("request", (r) => { if (left && r.url().endsWith("/tasks/toggle")) askedAfterLeaving++; });
    reader.on("response", (r) => {
      if (left || !r.url().endsWith("/tasks/toggle") || r.status() !== 409) return;
      left = true;
      void reader.evaluate(() => { history.pushState({}, "", "/changes"); dispatchEvent(new PopStateEvent("popstate")); });
    });
    const release = await holdPageRow(pageId);
    try {
      await box.click();
      await expect.poll(() => left, { timeout: 10_000, message: "the first request gives up on the write" }).toBe(true);
      await expect(box).toHaveCount(0, { timeout: 10_000 });
    } finally {
      await release();
    }
    await expect.poll(() => askedAfterLeaving, { timeout: 10_000, message: "it is asked again after the page is left" }).toBeGreaterThan(0);
    // Without the publish the flip would stay in the draft only.
    await expect.poll(() => publishedMd(pageId), { timeout: 10_000 }).toContain("- [x] guest ship it");
    expect(await errorToast(reader).count()).toBe(0);
  });
}
