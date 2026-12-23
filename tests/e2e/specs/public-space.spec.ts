import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { enterEdit, FGA, openScratch, setPublicSurface, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Anonymous read-only access to a public space: a context with no session browses the space's published
// page tree in the sidebar and reads a page, with no member chrome. The space is made public by writing
// space:S#viewer@user:* to the e2e OpenFGA.
const repoEnv = readFileSync(fileURLToPath(new URL("../../../.env.e2e.local", import.meta.url)), "utf8");
const STORE = /OPENFGA_STORE_ID=(.+)/.exec(repoEnv)![1]!.trim();
const MODEL = /OPENFGA_MODEL_ID=(.+)/.exec(repoEnv)![1]!.trim();

async function fgaWrite(tuple: { user: string; relation: string; object: string }) {
  const res = await fetch(`${FGA}/stores/${STORE}/write`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ writes: { tuple_keys: [tuple] }, authorization_model_id: MODEL }),
  });
  if (!res.ok) throw new Error(`fga write failed: ${res.status} ${await res.text()}`);
}
async function fgaDelete(tuple: { user: string; relation: string; object: string }) {
  await fetch(`${FGA}/stores/${STORE}/write`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deletes: { tuple_keys: [tuple] }, authorization_model_id: MODEL }),
  }).catch(() => {});
}

// Restore demo_space to non-public afterwards, because other specs (e.g. public-page.spec) assume it is not public.
test.afterAll(async () => {
  await fgaDelete({ user: "user:*", relation: "viewer", object: "space:demo_space" });
});

test("an anonymous visitor browses a public space from the sidebar without member chrome", async ({ browser }) => {
  // Signed in: create and publish a page in demo_space (publishing writes page#space).
  const authed = await (await newContext(browser)).newPage();
  const title = `pub-space-${Date.now()}`; // the title shown in the sidebar tree
  await openScratch(authed, title);
  await enterEdit(authed);
  await authed.click("[data-pane=preview] .cm-content");
  await authed.keyboard.insertText("# Public space page\n\nvisible to anyone\n");
  await sleep(400);
  await authed.getByTestId("publish-page").click();
  await sleep(800);
  // Make demo_space a public space (anonymous viewer).
  await fgaWrite({ user: "user:*", relation: "viewer", object: "space:demo_space" }).catch(() => {}); // may already be public from a prior run
  await setPublicSurface(authed, true); // the tenant switch must be on for the public surface

  // Anonymous context with no cookies.
  const anon = await (await newContext(browser)).newPage();
  await anon.goto("/pub/space/demo_space");
  // Public pages use the same components as members (the "sidebar" frame and "tree-page" rows).
  await expect(anon.getByTestId("sidebar")).toBeVisible({ timeout: 10000 });
  await expect(anon.getByTestId("page-tree")).toBeVisible({ timeout: 10000 });
  const row = anon.getByTestId("tree-page").filter({ hasText: title }).first();
  await expect(row).toBeVisible({ timeout: 10000 });

  // No member chrome: no user menu, search, new page or row actions (canEdit=false).
  await expect(anon.getByTestId("user-menu")).toHaveCount(0);
  await expect(anon.getByTestId("new-page")).toHaveCount(0);
  await expect(anon.getByTestId("page-actions")).toHaveCount(0);

  // Clicking a page renders its sanitized body.
  await row.click();
  await expect(anon.getByTestId("public-body").locator(".cm-lp-h1")).toContainText("Public space page", { timeout: 10000 }); // CM heading line
  await expect(anon.getByTestId("public-body")).toContainText("visible to anyone");
});
