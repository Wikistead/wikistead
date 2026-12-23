import { test, expect } from "@playwright/test";
import { API , sweepConnections} from "../helpers";

// Remove leftovers from failed runs first, or the connection cap would block the suite.
test.beforeAll(async () => { await sweepConnections(["https://mcp-toggle."]); });

// A connection row carries its MCP access switch. It is offered only for connections that
// namespace their subjects, because the server cannot tell the others apart.
const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };

test("a connection row carries its MCP switch (in its advanced settings)", async ({ page }) => {
  // A connection created through the admin UI always namespaces, so its switch applies.
  const created = await fetch(`${API}/admin/connections`, {
    method: "POST", headers: H,
    body: JSON.stringify({
      issuer: "https://mcp-toggle.example.test", clientId: "mcp-toggle", redirectUri: "https://mcp-toggle.example.test/cb",
      label: "MCP toggle test", enabled: false,
    }),
  });
  const createdBody = await created.text();
  expect(created.status, createdBody).toBe(201);
  const { id } = JSON.parse(createdBody) as { id: string };
  try {
    await page.goto("/admin/auth");
    const row = page.getByTestId(`admin-connection-${id}`);
    await expect(row).toBeVisible({ timeout: 10_000 });
    // The switch sits under "Advanced settings" and is part of the editor draft, so Save writes it.
    await page.getByTestId(`admin-connection-edit-${id}`).click();
    await page.getByTestId(`admin-connection-advanced-toggle-${id}`).click();
    const mcp = page.getByTestId(`admin-connection-mcp-${id}`);
    await expect(mcp, "the switch is in the row editor").toBeVisible();
    await expect(mcp, "on by default").toBeChecked();
    await expect(page.getByTestId(`admin-connection-mcp-note-${id}`), "no unavailable note for a namespacing connection").toHaveCount(0);

    await mcp.click();
    await page.getByTestId("oidc-save").click();
    await expect(async () => {
      const r = await fetch(`${API}/admin/connections`, { headers: H });
      const list = (await r.json()) as { id: string; mcpEnabled: boolean }[];
      expect(list.find((c) => c.id === id)?.mcpEnabled).toBe(false);
    }).toPass({ timeout: 8000 });
  } finally {
    await fetch(`${API}/admin/connections/${id}`, { method: "DELETE", headers: H });
  }
});
