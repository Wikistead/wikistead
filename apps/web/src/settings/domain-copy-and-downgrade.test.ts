// The DNS challenge host and value are copyable separately (DNS panels take them in different fields),
// and the billing screen names the custom domains a downgrade would release.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const idle = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, reset: vi.fn() };
const DOMAIN_ROWS = [{
  domain: "docs.example.com", status: "pending",
  challengeRecord: "_wikistead-challenge.docs.example.com", challengeValue: "49SohAbc123",
  passkeysStranded: 1,
}];
let domainRows: typeof DOMAIN_ROWS = DOMAIN_ROWS;

vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "t", status: "authed" }) }));
// Interpolates the domain so the test can check it reaches the message.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string, vars?: Record<string, string>) =>
      k === "billing.domainsAtRisk"
        ? `Changing to a plan without custom domains releases ${vars?.domains}. Adding a domain back means proving ownership again.`
        : k,
    i18n: { language: "en" },
  }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../data/queries", () => ({
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useCustomDomainFallbackOrigin: () => ({ data: null }),
  useCustomDomainsComingSoon: () => ({ data: false }),
  useCustomDomains: () => ({ data: domainRows, isPending: false, error: null }),
  useAddCustomDomain: () => idle,
  useVerifyCustomDomain: () => idle,
  useReleaseCustomDomain: () => idle,
  useSecondFactorStance: () => ({ data: { stance: "any" }, isPending: false, error: null }),
  useBillingStatus: () => ({ data: { plan: "team", billingEnabled: true }, isPending: false, error: null }),
  useBillingUsage: () => ({ data: { resources: [] }, isPending: false, error: null }),
  useEntitlements: () => ({ data: { branding: true }, isPending: false, error: null }),
  useCheckout: () => idle,
  usePortal: () => idle,
}));

beforeEach(() => { domainRows = DOMAIN_ROWS });

describe("the DNS challenge is copyable field by field", () => {
  it("renders the host and the value as their own fields, each with its own copy control", async () => {
    const { AdminDomainsTab } = await import("./AdminDomainsTab");
    const html = renderToStaticMarkup(createElement(AdminDomainsTab as never));
    expect(html).toContain("domain-challenge-host");
    expect(html).toContain("domain-challenge-value");
    expect(html).toContain("domain-challenge-host-copy");
    expect(html).toContain("domain-challenge-value-copy");
    expect(html).toContain("_wikistead-challenge.docs.example.com");
    expect(html).toContain("49SohAbc123");
  });

  it("uses the shared copy control", async () => {
    const { CopyButton } = await import("../ui/CopyButton");
    const one = renderToStaticMarkup(createElement(CopyButton as never, { value: "x", testId: "probe" } as never));
    expect(one).toContain("probe");
    const { default: OneTimeSecret } = await import("../ui/OneTimeSecret").then((m) => ({ default: m.OneTimeSecret }));
    const secret = renderToStaticMarkup(createElement(OneTimeSecret as never, { value: "s3cret", testId: "probe2" } as never));
    expect(secret).toContain("probe2-copy");
  });
});

describe("the plan screen names what a downgrade releases", () => {
  it("names the domain, and says ownership has to be proven again", async () => {
    const { AdminBillingTab } = await import("./AdminBillingTab");
    const html = renderToStaticMarkup(createElement(AdminBillingTab as never));
    expect(html).toContain("billing-domains-released");
    expect(html).toContain("docs.example.com");
    expect(html.toLowerCase()).toMatch(/prov|ownership/);
  });

  it("shows no warning when there are no custom domains", async () => {
    domainRows = [];
    vi.resetModules();
    const { AdminBillingTab } = await import("./AdminBillingTab");
    const html = renderToStaticMarkup(createElement(AdminBillingTab as never));
    expect(html).not.toContain("billing-domains-released");
  });
});
