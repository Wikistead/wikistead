import { test, expect } from "@playwright/test";
import { openDemo, openScratch, enterEdit, publishAndWait, sleep, API } from "../helpers";
import { newContext, closeContexts } from "../contexts";
import { FLAKY_UNDER_LOAD } from "../skip-reasons";

test.afterEach(closeContexts);
// A space-link guest gets the member search (Ctrl-K and the header field), scoped by the server to the
// link's space. Leaks are tested server-side (guest-search.test.ts). This checks the UI: results come
// from the space, and a hit opens inside /share/… (never the member /p/<id> route).
test("a space-link guest can search their space and a hit opens in the guest shell", async ({ browser }) => {
  const member = await (await newContext(browser)).newPage();
  const term = `GuestFind${Date.now()}`;

  // A published page in demo_space to search for (the e2e seed does not populate the index). Publishing
  // gives it the space edge a guest needs and indexes its body.
  const id = await openScratch(member, term);
  await enterEdit(member);
  await member.click("[data-pane=preview] .cm-content");
  await member.keyboard.insertText(`# ${term}\n\n${term} body text`);
  await sleep(300);
  await publishAndWait(member, id, `${term} body`);
  // Indexing is async (outbox → Meili). Poll the API with Node-side fetch (see createScratchPage).
  await expect.poll(
    async () => {
      const r = await fetch(`${API}/search?q=${encodeURIComponent(term)}`, { headers: { Authorization: "Bearer dev-token" } });
      return ((await r.json()) as { results: unknown[] }).results.length;
    },
    { timeout: 20_000, intervals: [500, 1000, 1000] },
  ).toBeGreaterThan(0);

  const linkRes = await fetch(`${API}/share-links`, {
    method: "POST",
    headers: { Authorization: "Bearer dev-token", "Content-Type": "application/json" },
    body: JSON.stringify({ resource: { type: "space", id: "demo_space" }, capability: "view", expiresInSeconds: null }),
  });
  const link = { status: linkRes.status, body: (await linkRes.json()) as { id: string } };
  expect(link.status).toBe(201);

  const guest = await (await newContext(browser)).newPage();
  // The guest preview must never call the member meta route (`GET /api/pages/:id`). Its only page read
  // is the guest-gated `/pages/:id/published`.
  const memberMetaRequests: string[] = [];
  guest.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (/^\/api\/pages\/[^/]+$/.test(path) && r.method() === "GET") memberMetaRequests.push(path);
  });
  await guest.goto(`/share/${link.body.id}`);
  await expect(guest.getByTestId("guest-sidebar")).toBeVisible({ timeout: 15000 });

  // The search trigger is on the guest shell.
  const trigger = guest.getByTestId("search-trigger");
  await expect(trigger, "the guest shell mounts the search box").toBeVisible();
  await trigger.click();
  await expect(guest.getByTestId("search-input")).toBeVisible();

  // A query returns the space's published page.
  await guest.getByTestId("search-input").fill(term);
  const item = guest.getByTestId("search-item").filter({ hasText: term }).first();
  await expect(item, "the guest sees the space's page in results").toBeVisible({ timeout: 10000 });

  // The preview pane renders for the highlighted hit (from the guest-gated /published route).
  await expect(guest.getByTestId("search-preview"), "the guest gets the preview pane").toBeVisible();
  await expect(guest.getByTestId("search-preview-rendered"), "the published body renders in the pane").toBeVisible({ timeout: 10000 });
  // Wait for the text: the body arrives in a later fetch than the pane mount.
  await expect(
    guest.getByTestId("search-preview-rendered"),
    "the preview shows the page's published body",
  ).toContainText(term.slice(0, 9), { timeout: 15000 });
  expect(memberMetaRequests, "the guest surface never called the member page-meta route").toEqual([]);

  // Choosing a hit opens it inside the guest shell.
  await item.click();
  // A `.cm-content` is already mounted, so wait for the hit's own text.
  await expect(
    guest.locator("[data-pane=preview] .cm-content"),
    "the hit's body loads into the guest shell's editor",
  ).toContainText(term.slice(0, 9), { timeout: 15000 });
  expect(guest.url(), "stays inside /share/…").toContain("/share/");

  // No member chrome on the guest shell.
  await expect(guest.getByTestId("user-menu"), "no member user menu on the guest shell").toHaveCount(0);
});

// Ctrl-K opens the same modal on the guest shell.
test("Ctrl-K opens guest search", async ({ browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  const member = await (await newContext(browser)).newPage();
  await openDemo(member);
  // Node-side fetch (see createScratchPage).
  const linkRes = await fetch(`${API}/share-links`, {
    method: "POST",
    headers: { Authorization: "Bearer dev-token", "Content-Type": "application/json" },
    body: JSON.stringify({ resource: { type: "space", id: "demo_space" }, capability: "view", expiresInSeconds: null }),
  });
  const link = ((await linkRes.json()) as { id: string }).id;

  const guest = await (await newContext(browser)).newPage();
  await guest.goto(`/share/${link}`);
  await expect(guest.getByTestId("guest-sidebar")).toBeVisible({ timeout: 15000 });
  await guest.keyboard.press("Control+k");
  await expect(guest.getByTestId("search-input"), "Ctrl-K opens the guest search modal").toBeVisible({ timeout: 5000 });
});
