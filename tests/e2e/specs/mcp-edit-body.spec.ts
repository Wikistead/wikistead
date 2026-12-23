import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHmac } from "node:crypto";
import { openScratch, enterEdit, paneText, sleep, API } from "../helpers";

// Mint an MCP access token as @wikistead/auth does (HS256, typ "mcp+jwt") without importing the package,
// which has no built dist in the e2e workspace.
const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
function mintMcpToken(secret: string, claims: object): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "mcp+jwt" }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({ ...claims, iat: now, exp: now + 300 }));
  const sig = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

// The MCP `edit_body` tool writes into the page's single Y.Text through the collab tier, so a call shows
// up in a live editor session on the same page and edits the draft (the published page is untouched). The
// token is signed with GUEST_TOKEN_SECRET. The API origin resolves slug "dev" to tenant_dev, and both the browser
// session and the token's sub are `dev-user`, the page creator.
const SECRET = /GUEST_TOKEN_SECRET=(.+)/.exec(
  readFileSync(fileURLToPath(new URL("../../../.env.e2e", import.meta.url)), "utf8"),
)![1]!.trim();
const MCP_URL = `${API}/mcp`;

async function mcp(sub: string, name: string, args: object) {
  const token = mintMcpToken(SECRET, { tenantId: "tenant_dev", sub, scopes: ["read", "write"], groups: [] });
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return (await res.json()) as { result?: { content?: { text: string }[]; isError?: boolean } };
}

test("edit_body append appears in the live editor session", async ({ page }) => {
  const id = await openScratch(page, `mcp-edit-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Doc\n\nfirst line\n");
  await sleep(500); // let the editor sync the initial content to the collab pod

  const r = await mcp("dev-user", "edit_body", { pageId: id, op: "append", content: "APPENDED_BY_MCP" });
  expect(r.result?.isError, JSON.stringify(r.result)).toBeFalsy();
  expect(r.result?.content?.[0]?.text).toContain("appended");

  // The collab server applied the op and broadcast it to the open editor.
  await expect
    .poll(async () => paneText(page, "preview"), { timeout: 10_000 })
    .toContain("APPENDED_BY_MCP");
  // The original content is kept, since the call appends.
  expect(await paneText(page, "preview")).toContain("first line");
});

test("edit_body replace_section rewrites one section in the live draft", async ({ page }) => {
  const id = await openScratch(page, `mcp-sec-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Top\n\nintro\n\n## Notes\n\nold notes\n");
  await sleep(500);

  const r = await mcp("dev-user", "edit_body", { pageId: id, op: "replace_section", heading: "Notes", content: "## Notes\n\nNEW_NOTES_MCP" });
  expect(r.result?.isError, JSON.stringify(r.result)).toBeFalsy();

  await expect.poll(async () => paneText(page, "preview"), { timeout: 10_000 }).toContain("NEW_NOTES_MCP");
  const text = await paneText(page, "preview");
  expect(text).not.toContain("old notes"); // the section body was replaced
  expect(text).toContain("intro"); // content outside the section is untouched
});

test("edit_body from a non-editor gets the same 'cannot edit that page' error", async ({ page }) => {
  const id = await openScratch(page, `mcp-authz-${Date.now()}`);
  await sleep(200);
  // `stranger` is a tenant member (seeded in fixtures.ts) with no grant on this new draft, so FGA denies
  // edit. A real membership makes the refusal come from FGA. Without it the tenant binding would refuse first.
  const r = await mcp("stranger", "edit_body", { pageId: id, op: "append", content: "x" });
  expect(r.result?.isError).toBe(true);
  expect(r.result?.content?.[0]?.text).toBe("error: cannot edit that page");
});
