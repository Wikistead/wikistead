// Operator-registered custom domains (source='shell') are badged and their release control is disabled,
// with the explanation in a `data-tip` tooltip (no native `title`). Ordinary rows are unaffected.
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CustomDomain } from "../data/queries";

const idle = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, reset: vi.fn() };
let domainRows: CustomDomain[] = [];

vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "t", status: "authed" }) }));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../data/queries", () => ({
  useCustomDomainFallbackOrigin: () => ({ data: null }),
  useCustomDomainsComingSoon: () => ({ data: false }),
  useCustomDomains: () => ({ data: domainRows, isPending: false, error: null }),
  useAddCustomDomain: () => idle,
  useVerifyCustomDomain: () => idle,
  useReleaseCustomDomain: () => idle,
}));

const SHELL_ROW: CustomDomain = {
  domain: "gw.example.com", status: "verified", verifiedAt: "2026-08-01T00:00:00Z",
  challengeRecord: "_wikistead-challenge.gw.example.com", challengeValue: "abc123",
  source: "shell",
};
const DNS_ROW: CustomDomain = {
  domain: "docs.example.com", status: "verified", verifiedAt: "2026-08-01T00:00:00Z",
  challengeRecord: "_wikistead-challenge.docs.example.com", challengeValue: "def456",
  source: "dns",
};

// Extract the button tag so assertions do not depend on attribute order.
function releaseButtonTag(html: string): string {
  const match = html.match(/<button\b[^>]*data-testid="domain-release"[^>]*>/);
  if (!match) throw new Error("domain-release button not found in the rendered markup");
  return match[0];
}

// Match the attribute form `disabled=""`, since the class string also contains `disabled:` variants.
const isDisabledTag = (tag: string): boolean => /\sdisabled=""/.test(tag);

describe("the operator-managed row shows its origin and cannot be released here", () => {
  it("badges a shell row and disables its release control", async () => {
    domainRows = [SHELL_ROW];
    vi.resetModules();
    const { AdminDomainsTab } = await import("./AdminDomainsTab");
    const html = renderToStaticMarkup(createElement(AdminDomainsTab as never));
    expect(html).toContain('data-testid="domain-operator"');
    expect(isDisabledTag(releaseButtonTag(html))).toBe(true);
  });

  it("does not badge, or disable, an ordinary dns row", async () => {
    domainRows = [DNS_ROW];
    vi.resetModules();
    const { AdminDomainsTab } = await import("./AdminDomainsTab");
    const html = renderToStaticMarkup(createElement(AdminDomainsTab as never));
    expect(html).not.toContain('data-testid="domain-operator"');
    expect(isDisabledTag(releaseButtonTag(html))).toBe(false);
  });

  it("carries the recovery tooltip through data-tip, not a native title", async () => {
    domainRows = [SHELL_ROW];
    vi.resetModules();
    const { AdminDomainsTab } = await import("./AdminDomainsTab");
    const html = renderToStaticMarkup(createElement(AdminDomainsTab as never));
    // The mocked `t` returns the key itself.
    expect(html).toContain('data-tip="adminDomains.releaseOperator"');
    expect(releaseButtonTag(html)).not.toMatch(/\stitle=/);
  });

  it("carries no tip on an ordinary dns row (nothing to explain)", async () => {
    domainRows = [DNS_ROW];
    vi.resetModules();
    const { AdminDomainsTab } = await import("./AdminDomainsTab");
    const html = renderToStaticMarkup(createElement(AdminDomainsTab as never));
    expect(html).not.toContain("data-tip=");
  });
});
