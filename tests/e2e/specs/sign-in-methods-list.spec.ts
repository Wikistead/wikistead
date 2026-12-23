import { test, expect } from "@playwright/test";
import { API , sweepConnections} from "../helpers";

// Remove leftovers from failed runs first, or the connection cap would block the suite.
test.beforeAll(async () => { await sweepConnections(["https://sim-", "https://an-extremely-long-identity-provider"]); });

// One list of sign-in methods, each row edited in place. Two rows are checked so every connection is
// editable (not only the first), and a long issuer must not cover the row's buttons.
const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };
const LONG_ISSUER = "https://an-extremely-long-identity-provider-hostname-for-layout.example.test/realms/corporate-employees";

async function makeConnection(issuer: string, label: string): Promise<string> {
  const res = await fetch(`${API}/admin/connections`, {
    method: "POST", headers: H,
    body: JSON.stringify({ issuer, clientId: "sim", redirectUri: `${issuer}/cb`, label, enabled: false }),
  });
  const body = await res.text();
  expect(res.status, body).toBe(201);
  return (JSON.parse(body) as { id: string }).id;
}
const drop = (id: string) => fetch(`${API}/admin/connections/${id}`, { method: "DELETE", headers: H });

test("every connection is editable in its own row, including the second one", async ({ page }) => {
  const first = await makeConnection("https://sim-one.example.test", "SIM one");
  const second = await makeConnection("https://sim-two.example.test", "SIM two");
  try {
    await page.goto("/admin/auth");
    await expect(page.getByTestId("sign-in-methods-list")).toBeVisible({ timeout: 10_000 });

    for (const [id, issuer] of [[first, "https://sim-one.example.test"], [second, "https://sim-two.example.test"]] as const) {
      const row = page.getByTestId(`admin-connection-${id}`);
      await expect(row).toBeVisible();
      await page.getByTestId(`admin-connection-edit-${id}`).click();
      const editor = page.getByTestId(`admin-connection-editor-${id}`);
      await expect(editor).toBeVisible();
      // The editor must be showing this row's connection.
      await expect(editor.getByTestId("oidc-issuer")).toHaveValue(issuer);
      // The flag that used to be settable only at creation is here (`bootstrapEligible` no longer
      // exists, and a unit test checks its absence).
      await page.getByTestId(`admin-connection-advanced-toggle-${id}`).click();
      await expect(page.getByTestId(`admin-connection-trust-groups-${id}`)).toBeVisible();
      await page.getByTestId(`admin-connection-edit-${id}`).click(); // collapse
    }
  } finally {
    await drop(first); await drop(second);
  }
});

test("an edit made in the row persists to that connection and no other", async ({ page }) => {
  const a = await makeConnection("https://sim-edit-a.example.test", "SIM A");
  const b = await makeConnection("https://sim-edit-b.example.test", "SIM B");
  try {
    await page.goto("/admin/auth");
    await page.getByTestId(`admin-connection-edit-${b}`).click();
    // The groups claim can be changed after creation.
    await page.getByTestId(`admin-connection-advanced-toggle-${b}`).click();
    await page.getByTestId("oidc-groups-claim").fill("roles");
    await page.getByTestId("oidc-save").click();

    await expect(async () => {
      const rows = await (await fetch(`${API}/admin/connections`, { headers: H })).json() as { id: string; groupsClaim: string | null }[];
      expect(rows.find((r) => r.id === b)?.groupsClaim, "the edited row took the change").toBe("roles");
      expect(rows.find((r) => r.id === a)?.groupsClaim, "the other row was not written").toBeNull();
    }).toPass({ timeout: 10_000 });
  } finally {
    await drop(a); await drop(b);
  }
});

test("a long issuer stays on one line and never covers the row's controls", async ({ page }) => {
  // Whether the overflowing text covers the buttons is a geometry question.
  const id = await makeConnection(LONG_ISSUER, "SIM long");
  const other = await makeConnection("https://sim-sibling.example.test", "SIM sibling");
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/admin/auth");
    const row = page.getByTestId(`admin-connection-${id}`);
    await expect(row).toBeVisible({ timeout: 10_000 });

    const issuer = page.getByTestId(`admin-connection-issuer-${id}`);
    const del = row.getByTestId(`admin-connection-delete-${id}`);
    const [iBox, dBox] = [await issuer.boundingBox(), await del.boundingBox()];
    expect(iBox && dBox).toBeTruthy();

    // One line: no taller than a single line box.
    expect(iBox!.height, "the issuer is one line, not wrapped").toBeLessThan(28);
    // It ends before the controls start.
    expect(iBox!.x + iBox!.width, "the issuer stops short of the row's buttons").toBeLessThanOrEqual(dBox!.x + 1);

    // With two rows both reorder arrows are present.
    await expect(row.getByRole("button", { name: /move/i })).toHaveCount(2);
  } finally {
    await drop(id); await drop(other);
  }
});

test("reorder controls exist exactly when there is an order to change", async ({ page }) => {
  // Reordering is offered only with two or more rows (a single row's arrows could never be enabled).
  // Checked against whatever the tenant currently has.
  await page.goto("/admin/auth");
  await expect(page.getByTestId("sign-in-methods-list")).toBeVisible({ timeout: 10_000 });
  const rows = page.locator("[data-testid^=admin-connection-]").filter({ has: page.locator("[data-testid^=admin-connection-edit-]") });
  const count = await rows.count();
  expect(count, "the tenant has at least one connection to reason about").toBeGreaterThan(0);
  const expectedPerRow = count > 1 ? 2 : 0;
  for (let i = 0; i < count; i++) {
    await expect(rows.nth(i).getByRole("button", { name: /move/i }), `row ${i} of ${count}`).toHaveCount(expectedPerRow);
  }

  // Adding a second row makes the controls appear.
  if (count === 1) {
    const extra = await makeConnection("https://sim-order.example.test", "SIM order");
    try {
      await page.reload();
      await expect(rows.first().getByRole("button", { name: /move/i })).toHaveCount(2);
    } finally {
      await drop(extra);
    }
  }
});
