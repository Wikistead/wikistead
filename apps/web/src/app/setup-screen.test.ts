// @vitest-environment happy-dom
// First-run setup: step order, the POST /setup request, token errors, and redirects between the
// login screen and /setup depending on whether setup is still open.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

let setupOpen: boolean | "pending" = true;
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: null }) }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => (setupOpen === "pending"
    ? { isPending: true, isError: false, data: undefined }
    : { isPending: false, isError: false, data: setupOpen }),
}));
vi.mock("react-router-dom", () => ({
  Navigate: ({ to }: { to: string }) => createElement("div", { "data-testid": "navigate", "data-to": to }),
}));

const { SetupScreen, SetupGate } = await import("./SetupScreen");
const { PASSWORD_MIN } = await import("./SetPasswordForm");

let host: HTMLDivElement;
let root: Root;
async function render(el: Parameters<Root["render"]>[0]) {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { root = createRoot(host); root.render(el); });
  return host;
}
const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
async function typeInto(el: HTMLElement, testId: string, value: string) {
  const input = el.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement;
  await act(async () => {
    nativeInputSetter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit(el: HTMLElement, testId: string) {
  const form = el.querySelector(`[data-testid="${testId}"]`) as HTMLFormElement;
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}
async function fillBothSteps(el: HTMLElement, password = "p".repeat(PASSWORD_MIN)) {
  await typeInto(el, "setup-token", "ABCD-EFGH-JKMN-PQRS-TVWX-YZ01");
  await typeInto(el, "setup-workspace-name", "Acme Knowledge");
  await submit(el, "setup-workspace-step");
  await typeInto(el, "setup-display-name", "Ada Admin");
  await typeInto(el, "setup-email", "ada@example.test");
  await typeInto(el, "setup-password", password);
  await typeInto(el, "setup-confirm", password);
  await submit(el, "setup-admin-step");
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
  setupOpen = true;
});

describe("the setup wizard", () => {
  it("asks for the token and workspace name first and needs both to Continue", async () => {
    const el = await render(createElement(SetupScreen));
    expect(el.querySelector('[data-testid="setup-step"]')?.textContent).toBe("setup.stepOf");
    const next = el.querySelector('[data-testid="setup-next"]') as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    await typeInto(el, "setup-token", "ABCD");
    expect(next.disabled, "the workspace name is still missing").toBe(true);
    await typeInto(el, "setup-workspace-name", "Acme");
    expect(next.disabled).toBe(false);
  });

  it("posts the setup request with credentials and ends with the two-factor offer", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const el = await render(createElement(SetupScreen));
    await fillBothSteps(el);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/setup");
    expect(init.method).toBe("POST");
    expect(init.credentials, "the answer sets the session cookie").toBe("include");
    expect(JSON.parse(init.body as string)).toEqual({
      token: "ABCD-EFGH-JKMN-PQRS-TVWX-YZ01", workspaceName: "Acme Knowledge", displayName: "Ada Admin",
      email: "ada@example.test", password: "p".repeat(PASSWORD_MIN),
    });
    expect(el.querySelector('[data-testid="setup-done"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="setup-two-factor"]'), "two-factor is offered right after").not.toBeNull();
    expect(el.querySelector('[data-testid="setup-open-workspace"]')).not.toBeNull();
  });

  it("rejects a short password before sending", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const el = await render(createElement(SetupScreen));
    await fillBothSteps(el, "short");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(el.querySelector('[data-testid="setup-error"]')?.textContent).toContain("auth.passwordTooShort");
  });

  it("returns to the token step on a wrong token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ code: "bad_setup_token" }), { status: 403 })));
    const el = await render(createElement(SetupScreen));
    await fillBothSteps(el);
    expect(el.querySelector('[data-testid="setup-workspace-step"]'), "back on step 1").not.toBeNull();
    expect(el.querySelector('[data-testid="setup-error"]')?.textContent).toContain("setup.errorBadToken");
  });

  it("shows the closed message on 404, and a server error separately", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
    let el = await render(createElement(SetupScreen));
    await fillBothSteps(el);
    expect(el.querySelector('[data-testid="setup-error"]')?.textContent).toContain("setup.errorClosed");
    act(() => root.unmount()); host.remove();

    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 502 })));
    el = await render(createElement(SetupScreen));
    await fillBothSteps(el);
    expect(el.querySelector('[data-testid="setup-error"]')?.textContent).toContain("auth.temporarilyUnavailable");
  });

  it("redirects /setup home once setup is done", async () => {
    setupOpen = false;
    const el = await render(createElement(SetupScreen));
    expect(el.querySelector('[data-testid="navigate"]')?.getAttribute("data-to")).toBe("/");
    expect(el.querySelector('[data-testid="setup-card"]')).toBeNull();
  });
});

describe("login screen on a fresh instance", () => {
  it("redirects to /setup while setup is open", async () => {
    setupOpen = true;
    const el = await render(createElement(SetupGate, null, createElement("div", { "data-testid": "login" })));
    expect(el.querySelector('[data-testid="navigate"]')?.getAttribute("data-to")).toBe("/setup");
    expect(el.querySelector('[data-testid="login"]')).toBeNull();
  });

  it("shows the sign-in screen once setup is done or unavailable", async () => {
    setupOpen = false;
    const el = await render(createElement(SetupGate, null, createElement("div", { "data-testid": "login" })));
    expect(el.querySelector('[data-testid="login"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="navigate"]')).toBeNull();
  });

  it("renders nothing while checking setup status", async () => {
    setupOpen = "pending";
    const el = await render(createElement(SetupGate, null, createElement("div", { "data-testid": "login" })));
    expect(el.innerHTML).toBe("");
  });
});
