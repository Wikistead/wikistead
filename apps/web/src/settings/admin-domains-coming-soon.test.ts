// While custom domains are coming soon, the tab shows a notice where the
// add form was, hides Verify, and still lists the rows that already exist.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const idle = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, reset: vi.fn() };
let comingSoon = true;
const ROWS = [{
  domain: "docs.example.com", status: "pending",
  challengeRecord: "_wikistead-challenge.docs.example.com", challengeValue: "abc123", source: "dns",
}];

vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "t", status: "authed" }) }));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../data/queries", () => ({
  useCustomDomainFallbackOrigin: () => ({ data: null }),
  useCustomDomainsComingSoon: () => ({ data: comingSoon }),
  useCustomDomains: () => ({ data: ROWS, isPending: false, error: null }),
  useAddCustomDomain: () => idle,
  useVerifyCustomDomain: () => idle,
  useReleaseCustomDomain: () => idle,
}));

beforeEach(() => { comingSoon = true; });

describe("the custom-domains tab while the feature is coming soon", () => {
  it("shows the notice, no add form, no verify button, and keeps the existing row", async () => {
    const { AdminDomainsTab } = await import("./AdminDomainsTab");
    const html = renderToStaticMarkup(createElement(AdminDomainsTab as never));
    expect(html).toContain('data-testid="domains-coming-soon"');
    expect(html).toContain("adminDomains.comingSoonTitle");
    expect(html).not.toContain('data-testid="domain-input"');
    expect(html).not.toContain('data-testid="domain-add"');
    expect(html).not.toContain('data-testid="domain-verify"');
    expect(html).toContain("docs.example.com");
    expect(html).toContain('data-testid="domain-release"');
  });

  it("is the normal form when the server does not say coming soon", async () => {
    comingSoon = false;
    const { AdminDomainsTab } = await import("./AdminDomainsTab");
    const html = renderToStaticMarkup(createElement(AdminDomainsTab as never));
    expect(html).not.toContain('data-testid="domains-coming-soon"');
    expect(html).toContain('data-testid="domain-input"');
    expect(html).toContain('data-testid="domain-verify"');
  });
});
