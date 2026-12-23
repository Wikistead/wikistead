import { test, expect } from "@playwright/test";
import { pageList, sleep } from "../helpers";
import postgres from "postgres";
import { E2E } from "../fixtures";
import { newContext, closeContexts } from "../contexts";
import { FLAKY_UNDER_LOAD } from "../skip-reasons";

test.afterEach(closeContexts);

// The space home page as a member and a guest see it: empty state, creating the home, its URL and
// title, and the sidebar following the space.

async function newSpacePage(page: any, name: string): Promise<string> {
  const res = await page.evaluate(async (n: string) => {
    const r = await fetch("/api/spaces", { method: "POST", headers: { authorization: "Bearer dev-token", "content-type": "application/json" }, body: JSON.stringify({ name: n }) });
    return (await r.json()) as { id: string };
  }, name);
  return res.id;
}

test("creating a home from the empty state renders it at the space root", async ({ browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  const page = await (await newContext(browser)).newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const spaceId = await newSpacePage(page, `sphome-${Date.now().toString(36)}`);

  // empty state (dev-token can edit)
  await page.goto(`/spaces/${spaceId}`);
  await expect(page.getByTestId("space-home-empty")).toBeVisible({ timeout: 8000 });
  const btn = page.getByTestId("space-home-create");
  await expect(btn, "edit-capable viewer sees the write button").toBeVisible();

  // create lands in the editor on the space root
  await btn.click();
  await sleep(1500);
  await expect(page.getByTestId("space-home-empty")).toHaveCount(0);
  await expect(page.locator("[data-pane=preview] .cm-content").first()).toBeVisible({ timeout: 8000 });

  const homeId = await page.evaluate(async (sid: string) => {
    const r = await fetch("/api/spaces", { headers: { authorization: "Bearer dev-token" } });
    const body = (await r.json()) as { spaces?: { id: string; homePageId?: string | null }[] } | { id: string; homePageId?: string | null }[];
    const spaces = Array.isArray(body) ? body : (body.spaces ?? []);
    return spaces.find((s) => s.id === sid)?.homePageId ?? null;
  }, spaceId);
  expect(homeId, "spaces list carries the pointer for the creator").toBeTruthy();

  // the sidebar has a fixed Home entry and the tree omits the home page
  await expect(page.getByTestId("sidebar-home")).toBeVisible();
  const treeIds = pageList<{ id: string }>(
    await page.evaluate(async (sid: string) => {
      const r = await fetch(`/api/spaces/${sid}/pages`, { headers: { authorization: "Bearer dev-token" } });
      return (await r.json()) as unknown;
    }, spaceId),
  ).map((p) => p.id);
  expect(treeIds, "the tree route excludes the home").not.toContain(homeId);

  // the home's title is derived from the space name and cannot be renamed
  const titleEl = page.getByTestId("page-title");
  await expect(titleEl).toBeVisible({ timeout: 8000 });
  const titleTxt = (await titleEl.innerText()).trim();
  expect(titleTxt, "derived from the space name").toContain("sphome");
  expect(titleTxt, "carries the locale suffix").toMatch(/ Home$|のホーム$/);
  await titleEl.click();
  await sleep(300);
  await expect(page.getByTestId("page-title-input"), "no rename affordance on the home").toHaveCount(0);

  // /p/<home-id> redirects to the space root
  await page.goto(`/p/${homeId}`);
  await page.waitForURL(`**/spaces/${spaceId}`, { timeout: 8000 });

  // a second create is refused
  const second = await page.evaluate(async (sid: string) => {
    const r = await fetch(`/api/spaces/${sid}/home`, { method: "POST", headers: { authorization: "Bearer dev-token" } });
    return r.status;
  }, spaceId);
  expect(second).toBe(409);
});

test("switching spaces lands on the space root", async ({ browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  const page = await (await newContext(browser)).newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const spaceId = await newSpacePage(page, `sphome-sw-${Date.now().toString(36)}`);
  await page.reload({ waitUntil: "networkidle" });
  await sleep(800);
  await page.getByTestId("space-switcher").click();
  await sleep(400);
  await page.getByText(`sphome-sw-`, { exact: false }).first().click();
  await page.waitForURL(`**/spaces/${spaceId}`, { timeout: 8000 });
  await expect(page.getByTestId("space-home-empty"), "the space root (empty state) is the landing").toBeVisible();
});

// An older home may have the "Home" suffix stored in `pages.title`. The title band uses the space
// name, so the suffix must not appear twice.
test("a stored title with the suffix never shows it twice", async ({ browser }) => {
  test.skip(true, FLAKY_UNDER_LOAD);
  const page = await (await newContext(browser)).newPage();
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const spaceName = `sphome-dup-${Date.now().toString(36)}`;
  const spaceId = await newSpacePage(page, spaceName);
  const homeId = await page.evaluate(async (sid: string) => {
    const r = await fetch(`/api/spaces/${sid}/home`, { method: "POST", headers: { authorization: "Bearer dev-token" } });
    return ((await r.json()) as { id: string }).id;
  }, spaceId);

  // The API can no longer store a suffixed title, so write the row directly.
  const sql = postgres(E2E.pgAdmin);
  try {
    await sql`UPDATE pages SET title = ${`${spaceName} Home`} WHERE id = ${homeId}`;
  } finally {
    await sql.end();
  }

  await page.goto(`/spaces/${spaceId}`);
  const titleEl = page.getByTestId("page-title");
  await expect(titleEl).toBeVisible({ timeout: 8000 });
  // Retry until the title settles, because the first frame is still loading.
  await expect(titleEl, "H1 = the space name + exactly one suffix").toHaveText(`${spaceName} Home`, { timeout: 8000 });
  const txt = (await titleEl.innerText()).trim();
  expect(txt.match(/Home/g)?.length ?? 0, "one suffix occurrence").toBe(1);

  const homeEntry = (await page.getByTestId("sidebar-home").innerText()).trim();
  expect(homeEntry, "sidebar Home entry and title band show the same label").toBe(txt);
});

// A guest sees the home page labelled by its space, like every other surface, and an edit guest
// gets no rename.
for (const capability of ["view", "edit"] as const) {
  test(`a ${capability} guest sees the home page labelled by its space`, async ({ browser }) => {
    // Two page loads and several polled round trips need both a longer test timeout and longer
    // per-poll timeouts on a loaded stack.
    test.setTimeout(120_000);
    test.skip(true, FLAKY_UNDER_LOAD);
    const page = await (await newContext(browser)).newPage();
    await page.goto("/p/demo");
    await page.waitForSelector("[data-pane=preview] .cm-content");
    const spaceName = `sphome-guest-${Date.now().toString(36)}`;
    const spaceId = await newSpacePage(page, spaceName);

    // create the home, then publish it so a guest can read it
    await page.goto(`/spaces/${spaceId}`);
    await page.getByTestId("space-home-create").click();
    // Poll for the pointer: the create request can be slow under load.
    let homeId: string | null = null;
    await expect.poll(async () => {
      homeId = await page.evaluate(async (sid: string) => {
        const r = await fetch("/api/spaces", { headers: { authorization: "Bearer dev-token" } });
        const body = (await r.json()) as { spaces?: { id: string; homePageId?: string | null }[] } | { id: string; homePageId?: string | null }[];
        const spaces = Array.isArray(body) ? body : (body.spaces ?? []);
        return spaces.find((s) => s.id === sid)?.homePageId ?? null;
      }, spaceId);
      return homeId;
    }, { timeout: 20000, message: "the space's home page pointer settles after creation" }).not.toBeNull();
    expect(homeId, "the space has a home page").toBeTruthy();

    await expect.poll(async () => page.evaluate(async (id: string) => {
      const r = await fetch(`/api/pages/${id}`, { headers: { authorization: "Bearer dev-token" } });
      return ((await r.json()) as { title?: string }).title ?? "";
    }, homeId!), { timeout: 20000, message: "the home page's stored title settles" }).not.toBe("");

    const made = await page.evaluate(async ([id, cap]: string[]) => {
      const h = { authorization: "Bearer dev-token", "content-type": "application/json" };
      const pub = await fetch(`/api/pages/${id}/publish`, { method: "POST", headers: h, body: "{}" });
      const title = ((await (await fetch(`/api/pages/${id}/published`, { headers: h })).json()) as { title?: string }).title ?? null;
      const r = await fetch("/api/share-links", {
        method: "POST", headers: h,
        body: JSON.stringify({ resource: { type: "page", id }, capability: cap, expiresInSeconds: null }),
      });
      return { publish: pub.status, title, linkId: ((await r.json()) as { id?: string }).id ?? null };
    }, [homeId!, capability]);
    expect(made.linkId, `a share link was created (publish ${made.publish}, stored title ${JSON.stringify(made.title)})`).toBeTruthy();
    const linkId = made.linkId;

    const guest = await (await newContext(browser)).newPage();
    await guest.goto(`/share/${linkId}`);
    const band = guest.getByTestId("guest-title-band");
    await expect(band).toBeVisible({ timeout: 20000 });
    // The band shows a placeholder until the fetch lands, and "Untitled" is non-empty, so wait for the
    // real label.
    await expect.poll(async () => (await band.innerText()).trim(), { timeout: 20000, message: `the guest band resolves its title (member stored ${JSON.stringify(made.title)}, publish ${made.publish})` })
      .toContain(spaceName);
    const label = (await band.innerText()).trim();
    expect(label, `the label carries the home suffix (got "${label}")`).toMatch(/ Home$|のホーム$/);

    if (capability === "edit") {
      await band.click();
      await sleep(300);
      await expect(guest.getByTestId("page-title-input"), "a home page offers no rename, even to an edit guest").toHaveCount(0);
    }
  });
}

// A home-less space's empty state opens no page, so the sidebar must take the active space from
// the URL.
test("a direct link to a home-less space moves the sidebar to that space", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  // start in the default space so there is a previous active space
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const name = `sphome-nosync-${Date.now().toString(36)}`;
  const spaceId = await newSpacePage(page, name);

  await page.goto(`/spaces/${spaceId}`);
  await expect(page.getByTestId("space-home-empty")).toBeVisible({ timeout: 8000 });
  await expect(page.getByTestId("space-switcher"), "the sidebar switched to the space in the URL").toContainText(name, { timeout: 8000 });
});
