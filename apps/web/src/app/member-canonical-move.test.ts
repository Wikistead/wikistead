// @vitest-environment happy-dom
// A member on a non-canonical host is moved before any member screen mounts. If the move is not possible
// the screen renders here. Uses the real RequireMember with a spy on location.replace.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

let session: { status: "loading" | "anon" | "authed"; canonicalOrigin: string | null } = { status: "authed", canonicalOrigin: null };
let childMounts = 0;

vi.mock("../session/SessionProvider", async (orig) => ({ ...(await orig<object>()), useSession: () => session }));
vi.mock("./LoginScreen", () => ({ LoginScreen: () => createElement("div", { "data-testid": "login-screen" }) }));
// The first-run gate around the sign-in screen is covered in setup-screen.test.ts. Here it is transparent.
vi.mock("./SetupScreen", () => ({ SetupGate: ({ children }: { children?: React.ReactNode }) => children, SetupScreen: () => null }));
vi.mock("./AppShell", () => ({ AppShell: ({ children }: { children?: React.ReactNode }) => createElement("div", { "data-testid": "shell" }, children) }));
vi.mock("../ui/FullPageLoader", () => ({ FullPageLoader: () => createElement("div", { "data-testid": "loader" }) }));

const { RequireMember } = await import("./routes");
const { resetCanonicalMoveForTests } = await import("../session/canonical-move");

const SLUG = "https://acme.wikistead.com";
const CANON = "https://wiki.acme.example";
const setUrl = (u: string) => (window as unknown as { happyDOM: { setURL: (u: string) => void } }).happyDOM.setURL(u);
const Child = () => { childMounts++; return createElement("div", { "data-testid": "member-screen" }); };

let replace: ReturnType<typeof vi.fn>;
let root: Root;
let host: HTMLDivElement;
let probeCalls: string[];
let releaseProbe: () => void;
let probeOutcome: "ok" | "reject";

beforeEach(() => {
  resetCanonicalMoveForTests();
  window.sessionStorage.clear();
  setUrl(`${SLUG}/p/abc?x=1#h`);
  replace = vi.fn();
  Object.defineProperty(window.location, "replace", { configurable: true, writable: true, value: replace });
  childMounts = 0;
  probeCalls = [];
  probeOutcome = "ok";
  session = { status: "authed", canonicalOrigin: CANON };
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    probeCalls.push(url);
    return new Promise((res, rej) => { releaseProbe = () => (probeOutcome === "ok" ? res({ type: "opaque" }) : rej(new TypeError("Failed to fetch"))); });
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
async function mount() {
  root = createRoot(host);
  await act(async () => { root.render(createElement(RequireMember, null, createElement(Child))); await settle(); });
}
const has = (id: string) => host.querySelector(`[data-testid="${id}"]`) !== null;

describe("RequireMember and the canonical host", () => {
  it("shows the loader, then moves to the exact address", async () => {
    await mount();
    expect(has("loader")).toBe(true);
    expect(has("member-screen")).toBe(false);
    expect(probeCalls).toEqual([`${CANON}/`]);
    await act(async () => { releaseProbe(); await settle(); });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith(`${CANON}/p/abc?x=1#h`);
    expect(childMounts, "an editor must never mount on the host being left").toBe(0);
    expect(has("member-screen")).toBe(false);
  });

  it("renders here when the canonical host is unreachable", async () => {
    probeOutcome = "reject";
    await mount();
    expect(has("member-screen")).toBe(false);
    await act(async () => { releaseProbe(); await settle(); });
    expect(replace).not.toHaveBeenCalled();
    expect(has("member-screen")).toBe(true);
  });

  it("renders at once when there is no other host", async () => {
    session = { status: "authed", canonicalOrigin: null };
    await mount();
    expect(has("member-screen")).toBe(true);
    expect(probeCalls).toEqual([]);
    await act(async () => { root.unmount(); });
    setUrl(`${CANON}/p/abc`);
    session = { status: "authed", canonicalOrigin: CANON };
    root = createRoot(host);
    await act(async () => { root.render(createElement(RequireMember, null, createElement(Child))); await settle(); });
    expect(has("member-screen")).toBe(true);
    expect(probeCalls).toEqual([]);
    expect(replace).not.toHaveBeenCalled();
  });

  it("shows the sign-in screen to a signed-out visitor without probing", async () => {
    session = { status: "anon", canonicalOrigin: null };
    await mount();
    expect(has("login-screen")).toBe(true);
    expect(probeCalls).toEqual([]);
    expect(replace).not.toHaveBeenCalled();
  });

  it("does not decide while the session is still loading", async () => {
    session = { status: "loading", canonicalOrigin: null };
    await mount();
    expect(has("loader")).toBe(true);
    expect(probeCalls).toEqual([]);
  });

  it("does not move after the screen has mounted", async () => {
    session = { status: "authed", canonicalOrigin: null };
    await mount();
    expect(has("member-screen")).toBe(true);
    session = { status: "authed", canonicalOrigin: CANON };
    await act(async () => { root.render(createElement(RequireMember, null, createElement(Child))); await settle(); });
    expect(probeCalls).toEqual([]);
    expect(replace).not.toHaveBeenCalled();
    expect(has("member-screen")).toBe(true);
  });
});
