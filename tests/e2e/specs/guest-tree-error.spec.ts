import { test, expect } from "@playwright/test";
import { API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A failed guest tree fetch shows an error with a retry. Showing "this space has no published pages"
// would hide FGA outages behind an empty sidebar. The wording is generic.
const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };

test("a 500 from the guest tree shows an error with a retry that recovers", async ({ browser }) => {
  // The retry check needs a non-home page in the tree (demo_space's home 'demo' is excluded), so the test
  // creates its own page.
  const seed = await fetch(`${API}/spaces/demo_space/pages`, {
    method: "POST", headers: H, body: JSON.stringify({ title: `Guest tree fixture ${Date.now()}` }),
  });
  expect(seed.ok, "a page for the guest tree to show after retry").toBe(true);
  const { id: seedPageId } = (await seed.json()) as { id: string };
  // A new page is an unpublished draft, hidden from guests until published. No content-type: this POST
  // has no body, and the server rejects a JSON content-type with an empty body.
  const published = await fetch(`${API}/pages/${seedPageId}/publish`, { method: "POST", headers: { Authorization: H.Authorization } });
  expect(published.ok, "the fixture page is published, so the guest tree can show it").toBe(true);

  // A space link over demo_space.
  const res = await fetch(`${API}/share-links`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({ resource: { type: "space", id: "demo_space" }, capability: "view" }),
  });
  const link = (await res.json()) as { id: string };
  expect(link.id).toBeTruthy();

  const guest = await (await newContext(browser)).newPage();
  // Fail only the GET tree request.
  await guest.route("**/spaces/*/pages", (route) =>
    route.request().method() === "GET" ? route.fulfill({ status: 500, body: JSON.stringify({ error: "boom" }) }) : route.fallback(),
  );
  await guest.goto(`/share/${link.id}`);

  await expect(guest.getByTestId("guest-tree-error"), "the failure shows as an error").toBeVisible({ timeout: 10000 });
  await expect(guest.getByTestId("guest-sidebar-empty"), "…never as the empty-space message").toHaveCount(0);

  // Recovery: remove the failure and retry in place.
  await guest.unroute("**/spaces/*/pages");
  await guest.getByTestId("guest-tree-retry").click();
  await expect(guest.getByTestId("guest-tree-page").first(), "retry loads the real tree").toBeVisible({ timeout: 10000 });
  await expect(guest.getByTestId("guest-tree-error")).toHaveCount(0);
});
