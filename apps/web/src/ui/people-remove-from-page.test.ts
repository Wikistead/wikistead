// @vitest-environment happy-dom
// "Remove from this page" on each person's row in the page's people list. Asserts on the mutation call.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ sub: "me", token: "", canonicalOrigin: null }) }));
vi.mock("./toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const restrictCalls: { principal?: string }[] = [];
let restrictions: { principal: string; displayName: string | null }[] = [];
const ok = (data: unknown) => ({ data, isLoading: false, isError: false, refetch: () => {} });
const mut = () => ({ isPending: false, mutate: () => {} });

vi.mock("../data/queries", () => ({
  usePageAccess: () => ok([]),
  useRoleAssignments: () => ok([]),
  usePageAssignableRoles: () => ok({ custom: [] }),
  useGrantAccess: mut, useRevokeAccess: mut, useUnassignRole: mut, useAssignRole: mut,
  usePageRestrictions: () => ok(restrictions),
  useRestrict: () => ({ isPending: false, mutate: (arg: { principal?: string }) => { restrictCalls.push(arg); } }),
  usePagePrivate: () => ok(false),
  useResolvedSpace: () => ({ name: "Docs", capability: "manage", canManageAccess: true }),
  useSpaceAccess: () => ok([
    { grantee: "user:bob", capability: "edit", displayName: "Bob" },
    { grantee: "user:me", capability: "manage", displayName: "Me" },
    { grantee: "group:ab12#member", capability: "view", groupName: "Writers" },
  ]),
}));

const { PagePeopleSection } = await import("./ShareAccessSections");

let host: HTMLDivElement;
let root: Root;
const render = () => act(() => {
  root = createRoot(host);
  root.render(createElement(MemoryRouter, null, createElement(PagePeopleSection, { pageId: "p1", page: { id: "p1", spaceId: "s1", title: "T", capability: "edit" }, open: true })));
});

beforeEach(() => { restrictCalls.length = 0; restrictions = []; host = document.createElement("div"); document.body.appendChild(host); });
afterEach(() => { act(() => root?.unmount()); host.remove(); });

describe("remove from this page, per row", () => {
  it("offers it on an inherited row and restricts that person's principal", () => {
    render();
    const buttons = host.querySelectorAll<HTMLButtonElement>('[data-testid="inherited-remove-from-page"]');
    expect(buttons.length, "one action: Bob only (not yourself, not a group)").toBe(1);
    act(() => { buttons[0]!.click(); });
    expect(restrictCalls).toEqual([{ principal: "user:bob" }]);
  });

  it("a person already removed from the page no longer reads as someone who can open it", () => {
    restrictions = [{ principal: "user:bob", displayName: "Bob" }];
    render();
    expect(host.querySelectorAll('[data-testid="inherited-item"]').length).toBe(2);
    expect(host.querySelector('[data-testid="inherited-remove-from-page"]')).toBeNull();
    expect(host.querySelector('[data-testid="people-restricted-note"]')).not.toBeNull();
  });
});
