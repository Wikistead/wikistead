// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ status: "authed", devMode: false }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => h }));
vi.mock("./LoginScreen", () => ({ LoginScreen: () => "sign-in form" }));
vi.mock("./SetupScreen", () => ({ SetupGate: (p: { children?: unknown }) => p.children }));
vi.mock("../ui/FullPageLoader", () => ({ FullPageLoader: () => "loading" }));

const { LoginRoute } = await import("./LoginRoute");

let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ""; h.status = "authed"; h.devMode = false; });

function visit(address: string): string {
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(createElement(MemoryRouter, { initialEntries: [address] },
      createElement(Routes, null,
        createElement(Route, { path: "/login", element: createElement(LoginRoute) }),
        createElement(Route, { path: "/", element: "the app" }))));
  });
  return host.textContent ?? "";
}

describe("/login", () => {
  it("sends someone already signed in to the app", () => {
    expect(visit("/login")).toBe("the app");
  });
  it("shows the form to someone signed out", () => {
    h.status = "anon";
    expect(visit("/login")).toBe("sign-in form");
  });
  it("keeps the screen for a refused sign-in, even with a session", () => {
    expect(visit("/login?error=invite_email_mismatch")).toBe("sign-in form");
  });
  it("never follows an address from the query", () => {
    expect(visit("/login?return_to=https://evil.example")).toBe("sign-in form");
  });
  it("sends someone already signed in on to returnTo, by a full navigation", () => {
    const replace = vi.spyOn(window.location, "replace").mockImplementation(() => {});
    visit(`/login?returnTo=${encodeURIComponent("/mcp/oauth/complete?req=abc")}`);
    expect(replace).toHaveBeenCalledWith("/mcp/oauth/complete?req=abc");
    replace.mockClear();
    visit("/login?returnTo=//evil.example");
    expect(replace).toHaveBeenCalledWith("/");
    replace.mockRestore();
  });
  it("holds returnTo while signed out, refused, or on the dev token", () => {
    const replace = vi.spyOn(window.location, "replace").mockImplementation(() => {});
    h.status = "anon";
    expect(visit("/login?returnTo=/p/a")).toBe("sign-in form");
    h.status = "authed";
    expect(visit("/login?error=access&returnTo=/p/a")).toBe("sign-in form");
    h.devMode = true;
    expect(visit("/login?returnTo=/p/a")).toBe("sign-in form");
    expect(replace).not.toHaveBeenCalled();
    replace.mockRestore();
  });
  it("waits for the session before choosing", () => {
    h.status = "loading";
    expect(visit("/login")).toBe("loading");
  });
});
