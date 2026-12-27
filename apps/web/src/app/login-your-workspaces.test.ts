// @vitest-environment happy-dom
// The sign-in screen links "Go to your workspaces" when login-options includes accountHomeUrl.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("@simplewebauthn/browser", () => ({ startRegistration: vi.fn(), startAuthentication: vi.fn() }));
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: { productName: "Wikistead" } }) }));
let data: Record<string, unknown>;
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ isPending: false, isError: false, data, refetch: vi.fn() }) }));

const { LoginScreen } = await import("./LoginScreen");

let host: HTMLDivElement;
let root: Root;
function draw() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(LoginScreen)); });
  return host;
}
afterEach(() => { act(() => root?.unmount()); host?.remove(); });

describe("the sign-in screen's link to the account's workspaces", () => {
  it("shows the link when accountHomeUrl is set", () => {
    data = { methods: ["oidc"], accountHomeUrl: "https://app.example.test/accounts/continue" };
    const a = draw().querySelector('[data-testid="login-your-workspaces"]');
    expect(a?.getAttribute("href")).toBe("https://app.example.test/accounts/continue");
    expect(a?.textContent).toBe("auth.goToYourWorkspaces");
  });

  it("hides the link without a valid accountHomeUrl", () => {
    for (const accountHomeUrl of [null, undefined, "javascript:alert(1)", "https://app.example.test/oidc/auth"]) {
      data = { methods: ["oidc"], accountHomeUrl };
      expect(draw().querySelector('[data-testid="login-your-workspaces"]'), String(accountHomeUrl)).toBeNull();
      act(() => root.unmount()); host.remove();
    }
  });
});

describe("the password form on a server that sends no mail", () => {
  it.each([[false, "login-local-reset-no-mail"], [undefined, "login-forgot-submit"]] as const)("options mail: %s", (flag, shown) => {
    data = { methods: [], connections: [{ id: "local", kind: "local", label: null, brand: null }], mail: flag };
    const h = draw();
    act(() => { h.querySelector<HTMLButtonElement>('[data-testid="login-local-forgot"]')!.click(); });
    expect(h.querySelector(`[data-testid="${shown}"]`)).not.toBeNull();
  });
});
