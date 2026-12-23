import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
// @ts-expect-error: repo-root JS helper, no types
import { e2ePorts } from "../../scripts/test-stack-ports.mjs";
// The screen's own label rule, and the claim that becomes members.display_name.
import { memberLabel } from "../../apps/web/src/ui/principal-label";
import { displayNameFor } from "./oidc-issuer";
import enLocale from "../../apps/web/src/i18n/locales/en.json" with { type: "json" };
import jaLocale from "../../apps/web/src/i18n/locales/ja.json" with { type: "json" };

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// App origins of the e2e stack. Specs use these instead of hardcoded ports.
// dev.localhost (not localhost) so the server resolves tenant slug "dev".
const P = e2ePorts();
export const API = `http://dev.localhost:${P.server}`; // server REST base (direct, bypasses the web proxy)
export const WEB = `http://dev.localhost:${P.web}`; // dev-token web origin (baseURL)
// API base for fetches inside the browser (`page.evaluate`). `API` is a different origin and the
// server's CORS policy is same-origin only, so the browser must go through the web origin's `/api`
// proxy like the SPA does. Node-side calls keep using `API`.
export const PAGE_API = `${WEB}/api`;
export const WEB_PORT = P.web; // dev-token web port, for other hosts (e.g. `acme.localhost:${WEB_PORT}`)
export const WEB_REAL_PORT = P.webReal; // real-auth web port, for `${slug}.localhost:${WEB_REAL_PORT}`
// Mailpit of the e2e stack.
export const MAILPIT_API = `http://localhost:${P.mailpit}/api/v1`;
// OpenFGA of the e2e stack, which some specs write public-visibility tuples to directly.
export const FGA = `http://localhost:${P.fgaHttp}`;

/**
 * Delete this spec's leftover OIDC connections before it runs.
 *
 * A killed run skips its cleanup, and at the 20-connection cap every further create returns 409.
 * Sweeping your own issuers before the run works however the last run ended.
 */
export async function sweepConnections(issuerPrefixes: string[]): Promise<void> {
  const H = { Authorization: "Bearer dev-token" };
  const res = await fetch(`${API}/admin/connections`, { headers: H });
  if (!res.ok) return; // nothing to sweep on a fresh stack is not a failure
  const rows = (await res.json()) as { id: string; issuer: string }[];
  for (const r of rows) {
    if (issuerPrefixes.some((p) => r.issuer.startsWith(p))) {
      await fetch(`${API}/admin/connections/${r.id}`, { method: "DELETE", headers: H }).catch(() => {});
    }
  }
}

// Publish a page and poll until its published body contains `expectSubstring`, re-publishing as
// needed. Under load the publish flush (collab Valkey req/ack) can time out and snapshot an empty doc,
// so polling replaces a fixed sleep. Throws if the content does not appear within the timeout.
//
// Runs as a Node-side fetch against `API`: callers often invoke it before the page has navigated
// (still `about:blank`), where a browser fetch would be blocked by CORS. `page` is kept for call-site
// compatibility.
export async function publishAndWait(page: Page, id: string, expectSubstring: string, timeoutMs = 15000): Promise<void> {
  void page;
  const H = { Authorization: "Bearer dev-token" };
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    await fetch(`${API}/pages/${id}/publish`, { method: "POST", headers: H });
    const r = await fetch(`${API}/pages/${id}/published`, { headers: H });
    if (r.ok) {
      last = (((await r.json()) as { publishedMd?: string | null })?.publishedMd) ?? "";
      if (last.includes(expectSubstring)) return;
    }
    await sleep(400);
  }
  throw new Error(`publishAndWait: /published never contained "${expectSubstring}" within ${timeoutMs}ms (last: "${last.slice(0, 80)}")`);
}

/**
 * Invite one address through the members toolbar's invite dialog.
 */
