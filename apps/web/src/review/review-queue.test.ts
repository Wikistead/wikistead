// @vitest-environment happy-dom
// The moderator review queue: cards and their actions, bulk mark-reviewed, the empty state, the bell
// count, and /changes without patrol controls. The components are real and the network is mocked at apiFetch.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${JSON.stringify(o)}` : k), i18n: { language: "en" } }),
}));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok", logout: () => {} }) }));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

type Call = { path: string; method: string; body?: unknown };
const calls: Call[] = [];
const routes: Record<string, unknown> = {};
vi.mock("../data/apiClient", () => ({
  apiFetch: async (path: string, _token: unknown, init?: { method?: string; body?: string }) => {
    calls.push({ path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : undefined });
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    return key ? routes[key] : null;
  },
}));
// Stub the page shell (sidebar, search, header).
vi.mock("../app/MemberPageLayout", () => ({
  MemberPageLayout: ({ children, actions }: { children: unknown; actions?: unknown }) => createElement("div", { "data-testid": "layout" }, actions as never, children as never),
}));

const { ReviewQueue, canOfferRevert } = await import("./ReviewQueue");
const { reviewQueuePath, bellReviewCount } = await import("./useReviewQueue");
const { RecentChangesRoute, isUnreviewedForModerator } = await import("../app/RecentChangesPage");

const base = { pageId: "p1", spaceId: "s1", actorName: null, title: "Home", createdAt: new Date().toISOString(), reviewedAt: null, patrolled: false, revisionId: null, previousRevisionId: null };
const GUEST_EDIT = { ...base, id: "e1", eventType: "page.published", actor: "anon:aaaabbbbcccc", reviewType: "anonymous",
  shareLink: { id: "l1", capability: "edit", expiresAt: null, revoked: false, canRevoke: true } };
const REFUSED = { ...base, id: "e2", eventType: "abuse.publish_rejected_banned", actor: "anon:ddddeeeeffff", reviewType: "refused",
  shareLink: { id: "l2", capability: "edit", expiresAt: null, revoked: false, canRevoke: false } };
const RATE_CREATE = { ...base, id: "e3", pageId: null, title: "Space One", eventType: "abuse.rate_capped_create", actor: "anon:111122223333", reviewType: "rate_limited", shareLink: null };

let host: HTMLDivElement;
let root: Root;
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function draw(el: ReactElement) {
  host = document.createElement("div");
  document.body.appendChild(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => { root = createRoot(host); root.render(createElement(QueryClientProvider, { client: qc }, createElement(MemoryRouter, null, el))); });
  await flush();
  return host;
}
const $ = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function click(el: HTMLElement | null) {
  expect(el).toBeTruthy();
  await act(async () => { el!.click(); });
  await flush();
}

beforeEach(() => { calls.length = 0; for (const k of Object.keys(routes)) delete routes[k]; });
afterEach(() => { act(() => root?.unmount()); host?.remove(); });

