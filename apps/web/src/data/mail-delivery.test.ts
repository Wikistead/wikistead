// @vitest-environment happy-dom
// useMail reads the server's statement, and the sign-in screen reads `mail: false` from the options.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const entitlements = vi.hoisted(() => ({ data: undefined as { mailDelivery?: boolean } | undefined }));
vi.mock("./queries", () => ({
  useEntitlements: () => ({ data: entitlements.data }),
  useBranding: () => ({ data: undefined }),
}));
vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { useMail } = await import("./mail-delivery");
const { useLoginOptions, RecoveryScreen } = await import("../app/LoginScreen");

async function read<T>(hook: () => T, client = new QueryClient()): Promise<() => T> {
  let value!: T;
  function Probe() { value = hook(); return null; }
  const root = createRoot(document.createElement("div"));
  await act(async () => { root.render(createElement(QueryClientProvider, { client }, createElement(Probe))); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return () => value;
}

afterEach(() => vi.unstubAllGlobals());

describe("the administrator recovery screen", () => {
  it("passes the no-mail statement to its reset step", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ methods: [], connections: [], mail: false })));
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => { root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(RecoveryScreen))); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="login-local-forgot"]')!.click(); });
    expect(host.querySelector('[data-testid="login-local-reset-no-mail"]')).not.toBeNull();
    act(() => root.unmount());
  });
});

describe("whether to claim that mail is sent", () => {
  it.each([[{ mailDelivery: false }, true], [{ mailDelivery: true }, false], [{}, false], [undefined, false]] as const)(
    "useMail for %o has mail off: %s", async (data, off) => {
      entitlements.data = data;
      expect((await read(useMail))().pick("on", "off")).toBe(off ? "off" : "on");
    });

  it.each([[{ mail: false }, true], [{}, false]] as const)("sign-in options %o give mailOff %s", async (body, off) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ methods: [], connections: [], ...body })));
    const value = await read(useLoginOptions);
    expect(value()).toMatchObject({ status: "success", mailOff: off });
  });
});
