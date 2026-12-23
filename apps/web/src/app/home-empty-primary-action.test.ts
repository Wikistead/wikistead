// @vitest-environment happy-dom
// The no-space home is a centred empty state with one primary action: "create a space", offered only
// when the server says this member may create one.
//
// A refused, failed or pending `/me/capabilities` shows "ask an administrator" instead of the button.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const en = JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales/en.json"), "utf8"));
const copy = (key: string): string => lookup(en, key) as string;

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string) => copy(k) ?? k, i18n: { language: "en" } }),
}));

type Caps = { data?: { canCreateSpaces: boolean }; isError?: boolean };
let caps: Caps = {};
const mutate = vi.fn();
vi.mock("../data/queries", () => ({
  useEntitlements: () => ({ data: { selfHosted: false } }),
  useMyCapabilities: () => ({ ...caps, refetch: () => {} }),
  useCreateSpace: () => ({ isPending: false, mutate }),
}));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ isAdmin: false }) }));
vi.mock("react-router-dom", () => ({ useNavigate: () => () => {} }));
const { HomeEmpty } = await import("./HomeEmpty");

function render(): { host: HTMLElement; done: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(HomeEmpty as never)); });
  return { host, done: () => { act(() => root.unmount()); host.remove(); } };
}

beforeEach(() => { caps = {}; mutate.mockReset(); });

describe("offers HomeEmpty's one primary action only when the server allows it", () => {
  it("offers 'Create a space' (and the matching sentence) when the member may create one", () => {
    caps = { data: { canCreateSpaces: true } };
    const { host, done } = render();
    const button = host.querySelector('[data-testid="home-create-space"]');
    expect(button, "the primary action is drawn").not.toBeNull();
    expect(button?.textContent).toContain(copy("home.createSpace"));
    expect(host.textContent).toContain(copy("home.emptyBodyCreate"));
    expect(host.textContent, "not the ask-an-administrator sentence").not.toContain(copy("home.emptyBody"));
    expect(host.querySelectorAll("button").length, "exactly one action on the page").toBe(1);
    done();
  });

  for (const [label, c] of [
    ["refused", { data: { canCreateSpaces: false } }],
    ["failed", { isError: true }],
    ["not answered yet", {}],
  ] as const) {
    it(`draws no button and says 'ask an administrator' when the capability is ${label}`, () => {
      caps = c as Caps;
      const { host, done } = render();
      expect(host.querySelector('[data-testid="home-create-space"]')).toBeNull();
      expect(host.textContent).toContain(copy("home.emptyBody"));
      done();
    });
  }

  it("is a centred empty state, not a left-pinned fixed-width box", () => {
    caps = { data: { canCreateSpaces: true } };
    const { host, done } = render();
    const root = host.querySelector('[data-testid="home-no-spaces"]') as HTMLElement;
    expect(root.className).toContain("items-center");
    expect(root.className).toContain("justify-center");
    expect(root.className).not.toContain("max-w-[560px]");
    done();
  });
});
