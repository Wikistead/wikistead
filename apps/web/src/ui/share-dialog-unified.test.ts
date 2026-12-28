// @vitest-environment happy-dom
// The unified share dialog: invite, people, general access, guest links, comment settings and the
// member link, plus what a non-manager sees.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, p?: Record<string, unknown>) => (p ? `${k}:${JSON.stringify(p)}` : k),
    i18n: { language: "en" },
  }),
}));
let canonicalOrigin: string | null = null;
let isAdmin = true;
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ canonicalOrigin, token: "", sub: "me", isAdmin }) }));
const toasts: string[] = [];
vi.mock("./toast", () => ({ notify: { success: (m: string) => { toasts.push(`ok:${m}`); }, error: (m: string) => { toasts.push(`err:${m}`); }, info: (m: string) => { toasts.push(`info:${m}`); } } }));

type Q<T> = { data: T | undefined; isLoading: boolean; isError: boolean; refetch: () => void };
const ok = <T,>(data: T): Q<T> => ({ data, isLoading: false, isError: false, refetch: () => {} });
const failed = <T,>(): Q<T> => ({ data: undefined, isLoading: false, isError: true, refetch: () => {} });
type Grant = { grantee: string; relation: string; displayName?: string | null; groupName?: string };
type Link = { id: string; capability: "view" | "edit"; expiresAt: string | null };

// The state each test arranges, read by the mocks below on every render.
const S = {
  pageFailed: false,
  page: { id: "p1", spaceId: "s1", title: "T", capability: "edit", canManage: true, privateInherited: false, frozen: null as null | "full" | "guests" },
  private: ok<boolean>(false) as Q<boolean>,
  public: ok({ public: false, effectivePublic: false }) as Q<{ public: boolean; effectivePublic: boolean }>,
  surfaceOn: true,
  surfaceRead: "ok" as "ok" | "loading" | "failed",
  entitlements: { branding: true, spaceEditLink: true } as { branding: boolean; spaceEditLink?: boolean } | undefined,
  published: ok<{ publishedAt: string | null }>({ publishedAt: "2026-10-01T00:00:00Z" }) as Q<{ publishedAt: string | null }>,
  restrictions: ok<{ principal: string; displayName: string | null }[]>([]) as Q<{ principal: string; displayName: string | null }[]>,
  links: ok<Link[]>([]) as Q<Link[]>,
  grants: ok<Grant[]>([{ grantee: "user:bob", relation: "view", displayName: "Bob" }]) as Q<Grant[]>,
  groups: ok<string[]>([]),
  candidates: ok<{ sub: string; displayName: string | null }[]>([]),
  custom: [] as { id: string; name: string; capabilities: string[] }[],
  space: { id: "s1", name: "Docs", capability: "manage" } as { id: string; name: string; capability: string; canManageAccess?: boolean },
  spaceAccess: ok([{ grantee: "user:alice", capability: "edit", displayName: "Alice" }]) as Q<{ grantee: string; capability: string; displayName?: string | null }[]>,
};
const calls: string[] = [];
const failing = new Set<string>();
let failStatus = 500;
const mutation = (name: string) => () => ({
  isPending: false,
  mutate: (arg: unknown, opts?: { onSuccess?: (d?: unknown) => void; onError?: (e: unknown) => void }) => {
    calls.push(`${name}(${JSON.stringify(arg)})`);
    if (failing.has(name)) opts?.onError?.(Object.assign(new Error("x"), { status: failStatus }));
    else opts?.onSuccess?.();
  },
});

vi.mock("../data/queries", () => ({
  usePage: () => (S.pageFailed ? { data: undefined, isError: true, refetch: () => {} } : { data: S.page, isError: false, refetch: () => {} }),
  useShareLinks: () => S.links,
  useCreateShareLink: mutation("createLink"),
  useEntitlements: () => ({ data: S.entitlements, isLoading: false, isError: false }),
  useRevokeShareLink: mutation("revokeLink"),
  usePageAccess: () => S.grants,
  useGrantAccess: mutation("grant"),
  useRevokeAccess: mutation("revoke"),
  usePageRestrictions: () => S.restrictions,
  useRestrict: () => ({ isPending: false, mutate: () => {} }), // the per-row "remove from this page"
  usePagePrivate: () => S.private,
  useSetPrivate: mutation("setPrivate"),
  usePagePublic: () => S.public,
  useSetPublic: mutation("setPublic"),
  useWorkspacePublicSurface: () => (S.surfaceRead === "ok" ? { ...ok(S.surfaceOn) }
    : S.surfaceRead === "loading" ? { data: undefined, isLoading: true, isError: false, refetch: () => {} }
    : failed<boolean>()),
  usePublished: () => S.published,
  useTenantGroups: () => S.groups,
  usePageMemberCandidates: () => S.candidates,
  usePageCommentAudience: () => ok({ guests: false, members: false }),
  useSetPageCommentAudience: mutation("setCommentAudience"),
  usePageAssignableRoles: () => ok({ custom: S.custom }),
  useRoleAssignments: () => ok([]),
  useAssignRole: mutation("assignRole"),
  useUnassignRole: mutation("unassignRole"),
  useResolvedSpace: () => S.space,
  useSpaceAccess: () => S.spaceAccess,
}));

