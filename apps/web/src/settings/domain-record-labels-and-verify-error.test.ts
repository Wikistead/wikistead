// Custom domains: each DNS challenge field has a visible label, and a failed verification gets a
// message specific to its error code. Labels are checked against the real English catalogue.
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

const lookup = (cat: unknown, key: string): string | undefined =>
  key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], cat) as string | undefined;

const idle = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, reset: vi.fn() };

vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "t", status: "authed" }) }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string) => lookup(en, k) ?? k,
    i18n: { language: "en" },
  }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../data/queries", () => ({
  useCustomDomainFallbackOrigin: () => ({ data: null }),
  useCustomDomainsComingSoon: () => ({ data: false }),
  useCustomDomains: () => ({
    data: [{
      domain: "docs.example.com", status: "pending",
      challengeRecord: "_wikistead-challenge.docs.example.com", challengeValue: "49SohAbc123",
      passkeysStranded: 0,
    }],
    isPending: false, error: null,
  }),
  useAddCustomDomain: () => idle,
  useVerifyCustomDomain: () => idle,
  useReleaseCustomDomain: () => idle,
}));

const render = async () => {
  const { AdminDomainsTab } = await import("./AdminDomainsTab");
  return renderToStaticMarkup(createElement(AdminDomainsTab as never));
};

describe("each DNS field says what it is", () => {
  it("names the type, the host and the value in visible text", async () => {
    const html = await render();
    // Match `>Label<` so the label cannot be found inside a record value.
    for (const key of ["adminDomains.dnsTypeLabel", "adminDomains.dnsHostLabel", "adminDomains.dnsValueLabel"]) {
      const label = lookup(en, key);
      expect(label, `${key} missing from en`).toBeTruthy();
      expect(html, `${key} not rendered`).toContain(`>${label}<`);
    }
  });

  it("puts each name with its own field, in reading order", async () => {
    const html = await render();
    const at = (testId: string) => {
      const i = html.indexOf(`data-testid="${testId}"`);
      expect(i, `${testId} is not in the markup`).toBeGreaterThan(-1);
      return i;
    };
    expect(at("domain-challenge-type-label")).toBeLessThan(at("domain-challenge-type"));
    expect(at("domain-challenge-type")).toBeLessThan(at("domain-challenge-host-label"));
    expect(at("domain-challenge-host-label")).toBeLessThan(at("domain-challenge-host"));
    expect(at("domain-challenge-host")).toBeLessThan(at("domain-challenge-host-copy"));
    expect(at("domain-challenge-host-copy")).toBeLessThan(at("domain-challenge-value-label"));
    expect(at("domain-challenge-value-label")).toBeLessThan(at("domain-challenge-value"));
    expect(at("domain-challenge-value")).toBeLessThan(at("domain-challenge-value-copy"));
  });

  it("keeps the labels visible", async () => {
    const html = await render();
    // Screen-reader-only or hover-only labels do not help someone copying values into a DNS panel.
    for (const testId of ["domain-challenge-type-label", "domain-challenge-host-label", "domain-challenge-value-label"]) {
      const at = html.indexOf(`data-testid="${testId}"`);
      const tag = html.slice(html.lastIndexOf("<", at), html.indexOf(">", at) + 1);
      expect(tag, `${testId} is hidden`).not.toMatch(/sr-only|aria-hidden|opacity-0|\bhidden\b/);
    }
  });

  it("stops showing the record once the domain is verified", async () => {
    vi.resetModules();
    vi.doMock("../data/queries", () => ({
      useCustomDomainFallbackOrigin: () => ({ data: null }),
      useCustomDomainsComingSoon: () => ({ data: false }),
      useCustomDomains: () => ({
        data: [{ domain: "docs.example.com", status: "verified", challengeRecord: "_wikistead-challenge.docs.example.com", challengeValue: "49SohAbc123" }],
        isPending: false, error: null,
      }),
      useAddCustomDomain: () => idle, useVerifyCustomDomain: () => idle, useReleaseCustomDomain: () => idle,
    }));
    const html = await render();
    expect(html).not.toContain("domain-challenge");
    expect(html).toContain(lookup(en, "adminDomains.verified")!);
    vi.doUnmock("../data/queries");
    vi.resetModules();
  });
});

describe("verification errors", () => {
  it("gives not_verified its own sentence instead of the generic failure", async () => {
    const { verifyErrorCopyKey } = await import("./AdminDomainsTab");
    const key = verifyErrorCopyKey("not_verified");
    expect(key).not.toBe("toast.actionFailed");
    expect(lookup(en, key), `${key} missing from en`).toBeTruthy();
    expect(lookup(ja, key), `${key} missing from ja`).toBeTruthy();
  });

  it("names the TXT record and suggests waiting, in both locales", async () => {
    const { verifyErrorCopyKey } = await import("./AdminDomainsTab");
    const key = verifyErrorCopyKey("not_verified");
    // DNS propagation delay is the usual cause.
    expect(lookup(en, key)!).toContain("TXT");
    expect(lookup(en, key)!.toLowerCase()).toMatch(/wait|minute|spread|propagat/);
    expect(lookup(ja, key)!).toContain("TXT");
    expect(lookup(ja, key)!).toMatch(/待|分/);
  });

  it("maps passkey refusals to their own copy and unknown codes to the generic one", async () => {
    const { verifyErrorCopyKey } = await import("./AdminDomainsTab");
    expect(verifyErrorCopyKey("passkey_stance_blocks_move")).toBe("adminDomains.stanceBlocked");
    expect(verifyErrorCopyKey("passkeys_would_be_lost")).toBe("adminDomains.passkeyRetry");
    expect(verifyErrorCopyKey("something_new")).toBe("toast.actionFailed");
    expect(verifyErrorCopyKey(undefined)).toBe("toast.actionFailed");
  });
});
