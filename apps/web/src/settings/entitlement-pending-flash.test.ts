// Entitlement-gated admin surfaces render none of the subscriber-only controls while the entitlement
// request is still pending, and do render them once it succeeds.
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// What react-query reports before the first response.
const PENDING = { data: undefined, error: null, isPending: true, isLoading: true } as const;
const idle = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, reset: vi.fn() };

vi.mock("../data/queries", () => ({
  useScimTokens: () => PENDING,
  useCreateScimToken: () => idle,
  useRevokeScimToken: () => idle,
  useCustomDomainFallbackOrigin: () => ({ data: null }),
  useCustomDomainsComingSoon: () => ({ data: false }),
  useCustomDomains: () => PENDING,
  useAddCustomDomain: () => idle,
  useVerifyCustomDomain: () => idle,
  useReleaseCustomDomain: () => idle,
  useAuditLog: () => PENDING,
  useAuditVerify: () => idle,
  useTenantSaml: () => PENDING,
  useUpdateTenantSaml: () => idle,
  useSecondFactorStance: () => PENDING,
}));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ sub: "u1", role: "admin", tenant: { plan: "team" } }) }));
// The access-transparency panel calls useQuery directly.
vi.mock("@tanstack/react-query", () => ({ useQuery: () => PENDING, useMutation: () => idle, useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));

const { AdminScimTab } = await import("./AdminScimTab");
const { AdminDomainsTab } = await import("./AdminDomainsTab");
const { AdminAuditTab } = await import("./AdminAuditTab");

// Each surface and the testids of controls only a subscriber should see.
const SURFACES: { name: string; component: unknown; subscriberOnly: string[] }[] = [
  { name: "SCIM", component: AdminScimTab, subscriberOnly: ["scim-token-name", "scim-token-create"] },
  { name: "custom domains", component: AdminDomainsTab, subscriberOnly: ["domain-input", "domain-add"] },
  { name: "audit log", component: AdminAuditTab, subscriberOnly: ["audit-verify"] },
];

describe("no subscriber view while the entitlement is still unknown", () => {
  for (const s of SURFACES) {
    it(`renders none of the subscriber's controls while ${s.name} is pending`, () => {
      const html = renderToStaticMarkup(createElement(s.component as never));
      for (const testid of s.subscriberOnly) {
        expect(html, `${s.name} drew ${testid} before knowing whether the workspace is entitled`).not.toContain(testid);
      }
    });
  }

  it("renders the subscriber controls once the entitlement request succeeds", async () => {
    vi.resetModules();
    const ok = { data: [], error: null, isPending: false, isLoading: false };
    vi.doMock("../data/queries", () => ({
      useScimTokens: () => ok,
      useCreateScimToken: () => idle,
      useRevokeScimToken: () => idle,
      useCustomDomainFallbackOrigin: () => ({ data: null }),
      useCustomDomainsComingSoon: () => ({ data: false }),
      useCustomDomains: () => ok,
      useAddCustomDomain: () => idle,
      useVerifyCustomDomain: () => idle,
      useReleaseCustomDomain: () => idle,
      useAuditLog: () => ok,
      useAuditVerify: () => idle,
      useTenantSaml: () => ok,
      useUpdateTenantSaml: () => idle,
      useSecondFactorStance: () => ok,
    }));
    vi.doMock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en" } }) }));
    vi.doMock("../session/SessionProvider", () => ({ useSession: () => ({ sub: "u1", role: "admin", tenant: { plan: "team" } }) }));
    vi.doMock("@tanstack/react-query", () => ({ useQuery: () => ok, useMutation: () => idle, useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));
    const live = {
      SCIM: (await import("./AdminScimTab")).AdminScimTab,
      "custom domains": (await import("./AdminDomainsTab")).AdminDomainsTab,
      "audit log": (await import("./AdminAuditTab")).AdminAuditTab,
    } as Record<string, unknown>;
    const { MemoryRouter } = await import("react-router-dom");
    for (const s of SURFACES) {
      // The SCIM token row uses the router for its unsaved-changes prompt.
      const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(live[s.name] as never)));
      for (const testid of s.subscriberOnly) {
        expect(html, `${s.name}: ${testid} is not rendered`).toContain(testid);
      }
    }
  });
});
