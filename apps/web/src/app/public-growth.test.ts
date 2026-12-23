// The "Powered by" badge and "Copy to my workspace" button on web-published pages.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string, o?: Record<string, string>) => (o?.product ? `${k}:${o.product}` : k) }) }));
let branding: { whitelabel?: boolean; productName?: string } | undefined;
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: branding }) }));

const { PoweredByBadge, PublicCopyButton, copyStartHref, copyPublicPath } = await import("./public-growth");
const { PRODUCT_SITE_URL } = await import("./product-name");

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });
const render = (el: ReturnType<typeof createElement>) => act(() => root.render(el));

describe("PoweredByBadge", () => {
  it("links to the product site on the free plan with a new-tab note for screen readers", () => {
    branding = { whitelabel: false, productName: "Acme Docs" };
    render(createElement(PoweredByBadge));
    const a = host.querySelector<HTMLAnchorElement>('[data-testid="powered-by"]');
    expect(a?.tagName).toBe("A");
    expect(a?.getAttribute("href")).toBe(PRODUCT_SITE_URL);
    expect(a?.getAttribute("rel")).toBe("noopener");
    expect(a?.getAttribute("target")).toBe("_blank");
    expect(a?.textContent).toContain("publicReader.poweredBy:Acme Docs");
    expect(a?.querySelector(".sr-only")?.textContent).toContain("publicReader.opensInNewTab");
  });
  it("renders nothing when white-labelled or while branding loads", () => {
    branding = { whitelabel: true, productName: "Acme Docs" };
    render(createElement(PoweredByBadge));
    expect(host.querySelector('[data-testid="powered-by"]')).toBeNull();
    branding = undefined;
    render(createElement(PoweredByBadge));
    expect(host.querySelector('[data-testid="powered-by"]')).toBeNull();
  });
});

describe("PublicCopyButton", () => {
  it("points at the account issuer's sign-in URL with the copy path as next", () => {
    const href = copyStartHref({ enabled: true, accountSignInUrl: "https://accounts.example/accounts/signin" }, "https://acme.example", "p1")
    const next = new URL(href).searchParams.get("next");
    expect(href.startsWith("https://accounts.example/accounts/signin?next=")).toBe(true);
    expect(next).toBe(copyPublicPath("https://acme.example/pub/p1"));
    expect(new URLSearchParams(next!.split("?")[1]).get("source")).toBe("https://acme.example/pub/p1");
  });
  it("links the copy path on this host when there is no account issuer", () => {
    expect(copyStartHref({ enabled: true, accountSignInUrl: null }, "https://wiki.example", "p2")).toBe("/copy-public?source=https%3A%2F%2Fwiki.example%2Fpub%2Fp2");
  });
  it("renders only when copying is enabled", () => {
    render(createElement(PublicCopyButton, { pageId: "p3", info: { enabled: true, accountSignInUrl: null } }));
    const a = host.querySelector<HTMLAnchorElement>('[data-testid="public-copy"]');
    expect(a?.tagName).toBe("A");
    expect(a?.getAttribute("href")).toContain("/copy-public?source=");
    render(createElement(PublicCopyButton, { pageId: "p3", info: { enabled: false, accountSignInUrl: null } }));
    expect(host.querySelector('[data-testid="public-copy"]')).toBeNull();
    render(createElement(PublicCopyButton, { pageId: "p3", info: undefined }));
    expect(host.querySelector('[data-testid="public-copy"]')).toBeNull();
  });
});
