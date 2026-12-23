// A verified custom domain row shows the CNAME target (the deployment's fallback origin) needed for its
// HTTPS certificate. Not shown while pending, on operator-registered domains, or when there is no target.
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CustomDomain } from "../data/queries";

const idle = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, reset: vi.fn() };
let domainRows: CustomDomain[] = [];
let fallbackOrigin: string | null = null;

vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "t", status: "authed" }) }));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../data/queries", () => ({
  useCustomDomainFallbackOrigin: () => ({ data: fallbackOrigin }),
  useCustomDomainsComingSoon: () => ({ data: false }),
  useCustomDomains: () => ({ data: domainRows, isPending: false, error: null }),
  useAddCustomDomain: () => idle,
  useVerifyCustomDomain: () => idle,
  useReleaseCustomDomain: () => idle,
}));

const row = (domain: string, over: Partial<CustomDomain> = {}): CustomDomain => ({
  domain, status: "verified", verifiedAt: "2026-08-01T00:00:00Z",
  challengeRecord: `_wikistead-challenge.${domain}`, challengeValue: "tok", source: "dns", ...over,
});

async function render(rows: CustomDomain[], origin: string | null): Promise<string> {
  domainRows = rows;
  fallbackOrigin = origin;
  vi.resetModules();
  const { AdminDomainsTab } = await import("./AdminDomainsTab");
  return renderToStaticMarkup(createElement(AdminDomainsTab as never));
}
const text = (html: string, testId: string): string | null =>
  new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`).exec(html)?.[1] ?? null;

describe("the CNAME target on a verified domain's row", () => {
  it("shows a copyable CNAME record from the domain to the fallback origin", async () => {
    const html = await render([row("docs.example.com")], "origin.example.net");
    expect(html).toContain('data-testid="domain-cname"');
    expect(text(html, "domain-cname-type")).toBe("adminDomains.cnameType");
    expect(text(html, "domain-cname-host")).toBe("docs.example.com");
    expect(text(html, "domain-cname-value")).toBe("origin.example.net");
    expect(html).toContain('data-testid="domain-cname-host-copy"');
    expect(html).toContain('data-testid="domain-cname-value-copy"');
  });

  it("is absent when the deployment has no target", async () => {
    const html = await render([row("docs.example.com")], null);
    expect(html).not.toContain('data-testid="domain-cname"');
  });

  it("is absent while the domain is pending, which shows the TXT record instead", async () => {
    const html = await render([row("docs.example.com", { status: "pending" })], "origin.example.net");
    expect(html).not.toContain('data-testid="domain-cname"');
    expect(html).toContain('data-testid="domain-challenge"');
  });

  it("is absent on an operator-registered domain", async () => {
    const html = await render([row("gw.example.com", { source: "shell" })], "origin.example.net");
    expect(html).not.toContain('data-testid="domain-cname"');
  });

  it("appears once per verified row, and only on the verified ones", async () => {
    const html = await render([row("a.example.com"), row("b.example.com", { status: "pending" }), row("c.example.com")], "origin.example.net");
    expect(html.match(/data-testid="domain-cname"/g)).toHaveLength(2);
  });

  it("renders the pending TXT record fields", async () => {
    const html = await render([row("docs.example.com", { status: "pending", challengeValue: "tok-xyz" })], null);
    expect(text(html, "domain-challenge-type")).toBe("adminDomains.dnsType");
    expect(text(html, "domain-challenge-host")).toBe("_wikistead-challenge.docs.example.com");
    expect(text(html, "domain-challenge-value")).toBe("tok-xyz");
  });
});
