// @vitest-environment happy-dom
// Verifying a custom domain signs every member out, and the server returns 409 sessions_would_be_lost
// unless the request acknowledges it. The tab asks for confirmation on every verify, not only when
// passkeys would be stranded.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import en from "../i18n/locales/en.json";

const lookup = (cat: unknown, key: string): string | undefined =>
  key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], cat) as string | undefined;

const verifyMutate = vi.fn();
const idle = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, reset: vi.fn() };

vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "t", status: "authed" }) }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => lookup(en, k) ?? k, i18n: { language: "en" } }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../data/queries", () => ({
  useCustomDomainFallbackOrigin: () => ({ data: null }),
  useCustomDomainsComingSoon: () => ({ data: false }),
  useCustomDomains: () => ({
    data: [{ domain: "docs.example.com", status: "pending", challengeRecord: "_c.docs.example.com", challengeValue: "v", passkeysStranded: 0 }],
    isPending: false, error: null,
  }),
  useAddCustomDomain: () => idle,
  useVerifyCustomDomain: () => ({ ...idle, mutate: verifyMutate }),
  useReleaseCustomDomain: () => idle,
}));

let host: HTMLDivElement;
let root: Root;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  verifyMutate.mockReset();
});

describe("domain verification confirmation", () => {
  it("confirms sign-out before verifying and sends the acknowledgement", async () => {
    const { AdminDomainsTab } = await import("./AdminDomainsTab");
    host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => { root = createRoot(host); root.render(createElement(AdminDomainsTab)); });

    const verify = host.querySelector('[data-testid="domain-verify"]') as HTMLButtonElement;
    await act(async () => { verify.click(); });
    expect(verifyMutate, "verify not sent before confirmation").not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(lookup(en, "adminDomains.sessionsBody"));

    const confirm = document.querySelector('[data-testid="domain-verify-confirm"]') as HTMLButtonElement;
    await act(async () => { confirm.click(); });
    expect(verifyMutate).toHaveBeenCalledTimes(1);
    expect(verifyMutate.mock.calls[0]![0]).toEqual({ domain: "docs.example.com", acknowledgePasskeyLoss: true });
  });

  it("has its own message for sessions_would_be_lost", async () => {
    const { verifyErrorCopyKey } = await import("./AdminDomainsTab");
    expect(verifyErrorCopyKey("sessions_would_be_lost")).toBe("adminDomains.sessionsBody");
  });
});