const { ShareDialog } = await import("./ShareDialog");
const { TooltipProvider } = await import("../components/ui/tooltip");

let host: HTMLDivElement;
let root: Root;
const $ = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const $$ = (id: string) => Array.from(document.body.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`));
// RoleTip needs the app-level TooltipProvider the shell mounts. The space-settings link needs a router.
const render = (el: ReturnType<typeof createElement>) => act(() => {
  root = createRoot(host);
  root.render(createElement(MemoryRouter, null, createElement(TooltipProvider, null, el)));
});
const share = (props: Record<string, unknown> = {}) => render(createElement(ShareDialog, { pageId: "p1", onClose: () => {}, ...props }));
const rerender = () => { act(() => root.unmount()); share(); };

function realClick(el: Element): void {
  const base = { bubbles: true, cancelable: true, composed: true, button: 0 } as const;
  el.dispatchEvent(new PointerEvent("pointerdown", base));
  el.dispatchEvent(new MouseEvent("mousedown", base));
  el.dispatchEvent(new PointerEvent("pointerup", base));
  el.dispatchEvent(new MouseEvent("mouseup", base));
  el.dispatchEvent(new MouseEvent("click", base));
}
/** Open a ChoiceMenu by its trigger and return its choices keyed by value. */
function openMenu(trigger: HTMLElement, testId: string): Map<string, HTMLElement> {
  act(() => { realClick(trigger); });
  const menu = $(`${testId}-menu`);
  if (!menu) throw new Error(`${testId} did not open`);
  const items = new Map<string, HTMLElement>();
  for (const el of Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]'))) {
    items.set(el.dataset.testid!.slice(testId.length + 1), el);
  }
  return items;
}
const pick = (item: HTMLElement) => act(() => { realClick(item); });
const general = () => $("general-access")!;
const disabled = (el: HTMLElement) => el.hasAttribute("data-disabled");
const typeInto = (input: HTMLInputElement, v: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(() => {
  calls.length = 0;
  S.pageFailed = false;
  canonicalOrigin = null;
  isAdmin = true;
  S.page = { id: "p1", spaceId: "s1", title: "T", capability: "edit", canManage: true, privateInherited: false, frozen: null };
  S.private = ok(false);
  S.public = ok({ public: false, effectivePublic: false });
  S.surfaceOn = true;
  S.surfaceRead = "ok";
  S.entitlements = { branding: true, spaceEditLink: true };
  failing.clear();
  failStatus = 500;
  toasts.length = 0;
  S.published = ok({ publishedAt: "2026-10-01T00:00:00Z" });
  S.restrictions = ok([]);
  S.links = ok([]);
  S.grants = ok([{ grantee: "user:bob", relation: "view", displayName: "Bob" }]);
  S.groups = ok([]);
  S.candidates = ok([]);
  S.custom = [];
  S.space = { id: "s1", name: "Docs", capability: "manage" };
  S.spaceAccess = ok([{ grantee: "user:alice", capability: "edit", displayName: "Alice" }]);
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("one share dialog", () => {
  it("a manager gets invite, people, general access and the comment settings, in that order", () => {
    share();
    const order = Array.from(document.body.querySelectorAll<HTMLElement>("[data-share-section]")).map((el) => el.dataset.shareSection);
    expect(order).toEqual(["share-invite", "share-people", "share-general", "share-comments"]);
    expect($("share-copy-member-link"), "the footer offers the member link").not.toBeNull();
    expect($("share-done")).not.toBeNull();
  });

  it("restrictions and freeze are not in the share dialog", () => {
    share();
    expect($("restrict-section")).toBeNull();
    expect($("freeze-row")).toBeNull();
    expect($("share-advanced-toggle")).toBeNull();
  });

  it("a non-manager gets only guest links and copy link", () => {
    S.page = { ...S.page, canManage: false };
    share();
    const order = Array.from(document.body.querySelectorAll<HTMLElement>("[data-share-section]")).map((el) => el.dataset.shareSection);
    expect(order).toEqual(["share-links"]);
    expect($("grant-add")).toBeNull();
    expect($("general-access")).toBeNull();
    expect($("grant-permission")).toBeNull();
    expect($("share-manage-only"), "and is told why").not.toBeNull();
    expect($("create-link"), "minting a link is still offered (the server re-checks share)").not.toBeNull();
  });

  it("a failed page read shows a retry, not the non-manager view", () => {
    S.pageFailed = true;
    share();
    expect($("share-page-failed")).not.toBeNull();
    expect($("share-manage-only"), "no claim that the viewer cannot manage").toBeNull();
    expect($("grant-add")).toBeNull();
    expect($("share-section-links"), "the guest links still work").not.toBeNull();
  });

  it("the space dialog keeps its warning and guest links, and copies the space URL", async () => {
    const writes: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (v: string) => { writes.push(v); } } });
    render(createElement(ShareDialog, { spaceId: "s1", onClose: () => {} }));
    expect($("share-space-warning")).not.toBeNull();
    expect($("grant-add")).toBeNull();
    await act(async () => { $("share-copy-member-link")!.click(); });
    expect(writes).toEqual([`${location.origin}/spaces/s1`]);
  });

  it("copy link writes the member URL on the canonical origin", async () => {
    canonicalOrigin = "https://wiki.acme.example";
    const writes: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (v: string) => { writes.push(v); } } });
    share();
    await act(async () => { $("share-copy-member-link")!.click(); });
    expect(writes).toEqual(["https://wiki.acme.example/p/p1"]);
  });
});

describe("one invite box for people and groups", () => {
  it("there is no user/group type switch", () => {
    share();
    expect($("grant-type")).toBeNull();
    expect($("grant-group")).toBeNull();
  });

  it("finds people and groups while typing and sends a group invite by name", () => {
    S.groups = ok(["Design", "Engineering"]);
    S.candidates = ok([{ sub: "carol", displayName: "Carol" }]);
    share();
    expect(($("grant-add") as HTMLButtonElement).disabled, "nothing to invite until something is chosen").toBe(true);
    typeInto($("grant-sub") as HTMLInputElement, "eng");
    expect($$("grant-candidate")).toHaveLength(1);
    expect($$("grant-candidate")[0]!.textContent).toContain("Carol");
    expect($$("grant-group-candidate"), "Design does not match").toHaveLength(1);
    expect($$("grant-group-candidate")[0]!.textContent).toContain("Engineering");
    expect($$("grant-group-candidate")[0]!.textContent, "a group says it is a group").toContain("shareAccess.groupTag");
    act(() => { $$("grant-group-candidate")[0]!.click(); });
    act(() => { $("grant-add")!.click(); });
    expect(calls).toEqual([`grant(${JSON.stringify({ groupName: "Engineering", relation: "view" })})`]);
  });

  it("a person invite sends the chosen candidate, never the typed text", () => {
    S.candidates = ok([{ sub: "carol", displayName: "Carol" }]);
    share();
    typeInto($("grant-sub") as HTMLInputElement, "car");
    act(() => { $("grant-add")!.click(); });
    expect(calls, "typed text alone sends nothing").toEqual([]);
    act(() => { $$("grant-candidate")[0]!.click(); });
    act(() => { $("grant-add")!.click(); });
    expect(calls).toEqual([`grant(${JSON.stringify({ grantee: "user:carol", relation: "view" })})`]);
  });
});

describe("people with access", () => {
  it("each person has a second line saying where the access comes from", () => {
    share();
    const bob = $$("grant-item")[0]!;
    expect(bob.textContent).toContain("Bob");
    expect(bob.querySelector('[data-testid="grant-source"]')!.textContent).toBe("shareAccess.sourcePage");
    const alice = $$("inherited-item")[0]!;
    expect(alice.textContent).toContain("Alice");
    expect(alice.textContent).toContain("shareAccess.fromSpace");
  });

  it("a direct grant and a space role merge into one row", () => {
    S.spaceAccess = ok([
      { grantee: "user:alice", capability: "edit", displayName: "Alice" },
      { grantee: "user:bob", capability: "manage", displayName: "Bob" },
    ]);
    share();
    expect($$("inherited-item").map((r) => r.textContent).join()).not.toContain("Bob");
    expect($$("grant-item")).toHaveLength(1);
    expect($$("grant-item")[0]!.querySelector('[data-testid="grant-source"]')!.textContent).toBe('shareAccess.sourcePageAndSpace:{"role":"roleNames.manager"}');
  });

  it("two page grants show as one row with the stronger one", () => {
    S.grants = ok([{ grantee: "user:bob", relation: "view", displayName: "Bob" }, { grantee: "user:bob", relation: "edit", displayName: "Bob" }]);
    share();
    expect($$("grant-item")).toHaveLength(1);
    expect($("grant-permission")!.dataset.value).toBe("builtin:edit");
  });

  it("changing a permission adds the new one before removing the old", () => {
    share();
    pick(openMenu($("grant-permission")!, "grant-permission").get("builtin:edit")!);
    expect(calls).toEqual([
      `grant(${JSON.stringify({ grantee: "user:bob", relation: "edit" })})`,
      `revoke(${JSON.stringify({ grantee: "user:bob", relation: "view" })})`,
    ]);
  });

  // The assignment route names the person `principal`. Sending `grantee` would get a 400.
  it("choosing a custom role for a person assigns it to them as the principal", () => {
    S.custom = [{ id: "r1", name: "Reviewer", capabilities: ["view", "comment"] }];
    share();
    pick(openMenu($("grant-permission")!, "grant-permission").get("role:r1")!);
    expect(calls[0]).toBe(`assignRole(${JSON.stringify({ roleId: "r1", resourceType: "page", resourceId: "p1", principal: "user:bob" })})`);
  });

  it("a failed add removes nothing", () => {
    failing.add("grant");
    share();
    pick(openMenu($("grant-permission")!, "grant-permission").get("builtin:edit")!);
    expect(calls).toEqual([`grant(${JSON.stringify({ grantee: "user:bob", relation: "edit" })})`]);
    expect(toasts).toEqual(["err:toast.actionFailed"]);
  });

  it("Remove in the permission menu revokes every grant on the row", () => {
    S.grants = ok([{ grantee: "user:bob", relation: "view", displayName: "Bob" }, { grantee: "user:bob", relation: "edit", displayName: "Bob" }]);
    share();
    act(() => { realClick($("grant-permission")!); });
    const remove = $("grant-remove")!;
    expect(remove.getAttribute("role"), "an action, not a choice").toBe("menuitem");
    act(() => { realClick(remove); });
    expect(calls).toEqual([
      `revoke(${JSON.stringify({ grantee: "user:bob", relation: "edit" })})`,
      `revoke(${JSON.stringify({ grantee: "user:bob", relation: "view" })})`,
    ]);
  });

  it("your own row is marked and has no menu", () => {
    S.grants = ok([{ grantee: "user:me", relation: "manage", displayName: "Me" }, { grantee: "user:bob", relation: "view", displayName: "Bob" }]);
    share();
    const mine = $$("grant-item").find((r) => r.dataset.principal === "user:me")!;
    expect(mine.textContent).toContain("shareAccess.you");
    expect(mine.querySelector('[data-testid="grant-permission"]')).toBeNull();
    expect(mine.querySelector('[data-testid="grant-permission-self"]')!.textContent).toBe("roleNames.manager");
    expect($$("grant-permission"), "the other row still has its menu").toHaveLength(1);
  });

  it("inherited rows are read-only and point at the space's member settings", () => {
    share();
    const rows = $$("inherited-item");
    expect(rows).toHaveLength(1);
    // the one page-level action on a person who has access through the space
    expect(Array.from(rows[0]!.querySelectorAll("button")).map((b) => b.getAttribute("data-testid")), "inherited access is not changed from the page")
      .toEqual(["inherited-remove-from-page"]);
    expect(rows[0]!.querySelector('[data-testid="grant-permission"]')).toBeNull();
    expect(rows[0]!.querySelector('[data-testid="inherited-role"]')!.textContent).toBe("roleNames.editor");
    expect($("inherited-settings-link")!.getAttribute("href")).toBe("/spaces/s1/settings/members");
  });

  it("a private page says space access is not inherited", () => {
    S.private = ok(true);
    share();
    expect($("inherited-state")!.textContent).toBe("shareAccess.notInherited");
    expect($$("inherited-item")).toHaveLength(0);
  });

  it("an unknown private state makes no inheritance claim at all", () => {
    S.private = failed();
    share();
    expect($("inherited-access")).toBeNull();
  });

  it("a non-space-manager sees the summary and a pointer, no settings link", () => {
    S.space = { id: "s1", name: "Docs", capability: "edit" };
    share();
    expect($("inherited-summary")).not.toBeNull();
    expect($("inherited-roster-hint")).not.toBeNull();
    expect($("inherited-failed")).toBeNull();
    expect($("inherited-settings-link")).toBeNull();
  });

  it("a failed roster read is a failure, not an empty roster", () => {
    S.spaceAccess = failed();
    share();
    expect($("inherited-failed")).not.toBeNull();
  });

  it("restrictions are counted in the people list and open their own dialog", () => {
    S.restrictions = ok([{ principal: "user:x", displayName: "X" }]);
    const opened: string[] = [];
    share({ onOpenRestrictions: () => opened.push("restrict") });
    expect($("people-restricted-note")!.textContent).toContain('shareAccess.restrictedNote:{"count":1}');
    act(() => { $("people-restricted-open")!.click(); });
    expect(opened).toEqual(["restrict"]);
  });

  it("a failed restriction read is reported, not shown as none", () => {
    S.restrictions = failed();
    share();
    expect($("people-restricted-failed")).not.toBeNull();
  });
});

describe("general access is one choice whose state is never guessed", () => {
  it("reads the four states back from the reads", () => {
    share();
    expect(general().dataset.value).toBe("space");
    S.private = ok(true); rerender();
    expect(general().dataset.value).toBe("invited");
    S.private = ok(false); S.links = ok([{ id: "L1", capability: "view", expiresAt: null }]); rerender();
    expect(general().dataset.value).toBe("link");
    S.public = ok({ public: true, effectivePublic: true }); rerender();
    expect(general().dataset.value).toBe("web");
    expect(($("public-url") as HTMLInputElement).value).toBe(`${location.origin}/pub/p1`);
  });

  it("a page closed by one above it reads as invited, says why, and offers neither the space nor the web", () => {
    S.page = { ...S.page, privateInherited: true };
    share();
    expect(general().dataset.value).toBe("invited");
    expect($("general-access-closed-above")).not.toBeNull();
    expect($("inherited-state")!.textContent).toBe("shareAccess.notInherited");
    const items = openMenu(general(), "general-access");
    expect([...items].filter(([, el]) => disabled(el)).map(([v]) => v)).toEqual(["space", "web"]);
    // A guest link is the page's own, and there is no marker here to lift.
    pick(items.get("link")!);
    expect(calls).toEqual([]);
    expect(general().dataset.value).toBe("link");
  });

  it("shows an icon and explanation for each choice, with the current one's line below", () => {
    share();
    expect($("general-access-hint")!.textContent).toBe("shareAccess.accessSpaceHint");
    const items = openMenu(general(), "general-access");
    expect([...items.keys()]).toEqual(["invited", "space", "link", "web"]);
    for (const [v, el] of items) {
      expect(el.querySelector("svg"), `${v}: an icon`).not.toBeNull();
      expect(el.textContent, `${v}: a line under the label`).toMatch(/Hint$/);
    }
    expect(items.get("space")!.getAttribute("aria-checked")).toBe("true");
  });

  it("the public URL is on the tenant's canonical origin", () => {
    S.public = ok({ public: true, effectivePublic: true });
    canonicalOrigin = "https://wiki.acme.example";
    share();
    expect(($("public-url") as HTMLInputElement).value).toBe("https://wiki.acme.example/pub/p1");
  });

  it("a failed private, public or link read closes the choice, with a retry", () => {
    for (const arrange of [() => { S.private = failed(); }, () => { S.public = failed(); }, () => { S.links = failed(); }]) {
      S.private = ok(false); S.public = ok({ public: false, effectivePublic: false }); S.links = ok([]);
      arrange();
      share();
      expect((general() as HTMLButtonElement).disabled).toBe(true);
      expect($("general-access-retry")).not.toBeNull();
      act(() => root.unmount());
    }
  });

  it("closes 'web' with the reason and an admin link when public is off", () => {
    S.surfaceOn = false;
    share();
    const web = openMenu(general(), "general-access").get("web");
    expect(web, "'web' is still in the menu").toBeDefined();
    expect(disabled(web!)).toBe(true);
    expect(web!.textContent).toContain("shareAccess.generalWebSurfaceOff");
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect($("general-access-surface-off")!.textContent).toContain("shareAccess.surfaceOff");
    expect($("general-access-surface-link")!.getAttribute("href")).toBe("/admin/public");
  });

  it("closes 'web' with 'ask an admin' for a non-admin when public is off", () => {
    isAdmin = false;
    S.surfaceOn = false;
    share();
    const web = openMenu(general(), "general-access").get("web");
    expect(web).toBeDefined();
    expect(disabled(web!)).toBe(true);
    expect(web!.textContent).toContain("shareAccess.generalWebSurfaceOff");
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect($("general-access-surface-off")!.textContent).toBe("shareAccess.surfaceOffAskAdmin");
    expect($("general-access-surface-link"), "no admin link for someone who cannot use it").toBeNull();
  });

  it("opens 'web' for a non-admin when public is on", () => {
    isAdmin = false;
    share();
    const web = openMenu(general(), "general-access").get("web");
    expect(disabled(web!)).toBe(false);
    expect($("general-access-surface-unknown")).toBeNull();
  });

  it("a switch read that failed closes 'web' as unknown, not as off", () => {
    S.surfaceRead = "failed";
    share();
    const web = openMenu(general(), "general-access").get("web");
    expect(disabled(web!)).toBe(true);
    expect(web!.textContent).toContain("shareAccess.generalWebUnknown");
  });

  it("while the tenant switch is still loading, nothing is claimed or offered", () => {
    S.surfaceRead = "loading";
    share();
    expect((general() as HTMLButtonElement).disabled).toBe(true);
    expect($("general-access-hint")!.textContent).toBe("common.loading");
  });

  it("a non-admin sees a public page as public, held with the reason", () => {
    S.surfaceRead = "failed";
    S.public = ok({ public: true, effectivePublic: true });
    share();
    expect(general().dataset.value).toBe("web");
    expect((general() as HTMLButtonElement).disabled).toBe(true);
    expect($("general-access-surface-unknown")!.textContent).toBe("shareAccess.surfaceUnknownPublic");
    expect($("public-url-row")).not.toBeNull();
  });

  it("an unpublished or unknown page cannot be put on the web", () => {
    S.published = ok({ publishedAt: null });
    share();
    let web = openMenu(general(), "general-access").get("web")!;
    expect(disabled(web)).toBe(true);
    expect(web.textContent).toContain("shareAccess.generalPublicDraft");
    act(() => root.unmount());
    S.published = failed();
    share();
    web = openMenu(general(), "general-access").get("web")!;
    expect(disabled(web), "a publish check that never answered stays closed").toBe(true);
    expect(web.textContent).toContain("permissions.publicPublishCheckFailed");
  });

  it("'only people invited' confirms first, and only the confirm makes it private", () => {
    share();
    pick(openMenu(general(), "general-access").get("invited")!);
    expect(calls, "nothing changes before the confirm").toEqual([]);
    act(() => { $("private-confirm")!.click(); });
    expect(calls).toEqual(["setPrivate(true)"]);
  });

  it("clears private first when going invited → web and reports a failed second call", () => {
    S.private = ok(true);
    failing.add("setPublic");
    share();
    pick(openMenu(general(), "general-access").get("web")!);
    expect(calls).toEqual(["setPrivate(false)", "setPublic(true)"]);
    expect(toasts).toEqual(["err:shareAccess.privateLiftedPublicFailed"]);
  });

  it("invited → space members lifts private only", () => {
    S.private = ok(true);
    share();
    pick(openMenu(general(), "general-access").get("space")!);
    expect(calls).toEqual(["setPrivate(false)"]);
  });

  it("web → space members withdraws the public grant only when there are no links", () => {
    S.public = ok({ public: true, effectivePublic: true });
    share();
    pick(openMenu(general(), "general-access").get("space")!);
    expect(calls).toEqual(["setPublic(false)"]);
  });

  it("'anyone with the link' shows settings before creating the link", () => {
    share();
    expect($("create-link"), "no link form while the answer is 'space members'").toBeNull();
    pick(openMenu(general(), "general-access").get("link")!);
    expect(calls, "choosing it creates nothing yet").toEqual([]);
    expect(general().dataset.value).toBe("link");
    expect($("share-capability")).not.toBeNull();
    expect($("share-expiry")).not.toBeNull();
    act(() => { $("create-link")!.click(); });
    expect(calls).toEqual([`createLink(${JSON.stringify({ resource: { type: "page", id: "p1" }, capability: "view", expiresInSeconds: null, password: null })})`]);
  });

  // Past or too-far dates are rejected before the request, and the server gets an absolute `expiresAt`.
  describe("a custom expiry date", () => {
    const choose = () => {
      share();
      pick(openMenu(general(), "general-access").get("link")!);
      act(() => { realClick($("share-expiry")!); });
      act(() => { realClick($("share-expiry-custom")!); });
    };
    const local = (ms: number) => {
      const d = new Date(ms);
      const p = (n: number) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
    };

    it("shows a date field only for the custom choice", () => {
      share();
      pick(openMenu(general(), "general-access").get("link")!);
      expect($("share-expiry-date")).toBeNull();
      act(() => { realClick($("share-expiry")!); });
      act(() => { realClick($("share-expiry-custom")!); });
      expect($("share-expiry-date")).not.toBeNull();
    });

    it("sends the chosen instant as expiresAt", () => {
      choose();
      const at = Date.now() + 5 * 86_400_000;
      typeInto($("share-expiry-date") as HTMLInputElement, local(at));
      act(() => { $("create-link")!.click(); });
      expect(calls).toHaveLength(1);
      const sent = JSON.parse(calls[0]!.slice("createLink(".length, -1)) as { expiresInSeconds: number | null; expiresAt: string };
      expect(sent.expiresInSeconds).toBeNull();
      expect(Math.abs(Date.parse(sent.expiresAt) - at)).toBeLessThan(60_000);
    });

    it("says why and sends nothing for an empty, past or too-far date", () => {
      choose();
      act(() => { $("create-link")!.click(); });
      typeInto($("share-expiry-date") as HTMLInputElement, local(Date.now() - 3_600_000));
      act(() => { $("create-link")!.click(); });
      typeInto($("share-expiry-date") as HTMLInputElement, local(Date.now() + 400 * 86_400_000));
      act(() => { $("create-link")!.click(); });
      expect(toasts).toEqual(["err:errors.shareExpiryInvalid", "err:errors.shareExpiryPast", "err:errors.shareExpiryTooFar"]);
      expect(calls).toEqual([]);
    });
  });

  it("link to space members confirms, then revokes every link", () => {
    S.links = ok([{ id: "L1", capability: "view", expiresAt: null }, { id: "L2", capability: "edit", expiresAt: null }]);
    share();
    pick(openMenu(general(), "general-access").get("space")!);
    expect(calls, "nothing is revoked before the confirm").toEqual([]);
    act(() => { $("links-off-confirm")!.click(); });
    expect(calls).toEqual([
      `revokeLink(${JSON.stringify({ id: "L1", resource: { type: "page", id: "p1" } })})`,
      `revokeLink(${JSON.stringify({ id: "L2", resource: { type: "page", id: "p1" } })})`,
    ]);
  });

  it("invited → link lifts private, then shows the link settings", () => {
    S.private = ok(true);
    share();
    pick(openMenu(general(), "general-access").get("link")!);
    expect(calls).toEqual(["setPrivate(false)"]);
  });

  it("a live link is never out of sight, whatever the choice says", () => {
    S.public = ok({ public: true, effectivePublic: true });
    S.links = ok([{ id: "L1", capability: "edit", expiresAt: null }]);
    share();
    expect(general().dataset.value).toBe("web");
    expect($$("link-item")).toHaveLength(1);
  });

  it("public through the space is said", () => {
    S.public = ok({ public: false, effectivePublic: true });
    share();
    expect($("public-via-space")).not.toBeNull();
  });

  it("a frozen page names its freeze and offers the freeze setting", () => {
    S.page = { ...S.page, frozen: "guests" };
    const opened: string[] = [];
    share({ onOpenFreeze: () => opened.push("freeze") });
    expect($("general-access-frozen")).not.toBeNull();
    act(() => { $("general-access-frozen-open")!.click(); });
    expect(opened).toEqual(["freeze"]);
  });
});

describe("guest link options and comment settings", () => {
  it("the password sits behind 'more options' with a real label, and is sent with the new link", () => {
    S.links = ok([{ id: "L1", capability: "view", expiresAt: null }]);
    share();
    expect($("share-password"), "hidden until asked for").toBeNull();
    act(() => { $("share-link-options-toggle")!.click(); });
    const input = $("share-password") as HTMLInputElement;
    expect(input.getAttribute("placeholder"), "the label is not a placeholder").toBeNull();
    expect(document.body.querySelector(`label[for="${input.id}"]`)?.textContent).toBe("shareDialog.password");
    typeInto(input, "s3cret");
    act(() => { $("create-link")!.click(); });
    expect(calls).toEqual([`createLink(${JSON.stringify({ resource: { type: "page", id: "p1" }, capability: "view", expiresInSeconds: null, password: "s3cret" })})`]);
  });

  it("the comment settings are collapsed, and initialSection='comments' opens them", () => {
    share();
    expect($("page-comment-audience")).toBeNull();
    act(() => root.unmount());
    share({ initialSection: "comments" });
    expect($("page-comment-audience")).not.toBeNull();
  });
});

describe("collapseInherited / runSteps / generalAccessOf", () => {
  it("collapseInherited splits by who has a direct row, keeping every space role", async () => {
    const { collapseInherited } = await import("./ShareAccessSections");
    const roster = [
      { grantee: "user:a", capability: "view" },
      { grantee: "user:b", capability: "edit" },
      { grantee: "user:b", capability: "comment" },
    ];
    const { inheritedOnly, alsoFromSpace } = collapseInherited(roster, ["user:b"]);
    expect(inheritedOnly.map((g) => g.grantee)).toEqual(["user:a"]);
    expect(alsoFromSpace.get("user:b")!.map((g) => g.capability)).toEqual(["edit", "comment"]);
  });

  it("runSteps stops at the first failure and names its index", async () => {
    const { runSteps } = await import("./ShareAccessSections");
    const ran: number[] = [];
    let failedAt = -1;
    runSteps([
      (next) => { ran.push(0); next(); },
      (_n, fail) => { ran.push(1); fail(new Error("x")); },
      (next) => { ran.push(2); next(); },
    ], () => { throw new Error("must not finish"); }, (_e, i) => { failedAt = i; });
    expect(ran).toEqual([0, 1]);
    expect(failedAt).toBe(1);
  });

  it("generalAccessOf ranks public, then private, then a live link", async () => {
    const { generalAccessOf } = await import("./ShareAccessSections");
    expect(generalAccessOf({ isPrivate: false, isPublic: false, linkCount: 0 })).toBe("space");
    expect(generalAccessOf({ isPrivate: false, isPublic: false, linkCount: 2 })).toBe("link");
    expect(generalAccessOf({ isPrivate: true, isPublic: false, linkCount: 2 })).toBe("invited");
    expect(generalAccessOf({ isPrivate: false, isPublic: true, linkCount: 2 })).toBe("web");
  });
});

// Without the spaceEditLink entitlement a space link must not offer "can edit" (the server answers 402).
describe("a space edit link on a plan that does not include it", () => {
  const space = () => render(createElement(ShareDialog, { spaceId: "s1", onClose: () => {} }));
  const capabilityOptions = () => {
    act(() => { realClick($("share-capability")!); });
    return new Map(Array.from(document.body.querySelectorAll<HTMLElement>('[data-testid^="share-capability-"]')).map((el) => [el.dataset.testid!.slice("share-capability-".length), el]));
  };

  it("the edit choice is closed for a space, with the plan as the reason", () => {
    S.entitlements = { branding: false, spaceEditLink: false };
    space();
    const edit = capabilityOptions().get("edit");
    expect(edit, "the choice is still listed").toBeDefined();
    expect(edit!.hasAttribute("data-disabled") || edit!.getAttribute("aria-disabled") === "true").toBe(true);
    expect($("share-edit-plan-note")!.textContent).toBe("shareDialog.spaceEditPlan");
  });

  it("creating a link sends a view link, never the closed edit", () => {
    S.entitlements = { branding: false, spaceEditLink: false };
    space();
    act(() => { realClick($("create-link")!); });
    expect(calls.filter((c) => c.startsWith("createLink"))).toEqual([
      `createLink(${JSON.stringify({ resource: { type: "space", id: "s1" }, capability: "view", expiresInSeconds: null, password: null })})`,
    ]);
  });

  it("a 402 that still comes back is explained by the plan, not as a generic failure", () => {
    S.entitlements = undefined; // the read has not answered: the choice stays open, the server decides
    failing.add("createLink");
    failStatus = 402;
    space();
    const edit = capabilityOptions().get("edit")!;
    act(() => { realClick(edit); });
    act(() => { realClick($("create-link")!); });
    expect(toasts).toEqual(["err:shareDialog.spaceEditPlan"]);
  });

  it("other refusals are explained by their problem code", () => {
    S.entitlements = { branding: false, spaceEditLink: true };
    failing.add("createLink");
    failStatus = 429;
    space();
    act(() => { realClick($("create-link")!); });
    expect(toasts).toEqual(["err:errors.rateLimited"]);
  });

  it("a page link and a plan that includes it are unchanged", () => {
    S.entitlements = { branding: false, spaceEditLink: false };
    S.page = { ...S.page, canManage: false };
    share();
    expect(capabilityOptions().get("edit")!.hasAttribute("data-disabled")).toBe(false);
    expect($("share-edit-plan-note")).toBeNull();
    act(() => root.unmount());
    document.body.innerHTML = "";
    host = document.createElement("div");
    document.body.appendChild(host);
    S.entitlements = { branding: true, spaceEditLink: true };
    space();
    expect(capabilityOptions().get("edit")!.hasAttribute("data-disabled")).toBe(false);
    expect($("share-edit-plan-note")).toBeNull();
  });
});

// The footer copies the member URL, which grants nothing, so it is labelled apart from guest links.
describe("the member link says it is the member link", () => {
  it("the footer and its toast say the link is for members only", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } });
    render(createElement(ShareDialog, { spaceId: "s1", onClose: () => {} }));
    const button = $("share-copy-member-link")!;
    expect(button.textContent).toContain("shareAccess.copyMemberLink");
    await act(async () => { button.click(); });
    expect(toasts).toEqual(["ok:toast.memberLinkCopied"]);
  });

  it("a guest link's own copy is unchanged", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } });
    S.links = ok([{ id: "l1", capability: "view", expiresAt: null }]);
    render(createElement(ShareDialog, { spaceId: "s1", onClose: () => {} }));
    await act(async () => { $("copy-link")!.click(); });
    expect(toasts).toEqual(["ok:toast.copied"]);
  });
});
