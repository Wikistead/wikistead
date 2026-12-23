import { test, expect } from "@playwright/test";
import { API , sweepConnections} from "../helpers";

// remove leftovers from failed runs, since the connection cap would block the suite
test.beforeAll(async () => { await sweepConnections(["http://127.0.0.1:9/"]); });

// The create form sends the groups claim name and the trust switch. Read back from the API to
// check what was submitted.
const cleanup = async (request: import("@playwright/test").APIRequestContext, id: string) => {
  await request.delete(`${API}/admin/connections/${id}`, { headers: { Authorization: "Bearer dev-token" } }).catch(() => {});
};

test("the create form carries the groups claim and the trust switch", async ({ page, request }) => {
  test.setTimeout(120_000);
  const stamp = Date.now().toString(36);
  const label = `e2e-conn-groups-${stamp}`;
  let created: string | undefined;

  try {
    await page.goto("/admin/auth");
    await expect(page.getByTestId("sign-in-methods")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("admin-connection-add").click();
    await expect(page.getByTestId("admin-connection-form")).toBeVisible();

    await page.getByTestId("admin-connection-issuer").fill(`http://127.0.0.1:9/${stamp}`);
    await page.getByTestId("admin-connection-label").fill(label);
    await page.getByTestId("admin-connection-clientid").fill("cid-groups");
    // both are on the create form, under Advanced
    await page.getByTestId("admin-connection-form-advanced-toggle").click();
    await page.getByTestId("admin-connection-groups-claim").fill("roles");
    await page.getByTestId("admin-connection-trust-groups").click();
    await page.getByTestId("admin-connection-save").click();

    await expect.poll(async () => {
      const list = await request.get(`${API}/admin/connections`, { headers: { Authorization: "Bearer dev-token" } }).then((r) => r.json());
      const mine = (Array.isArray(list) ? list : []).find((c: { label?: string }) => c.label === label);
      created = mine?.id;
      return mine ? { claim: mine.groupsClaim, trust: mine.trustGroups } : null;
    }, { timeout: 15_000 }).toEqual({ claim: "roles", trust: true });
  } finally {
    if (created) await cleanup(request, created);
  }
});

test("untouched group settings keep their defaults", async ({ page, request }) => {
  test.setTimeout(120_000);
  const stamp = Date.now().toString(36);
  const label = `e2e-conn-defaults-${stamp}`;
  let created: string | undefined;

  try {
    await page.goto("/admin/auth");
    await expect(page.getByTestId("sign-in-methods")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("admin-connection-add").click();
    await page.getByTestId("admin-connection-issuer").fill(`http://127.0.0.1:9/${stamp}`);
    await page.getByTestId("admin-connection-label").fill(label);
    await page.getByTestId("admin-connection-clientid").fill("cid-defaults");
    await page.getByTestId("admin-connection-save").click();

    // untouched fields keep the defaults: null claim, untrusted groups
    await expect.poll(async () => {
      const list = await request.get(`${API}/admin/connections`, { headers: { Authorization: "Bearer dev-token" } }).then((r) => r.json());
      const mine = (Array.isArray(list) ? list : []).find((c: { label?: string }) => c.label === label);
      created = mine?.id;
      return mine ? { claim: mine.groupsClaim, trust: mine.trustGroups } : null;
    }, { timeout: 15_000 }).toEqual({ claim: null, trust: false });
  } finally {
    if (created) await cleanup(request, created);
  }
});
