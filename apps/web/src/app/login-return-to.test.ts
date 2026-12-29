// @vitest-environment happy-dom
// /login?returnTo=: every way out of the sign-in screen carries the address, and only a path on this origin.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: { productName: "Wikistead" } }) }));
const data = {
  methods: ["oidc", "saml", "local"],
  connections: [
    { id: "local", kind: "local", label: null, brand: null },
    { id: "c1", kind: "oidc", label: "IdP", brand: null },
    { id: "s1", kind: "saml", label: null, brand: null },
  ],
};
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ isPending: false, isError: false, data, refetch: vi.fn() }) }));
// The form hands its `returnTo` to the password request and to every second-factor request.
vi.mock("./LocalLoginForm", () => ({
  LocalLoginForm: (p: { returnTo: string }) => createElement("output", { "data-testid": "form-return-to" }, p.returnTo),
}));

const { LoginScreen, connectionStartUrl } = await import("./LoginScreen");

let host: HTMLDivElement;
let root: Root;
function formReturnTo(address: string): string {
  window.history.replaceState(null, "", address);
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(LoginScreen)); });
  return host.querySelector('[data-testid="form-return-to"]')!.textContent!;
}
afterEach(() => { act(() => root?.unmount()); host?.remove(); });

const COMPLETE = "/mcp/oauth/complete?req=abc_-1";
const at = (returnTo: string) => `/login?returnTo=${encodeURIComponent(returnTo)}`;

describe("where the sign-in screen returns to", () => {
  it("honours a path on this origin", () => {
    expect(formReturnTo(at(COMPLETE))).toBe(COMPLETE);
  });
  it.each([
    "//evil.example", "/\\evil.example", "https://evil.example", "javascript:alert(1)", "evil.example",
    "/\t/evil.example", "/x\r\nLocation:y", "/\x00", "/\x7f", "",
  ])("falls back to / for %j", (bad) => {
    expect(formReturnTo(at(bad))).toBe("/");
  });
  it.each(["%2F%2Fevil.example", "%2F%5Cevil.example", "https%3A%2F%2Fevil.example"])("decodes %s before judging it", (raw) => {
    expect(formReturnTo(`/login?returnTo=${raw}`)).toBe("/");
  });
  it("keeps a doubly encoded value as the plain path it is", () => {
    expect(formReturnTo("/login?returnTo=%2F%252F%252Fevil.example")).toBe("/%2F%2Fevil.example");
  });
  it("is / on a bare /login, and the address itself anywhere else", () => {
    expect(formReturnTo("/login")).toBe("/");
    act(() => root.unmount()); host.remove();
    expect(formReturnTo("/p/abc?x=1")).toBe("/p/abc?x=1");
  });
  it("gives each external button the same address", async () => {
    formReturnTo(at(COMPLETE));
    const rt = `returnTo=${encodeURIComponent(COMPLETE)}`;
    expect(connectionStartUrl(data.connections[1] as never, COMPLETE)).toContain(rt);
    const hrefs: string[] = [];
    const spy = vi.spyOn(window.location, "href", "set").mockImplementation((u: string) => { hrefs.push(u); });
    for (const id of ["login-signin", "login-saml"]) {
      await act(async () => { host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click(); });
      if (id === "login-signin") {
        act(() => root.unmount()); host.remove();
        formReturnTo(at(COMPLETE));
        spy.mockClear();
      }
    }
    spy.mockRestore();
    expect(hrefs).toEqual([`/auth/login?connection=c1&${rt}`, `/auth/saml/login?${rt}`]);
  });
});
