// @vitest-environment happy-dom
// On a plan without SAML SSO, pressing the locked SAML row keeps it on screen. TanStack Query v5 puts
// an errored query back into `pending` on refetch, which could hide the row and loop. The fetch count
// is capped so a loop cannot exhaust memory.
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { fetches } = vi.hoisted(() => ({ fetches: { n: 0 } }));
vi.mock("../data/signInTestApi", () => ({ useStartSignInTest: () => ({ mutate: () => {}, isPending: false }), useSignInTestRefresh: () => {} }));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok" }) }));
vi.mock("../ui/MemberSearchInput", () => ({ MemberSearchInput: () => null }));
vi.mock("../app/product-name", () => ({ useProductName: () => "W", SIGN_IN_RECOVERY_GUIDE: "x" }));
vi.mock("../data/apiClient", async (orig) => {
  const m = await orig<typeof import("../data/apiClient")>();
  return { ...m, apiFetch: vi.fn(async (path: string) => {
    if (path === "/admin/saml") { fetches.n++; if (fetches.n > 20) return new Promise(() => {}); throw m.apiErrorFrom(403, path, { code: "saml_not_entitled", upgrade: true, message: "x" }); }
    return null;
  }) };
});
const noopMutation = () => ({ mutate: vi.fn(), isPending: false });
const noQuery = () => ({ data: undefined });
vi.mock("../data/queries", async (orig) => {
  const m = await orig<typeof import("../data/queries")>();
  return { ...m,
    useAdminConnections: () => ({ data: [], isLoading: false }),
    useCreateConnection: noopMutation, useUpdateConnection: noopMutation, useDeleteConnection: noopMutation, useReorderConnections: noopMutation,
    useLoginMethods: noQuery, useUpdatePlatformLogin: noopMutation, useUpdateLocalLogin: noopMutation,
    useUpdateTenantSaml: noopMutation, useImportSamlMetadata: noopMutation,
    useTestTenantOidc: noopMutation, useUpdateSsoRequired: noopMutation, useUpdateSecondFactorRequired: noopMutation,
    useUpdateSecondFactorStance: noopMutation, useStanceImpact: noQuery, useSsoExemptions: noQuery,
    useGrantSsoExemption: noopMutation, useRevokeSsoExemption: noopMutation, useTenantMemberCandidates: noQuery,
    useTenantMemberNames: () => new Map<string, string>(), useEntitlements: noQuery,
  };
});
const { AdminSignInMethodsSection } = await import("./AdminSignInMethodsSection");
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

describe("Locked SAML row", () => {
  it("stays visible when pressed and does not refetch in a loop", async () => {
    const host = document.createElement("div"); document.body.appendChild(host);
    const qc = new QueryClient();
    const root = createRoot(host);
    act(() => { root.render(createElement(QueryClientProvider, { client: qc }, createElement(AdminSignInMethodsSection))); });
    await tick(); await tick();
    const row = () => host.querySelector('[data-testid="sign-in-method-saml"]');
    expect(row(), "row shown initially").not.toBeNull();
    expect(fetches.n).toBe(1);
    expect(host.querySelector('[data-testid="sign-in-method-saml-upgrade"]'), "upgrade hint on the closed row").not.toBeNull();
    act(() => { (host.querySelector('[data-testid="sign-in-method-saml-edit"]') as HTMLElement).click(); });
    for (let i = 0; i < 5; i++) {
      await tick();
      expect(row(), `row still shown (tick ${i})`).not.toBeNull();
    }
    expect(host.querySelector('[data-testid="saml-upgrade"]'), "upgrade notice shown").not.toBeNull();
    expect(fetches.n, "no extra fetch").toBe(1);
    // A window-focus refetch must not hide the row either.
    await act(async () => { void qc.refetchQueries({ queryKey: ["tenant-saml"] }); });
    expect(row(), "row shown during refetch").not.toBeNull();
    await tick();
    expect(row()).not.toBeNull();
    act(() => root.unmount()); host.remove();
  });
});
