// @vitest-environment happy-dom
//
// The shared live region is mounted once at the app root. The providers around it are stubbed
// out (they need a server). The assertion is that the real App tree renders the real LiveAnnouncer.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

const pass = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
vi.mock("@tanstack/react-query", () => ({ QueryClientProvider: pass }));
vi.mock("react-router-dom", () => ({ BrowserRouter: pass }));
vi.mock("../session/SessionProvider", () => ({ SessionProvider: pass }));
vi.mock("../data/queryClient", () => ({ queryClient: {} }));
vi.mock("./ActiveSpace", () => ({ ActiveSpaceProvider: pass }));
vi.mock("./ThemeProvider", () => ({ ThemeProvider: pass }));
vi.mock("./FontProvider", () => ({ FontProvider: pass }));
vi.mock("../ui/toast", () => ({ Toasts: () => null }));
vi.mock("./BrandingApplier", () => ({ BrandingApplier: () => null }));
vi.mock("./ExtensionsApplier", () => ({ ExtensionsApplier: () => null })); // needs a session and the server
vi.mock("./UiLanguageReporter", () => ({ UiLanguageReporter: () => null })); // needs the server
vi.mock("./routes", () => ({ AppRoutes: () => null }));

const { App } = await import("./App");

afterEach(() => { document.body.innerHTML = ""; });

describe("the app root", () => {
  it("mounts exactly one shared live region", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    act(() => { createRoot(host).render(createElement(App)); });
    expect(document.body.querySelectorAll('[data-testid="live-announcer"]')).toHaveLength(1);
  });
});
