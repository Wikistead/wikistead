// @vitest-environment happy-dom
// `connectionEffective === false` shows a dim inactive label next to the connection name. It is not
// shown for an effective connection or alongside the fallback for a deleted one.
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const links = {
  active: { linkId: "l1", connectionId: "c1", connectionName: { kind: "oidc", label: "Acme", brand: null }, linkedAt: "2026-01-01T00:00:00Z", connectionEffective: true },
  inactive: { linkId: "l2", connectionId: "c2", connectionName: { kind: "oidc", label: "Old Co", brand: null }, linkedAt: "2026-01-01T00:00:00Z", connectionEffective: false },
  gone: { linkId: "l3", connectionId: "c3", connectionName: null, linkedAt: "2026-01-01T00:00:00Z", connectionEffective: false },
};

let queryResult: { data: { primaryIdentitySource: string; links: (typeof links)[keyof typeof links][] } | undefined; isLoading: boolean; isError: boolean };
vi.mock("../data/queries", () => ({
  useMemberIdentityLinks: () => queryResult,
  // Used by the unlink flow, which these tests do not exercise.
  useAdminUnlinkMemberIdentity: () => ({ mutate: () => {}, isPending: false }),
  // the connection name interpolates the product name
  useBranding: () => ({ data: undefined }),
}));

const { MemberIdentityLinksSection } = await import("./MemberIdentityLinksSection");

async function render(linkRows: (typeof links)[keyof typeof links][]) {
  queryResult = { data: { primaryIdentitySource: "oidc", links: linkRows }, isLoading: false, isError: false };
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => { root.render(createElement(MemberIdentityLinksSection, { sub: "s1", name: "Test Member" })); });
  return { container, root };
}

describe("Inactive identity link label", () => {
  it("is hidden for an effective connection", async () => {
    const { container, root } = await render([links.active]);
    expect(container.querySelector('[data-testid="member-identity-link-inactive"]')).toBeNull();
    act(() => root.unmount());
  });

  it("is shown for an ineffective connection", async () => {
    const { container, root } = await render([links.inactive]);
    const label = container.querySelector('[data-testid="member-identity-link-inactive"]');
    expect(label, "inactive label shown").not.toBeNull();
    expect(label!.textContent).toBe("members.identityLinkInactive");
    act(() => root.unmount());
  });

  it("is hidden for a deleted connection, which shows its own fallback", async () => {
    const { container, root } = await render([links.gone]);
    expect(container.querySelector('[data-testid="member-identity-link-inactive"]'), "no inactive label").toBeNull();
    expect(container.textContent).toContain("members.identitiesConnectionGone");
    act(() => root.unmount());
  });
});