export async function inviteFromMembersPage(page: Page, address: string): Promise<void> {
  await page.getByTestId("invite-open").click();
  await page.getByTestId("invite-emails").fill(address);
  await page.getByTestId("invite-send").click();
}

/** Pending invitations are the members list's "Pending" view. */
export async function showPendingInvites(page: Page): Promise<void> {
  await page.getByTestId("members-segment-invites").click();
}

/** The tenant role-grant form is a dialog opened from the members toolbar. */
export async function openTenantGrant(page: Page): Promise<void> {
  await page.getByTestId("tenant-grant-open").click();
  await page.getByTestId("tenant-grant-dialog").waitFor();
}

export async function openDemo(page: Page) {
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  // Below md the docked sidebar is a closed drawer. The toggle is always present.
  await page.waitForSelector("[data-testid=sidebar], [data-testid=sidebar-toggle]");
  await sleep(800);
}

// Create a real throwaway page in demo_space and return its id, for editor specs that need an isolated
// doc. Every page belongs to a space, so tests cannot edit a made-up /p/<id>.
//
// Node-side fetch, for the same reason as publishAndWait.
export async function createScratchPage(page: Page, title = "Scratch", spaceId = "demo_space"): Promise<string> {
  void page;
  const r = await fetch(`${API}/spaces/${spaceId}/pages`, {
    method: "POST",
    headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
  return ((await r.json()) as { id: string }).id;
}

/**
 * Create a space this spec is allowed to mutate.
 *
 * Specs must not mutate the shared demo fixture. Assigning a role replaces the principal's existing
 * role, so an assign/unassign loop on `demo_space` would remove the seeded dev-user manager grant and
 * break every later spec that renders space settings.
 *
 * Node-side fetch, see `createScratchPage`.
 */
export async function createScratchSpace(page: Page, name = "Scratch Space"): Promise<string> {
  void page;
  const r = await fetch(`${API}/spaces`, {
    method: "POST",
    headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });
  return ((await r.json()) as { id: string }).id;
}

// Set the tenant-wide public switch (tenant_settings.public_enabled) via the admin API. The anonymous
// public surface returns 404 while it is off (the default). dev-token is a tenant admin in dev mode.
//
// Node-side fetch, see `createScratchPage`.
export async function setPublicSurface(page: Page, enabled: boolean): Promise<void> {
  void page;
  const r = await fetch(`${API}/admin/public-settings`, {
    method: "PUT",
    headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!r.ok) throw new Error(`public-settings PUT failed: ${r.status}`);
}

// For single-client editor specs: load the app, create a scratch page, open it, and wait for the
// editor. Returns the page id.
export async function openScratch(page: Page, title = "Scratch"): Promise<string> {
  await page.goto("/p/demo");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  const id = await createScratchPage(page, title);
  await page.goto(`/p/${id}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(400);
  return id;
}

// The editor opens in rendered (read-only) mode and Edit switches to the live-preview surface. Requires
// an edit-capable user (dev-token qualifies).
export async function enterEdit(page: Page) {
  await page.click("[data-testid=edit-toggle]");
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(150);
}
// Alias kept for older specs: entering edit is the only editing surface.
export const enterSplit = enterEdit;

// WYSIWYG is Live with the account's "Hide Markdown marks" setting on (ignored while vim is on). This
// writes the dev-token member's setting with a Node-side fetch. The member is shared, so a spec that
// turns it on must turn it off in afterEach.
export async function setHideMarks(on: boolean): Promise<void> {
  const r = await fetch(`${API}/me/settings`, {
    method: "PATCH",
    headers: { Authorization: "Bearer dev-token", "content-type": "application/json" },
    body: JSON.stringify({ editorHideMarks: on }),
  });
  if (!r.ok) throw new Error(`me/settings PATCH failed: ${r.status}`);
}

// Turn on "Hide Markdown marks" mid-test: write the setting, reload (account settings are cached per
// session), and re-enter edit. Typed content is in the Y.Doc and survives the reload. The caret is
// put back at the end of the document.
export async function enterHideMarks(page: Page): Promise<void> {
  await setHideMarks(true);
  await sleep(600); // let collab flush what the spec just typed
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await enterEdit(page);
  await sleep(400);
  await page.locator("[data-pane=preview] .cm-content").focus();
  await page.keyboard.press("Control+End");
  await sleep(300);
}

// Undo `enterHideMarks` mid-test.
export async function leaveHideMarks(page: Page): Promise<void> {
  await setHideMarks(false);
  await sleep(600);
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await enterEdit(page);
  await sleep(400);
}

// Reading is view mode, which renders the published page, so the draft is published first.
export async function enterReading(page: Page): Promise<void> {
  await page.getByTestId("publish-page").click();
  await page.waitForSelector("[data-testid=edit-toggle]");
  await sleep(600);
}

export async function resetDoc(page: Page) {
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  await sleep(250);
}

export const paneText = (page: Page, pane: "source" | "preview") =>
  page.$eval(`[data-pane=${pane}] .cm-content`, (el) => {
    const clone = el.cloneNode(true) as HTMLElement;
    clone.querySelectorAll(".cm-ySelectionCaret").forEach((n) => n.remove());
    return clone.innerText.replace(/[​⁠]/g, "");
  });

// The first character after the remote caret in a pane, in display order. Identifies the logical
// character regardless of which markdown syntax the pane hides.
export function charAfterCaret() {
  return (paneSel: string) => {
    const content = document.querySelector(paneSel + " .cm-content");
    if (!content) return { found: false } as { found: boolean; char?: string | null };
    const caret = content.querySelector(".cm-ySelectionCaret");
    if (!caret) return { found: false };
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_ALL);
    let passed = false;
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (node === caret) { passed = true; continue; }
      if (caret.contains(node)) continue;
      if (passed && node.nodeType === 3) {
        const t = (node.nodeValue ?? "").replace(/[⁠​]/g, "");
        if (t.length) return { found: true, char: t[0] };
      }
    }
    return { found: true, char: null };
  };
}

/**
 * Name the factor that was just enrolled. There is no name field before enrolment, so this uses the
 * row's rename control.
 *
 * The newest row is the last (the server orders by `created_at`). These specs share one seeded member,
 * so matching by kind could pick another spec's row.
 */
export async function nameNewestFactor(page: Page, label: string): Promise<void> {
  const rows = page.locator('[data-testid="factor-row"]');
  // Target the last unnamed row: rows show `factor-kind-mark` only once named. An index taken before
  // the new row appears could point at another spec's row. Waiting for it also waits for the refresh.
  const unnamed = rows.filter({ hasNot: page.getByTestId("factor-kind-mark") });
  await unnamed.last().waitFor({ state: "visible", timeout: 20_000 });
  await unnamed.last().getByTestId("factor-rename").click();
  // Only one row is in rename mode at a time, so the open editor is a stable handle.
  const editing = rows.filter({ has: page.getByTestId("factor-rename-input") });
  await editing.getByTestId("factor-rename-input").waitFor({ state: "visible", timeout: 15_000 });
  await editing.getByTestId("factor-rename-input").fill(label);
  await editing.getByTestId("factor-rename-save").click();
  // Wait for the saved name to appear. Callers look the row up by it next.
  await page.locator('[data-testid="factor-row"]', { hasText: label }).first().waitFor({ timeout: 15_000 });
}

/**
 * `GET /spaces/:id/pages` returns `{ pages, truncated }` (`truncated` reports the guest tree cap).
 * Read through this so the response shape lives in one place.
 */
export function pageList<T>(body: unknown): T[] {
  if (Array.isArray(body)) return body as T[];
  return ((body as { pages?: T[] } | null)?.pages) ?? [];
}

// The label the screen shows for a person, from the shipped `memberLabel` so the rule cannot drift.
// Do not hardcode the seeded name ("Dev User"), which would break when the seed changes.
export function shownAs(sub: string, displayName: string | null): string {
  // The fallback noun comes from the shipped catalogue too.
  return memberLabel(sub, displayName, enLocale.spaceMembers.unknownMember);
}

// The label shown for the seeded admin. The display name comes from the issuer's `name` claim, since
// every login overwrites `members.display_name` (session.ts).
//
// Not `shownAs("dev-user", "dev-user")`: the subject fallback also yields "dev-user", so that version
// could not tell the display-name path from the fallback.
export const DEV_USER_SHOWN = shownAs("dev-user", displayNameFor("dev-user"));

// The invite-by-email field's accessible name, from the shipped `members.inviteEmail` copy.
export const INVITE_EMAIL_LABEL = new RegExp(`^(${enLocale.members.inviteEmail}|${jaLocale.members.inviteEmail})$`);

// tenant_dev's OIDC connection has a subject prefix, so a new identity's first login is stored as
// `wc<conn8>_<external sub>`, which differs from the raw issuer subject. Shared by specs that seat a new invitee.
export const MINTED_SUB = /^wc[0-9a-f]{8}_/;
export function expectSeatedFrom(sub: string, externalSub: string): void {
  expect(sub).toMatch(MINTED_SUB);
  expect(sub.replace(MINTED_SUB, "")).toBe(externalSub);
}

/**
 * The one-time code needed to accept an emailed invite with a password (server:
 * auth/invite-address-proof.ts), requested through the real route and read from this stack's Mailpit.
 * `undefined` when the invite needs none (operator invite, or no mail). Pass it as `code` to
 * /api/auth/local/accept.
 */
export async function inviteAddressCode(request: APIRequestContext, token: string): Promise<string | undefined> {
  const asked = await request.post("/api/auth/local/accept/code", { data: { token }, headers: { "sec-fetch-site": "same-origin" } });
  if (asked.status() === 200) return undefined;
  if (asked.status() !== 204) throw new Error(`address code not sent :: ${asked.status()}`);
  return addressCodeFromMailbox(request, token);
}

/** Read the newest address code mailed for this invite. */
export async function addressCodeFromMailbox(request: APIRequestContext, token: string): Promise<string> {
  const doors = await request.get(`/api/auth/invite-doors?token=${encodeURIComponent(token)}`);
  const to = ((await doors.json()) as { email: string }).email.toLowerCase();
  for (let i = 0; i < 50; i++) {
    const list = (await (await request.get(`${MAILPIT_API}/messages?limit=200`)).json()) as { messages: { ID: string; To: { Address: string }[] }[] };
    const hit = list.messages.find((m) => m.To.some((t) => t.Address.toLowerCase() === to));
    if (hit) {
      const msg = (await (await request.get(`${MAILPIT_API}/message/${hit.ID}`)).json()) as { Text: string };
      const m = /^(\d{6})$/m.exec(msg.Text);
      if (m) return m[1]!;
    }
    await sleep(200);
  }
  throw new Error(`no address code reached ${to}`);
}

/**
 * Give `dev-user` a password sign-in on `tenant_dev` for one spec file.
 *
 * The account screen offers second-factor enrolment only to members who sign in with a password
 * (`appliesToMe` on GET /me/factors), and the seeded `dev-user` has none. The hash is deliberately
 * unusable so nobody can sign in with it on a shared stack. Local sign-in is enabled for the tenant too.
 *
 * Returns an undo function for `afterAll` that removes only what was added.
 */
export async function grantDevUserPassword(): Promise<() => Promise<void>> {
  const { default: postgres } = await import("postgres");
  const sql = postgres(e2eAdminDbUrl());
  const TENANT = "tenant_dev";
  const [had] = await sql<{ one: number }[]>`
    SELECT 1 AS one FROM local_credentials WHERE tenant_id = ${TENANT} AND member_sub = 'dev-user'`;
  const [prefs] = await sql<{ local_login_enabled: boolean }[]>`
    SELECT local_login_enabled FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`;
  if (!had) {
    await sql`
      INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
      VALUES (${TENANT}, 'dev-user', 'dev-user@e2e-password.test', 'e2e-unusable-password')`;
  }
  await sql`
    INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${TENANT}, TRUE)
    ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = TRUE`;
  return async () => {
    if (!had) await sql`DELETE FROM local_credentials WHERE tenant_id = ${TENANT} AND member_sub = 'dev-user'`.catch(() => {});
    if (!prefs) await sql`DELETE FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`.catch(() => {});
    else if (!prefs.local_login_enabled) {
      await sql`UPDATE tenant_login_prefs SET local_login_enabled = FALSE WHERE tenant_id = ${TENANT}`.catch(() => {});
    }
    await sql.end();
  };
}

/** The e2e stack's admin database URL: the env if set, else `.env.e2e.local` / `.env.e2e` at the repo root. */
export function e2eAdminDbUrl(): string {
  if (process.env.DATABASE_ADMIN_URL) return process.env.DATABASE_ADMIN_URL;
  for (const f of [".env.e2e.local", ".env.e2e"]) {
    try {
      const line = readFileSync(resolve(import.meta.dirname, "../..", f), "utf8")
        .split("\n").find((l) => l.startsWith("DATABASE_ADMIN_URL="));
      if (line) return line.slice("DATABASE_ADMIN_URL=".length).trim();
    } catch { /* try the next file */ }
  }
  throw new Error("no DATABASE_ADMIN_URL for the e2e stack");
}

/**
 * Open the page's share dialog as a manage-capable member: the header's Share button, or the Share
 * item in the ⋯ menu when the header is collapsed (narrow viewport).
 */
export async function openShareDialog(page: Page): Promise<void> {
  await expect(page.getByTestId("page-overflow-trigger")).toBeVisible({ timeout: 15_000 });
  const header = page.locator("[data-testid=page-header] [data-testid=share-page]");
  if (await header.count() > 0 && await header.first().isVisible()) {
    await header.first().click();
  } else {
    await page.getByTestId("page-overflow-trigger").click();
    await page.getByTestId("page-overflow").getByTestId("share-page").click();
  }
  await expect(page.getByTestId("share-dialog")).toBeVisible({ timeout: 8_000 });
}

/**
 * For a page manager the guest-link form appears once "Anyone with the link" is chosen (or a link
 * exists). Viewers and spaces get the form directly. Call with the share dialog open. No-op when the
 * form is already shown.
 */
export async function revealGuestLinkForm(page: Page): Promise<void> {
  const form = page.locator("[data-testid=create-link]:visible");
  if (await form.count()) return;
  const general = page.locator("[data-testid=general-access]:visible");
  await general.waitFor({ timeout: 10000 });
  await general.click();
  await page.locator("[data-testid=general-access-link]:visible").click();
  await form.waitFor({ timeout: 5000 });
}

/**
 * Open the general access menu (trigger `general-access`, choices `general-access-<value>`) once
 * loading has settled, and return the choice for the caller to click or inspect.
 */
export async function openGeneralAccess(page: Page, value: "invited" | "space" | "link" | "web") {
  const trigger = page.locator("[data-testid=general-access]:visible");
  await expect(trigger).toBeEnabled({ timeout: 8000 });
  await trigger.click();
  const choice = page.locator(`[data-testid=general-access-${value}]:visible`);
  await choice.waitFor({ timeout: 5000 });
  return choice;
}

/** Open the page's ⋯ menu and choose an item by test id (e.g. "restrict-page", "freeze-page"). */
export async function choosePageMenuItem(page: Page, testId: string): Promise<void> {
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId(testId).click();
}