describe("the queue renders cards with the actions that apply", () => {
  it("each card shows its type, what happened, and only its own actions", async () => {
    routes["/review-queue?"] = { items: [GUEST_EDIT, REFUSED, RATE_CREATE], nextCursor: null };
    await draw(createElement(ReviewQueue, {}));
    expect(document.body.querySelectorAll('[data-testid="review-item"]').length).toBe(3);
    expect($("review-type-e1")!.textContent).toBe("reviewQueue.badgeAnonymous");
    expect($("review-type-e2")!.textContent).toBe("reviewQueue.badgeRefused");
    expect($("review-type-e3")!.textContent).toBe("reviewQueue.badgeRateLimited");
    // the refused card states the static reason, never the refused content
    expect($("review-actions-e2")!.parentElement!.textContent).toContain("reviewQueue.reasonBanned");
    // revert: only the guest's published edit
    expect($("review-revert-e1")).not.toBeNull();
    expect($("review-revert-e2"), "a refused publish changed nothing to revert").toBeNull();
    expect($("review-revert-e3")).toBeNull();
    // revoke: only where the caller may revoke (server-reported)
    expect($("review-revoke-e1")).not.toBeNull();
    expect($("review-revoke-e2"), "canRevoke=false is not offered").toBeNull();
    // freeze: wherever there is a page
    expect($("review-freeze-e1")).not.toBeNull();
    expect($("review-freeze-e3"), "a space-only event has no page to freeze").toBeNull();
    // the guest is the short pseudonym, never the raw id
    expect(document.body.textContent).not.toContain("aaaabbbbcccc");
  });

  it("canOfferRevert follows the revert-actor contract", () => {
    expect(canOfferRevert(GUEST_EDIT as never)).toBe(true);
    expect(canOfferRevert({ ...GUEST_EDIT, actor: "user:alice" } as never)).toBe(false);
    expect(canOfferRevert(REFUSED as never)).toBe(false);
  });

  it("the filters build the query the server reads", () => {
    expect(reviewQueuePath({})).toBe("/review-queue?status=pending");
    expect(reviewQueuePath({ spaceId: "s1", type: "refused", status: "reviewed" })).toBe("/review-queue?spaceId=s1&type=refused&status=reviewed");
  });

  it("narrows to a fixed space and hides the space filter on the Moderation tab", async () => {
    routes["/review-queue?"] = { items: [], nextCursor: null };
    await draw(createElement(ReviewQueue, { spaceId: "s9", spaces: [{ id: "s9", name: "A" }, { id: "s8", name: "B" }] }));
    expect(calls.some((c) => c.path === "/review-queue?spaceId=s9&status=pending")).toBe(true);
    expect($("review-filter-space")).toBeNull();
  });
});

describe("actions call the existing endpoints", () => {
  it("mark reviewed → POST /feed/:id/patrol", async () => {
    routes["/review-queue?"] = { items: [GUEST_EDIT], nextCursor: null };
    await draw(createElement(ReviewQueue, {}));
    await click($("review-mark-e1"));
    expect(calls).toContainEqual({ path: "/feed/e1/patrol", method: "POST", body: undefined });
  });

  it("unmark reviewed on a reviewed item → DELETE /feed/:id/patrol", async () => {
    routes["/review-queue?"] = { items: [{ ...GUEST_EDIT, reviewedAt: new Date().toISOString(), patrolled: true }], nextCursor: null };
    await draw(createElement(ReviewQueue, {}));
    await click($("review-unmark-e1"));
    expect(calls).toContainEqual({ path: "/feed/e1/patrol", method: "DELETE", body: undefined });
  });

  it("revert → confirm → POST revert-actor with the event's actor", async () => {
    routes["/review-queue?"] = { items: [GUEST_EDIT], nextCursor: null };
    routes["/pages/p1/revisions/revert-actor"] = { restoredToRevisionId: "r0", revertedCount: 2 };
    await draw(createElement(ReviewQueue, {}));
    await click($("review-revert-e1"));
    expect(calls.some((c) => c.path.includes("revert-actor")), "nothing is sent before the confirm").toBe(false);
    await click($("review-revert-confirm"));
    expect(calls).toContainEqual({ path: "/pages/p1/revisions/revert-actor", method: "POST", body: { actor: "anon:aaaabbbbcccc" } });
  });

  it("revoke link → the share dialog's confirm → DELETE /share-links/:id", async () => {
    routes["/review-queue?"] = { items: [GUEST_EDIT], nextCursor: null };
    await draw(createElement(ReviewQueue, {}));
    await click($("review-revoke-e1"));
    expect(calls.some((c) => c.path.startsWith("/share-links/"))).toBe(false);
    expect(document.body.textContent).toContain("shareDialog.revokeTitle");
    await click($("review-revoke-confirm"));
    expect(calls).toContainEqual({ path: "/share-links/l1", method: "DELETE", body: undefined });
  });

  it("freeze page → confirm → POST /pages/:id/freeze at the guests level", async () => {
    routes["/review-queue?"] = { items: [GUEST_EDIT], nextCursor: null };
    await draw(createElement(ReviewQueue, {}));
    await click($("review-freeze-e1"));
    await click($("review-freeze-confirm"));
    expect(calls).toContainEqual({ path: "/pages/p1/freeze", method: "POST", body: { level: "guests" } });
  });

  it("select all + mark selected → one patrol POST per selected item", async () => {
    routes["/review-queue?"] = { items: [GUEST_EDIT, REFUSED, RATE_CREATE], nextCursor: null };
    await draw(createElement(ReviewQueue, {}));
    expect($("review-bulk-reviewed")).toBeNull();
    await click($("review-select-all"));
    await click($("review-bulk-reviewed"));
    const posts = calls.filter((c) => c.method === "POST" && c.path.endsWith("/patrol")).map((c) => c.path).sort();
    expect(posts).toEqual(["/feed/e1/patrol", "/feed/e2/patrol", "/feed/e3/patrol"]);
  });
});

describe("empty state", () => {
  it("explains what shows up here and links to the moderation settings", async () => {
    routes["/review-queue?"] = { items: [], nextCursor: null };
    await draw(createElement(ReviewQueue, { settingsSpaceId: "s1" }));
    expect($("review-empty")!.textContent).toContain("reviewQueue.emptyPending");
    expect($("review-empty-settings")!.getAttribute("href")).toBe("/spaces/s1/settings/moderation");
  });
});

describe("the bell's review-queue count", () => {
  const mod = [{ id: "s1", name: "A" }];
  it("is 0 for someone who moderates no space, whatever the count says", () => {
    expect(bellReviewCount({ count: 0, spaces: [] }, false)).toBe(0);
    expect(bellReviewCount({ count: 5, spaces: [] }, false)).toBe(0);
  });
  it("is the server's count for a moderator", () => {
    expect(bellReviewCount({ count: 3, spaces: mod }, false)).toBe(3);
  });
  it("is 0 when nothing is pending, when the read failed, or before it answered", () => {
    expect(bellReviewCount({ count: 0, spaces: mod }, false)).toBe(0);
    expect(bellReviewCount({ count: 3, spaces: mod }, true)).toBe(0);
    expect(bellReviewCount(undefined, false)).toBe(0);
  });
});

describe("/changes without patrol for non-moderators", () => {
  const member = { id: "f1", eventType: "page.published", pageId: "p1", spaceId: "s1", actor: "user:alice", title: "A", createdAt: new Date().toISOString() };
  const guestSeenByNonMod = { ...member, id: "f2", actor: "anon:aaaabbbbcccc" }; // no `patrolled`: the server strips it
  const guestSeenByMod = { ...member, id: "f3", actor: "anon:aaaabbbbcccc", patrolled: false };
  const reviewedByMod = { ...member, id: "f4", actor: "anon:aaaabbbbcccc", patrolled: true };

  it("shows the unreviewed indicator only when the server sent the state", () => {
    expect(isUnreviewedForModerator(guestSeenByNonMod as never)).toBe(false);
    expect(isUnreviewedForModerator(guestSeenByMod as never)).toBe(true);
    expect(isUnreviewedForModerator(reviewedByMod as never)).toBe(false);
    expect(isUnreviewedForModerator({ ...member, patrolled: false } as never), "a member edit is not supply").toBe(false);
  });

  it("renders no patrol toggle or filter and needs server state for the unreviewed link", async () => {
    routes["/feed"] = { items: [member, guestSeenByNonMod, guestSeenByMod, reviewedByMod], nextCursor: null };
    await draw(createElement(RecentChangesRoute));
    expect(document.body.querySelectorAll('[data-testid="recent-changes-item"]').length).toBe(4);
    expect(document.body.querySelector('[data-testid^="recent-changes-patrol-"]')).toBeNull();
    expect($("recent-changes-unpatrolled")).toBeNull();
    expect(calls.find((c) => c.path.startsWith("/feed"))!.path, "the feed is asked for plainly").toBe("/feed");
    expect($("recent-changes-unreviewed-f2")).toBeNull();
    expect($("recent-changes-unreviewed-f4")).toBeNull();
    expect($("recent-changes-unreviewed-f3")!.getAttribute("href")).toBe("/review-queue");
  });
});
