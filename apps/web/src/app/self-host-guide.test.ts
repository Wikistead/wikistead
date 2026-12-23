// @vitest-environment happy-dom
// The empty home screen links admins of a self-hosted install to the setup guide. The condition is
// the `selfHosted` deployment flag. A plan check would be wrong: top-plan hosted tenants have the same entitlements.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const bundles = Object.fromEntries(["en", "ja"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));
let lang = "en";
const copy = (key: string): string => lookup(bundles[lang], key) as string;

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string) => copy(k) ?? k, i18n: { language: lang } }),
}));

let selfHosted: boolean | undefined = false;
let isAdmin = true;
vi.mock("../data/queries", () => ({
  useSpacesPage: () => ({ isPending: false, data: { spaces: [] } }),
  useEntitlements: () => ({ data: { branding: true, selfHosted } }),
  // The create-space action is covered in home-empty-primary-action.test.ts.
  useMyCapabilities: () => ({ data: { canCreateSpaces: false }, refetch: () => {} }),
  useCreateSpace: () => ({ isPending: false, mutate: () => {} }),
}));
vi.mock("react-router-dom", () => ({ useNavigate: () => () => {} }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ isAdmin }) }));
const { HomeEmpty } = await import("./HomeEmpty");

function render(): { text: string; link: string | null } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(HomeEmpty as never)); });
  const a = host.querySelector('[data-testid="home-self-hosting-guide"]') as HTMLAnchorElement | null;
  const out = { text: host.textContent ?? "", link: a ? a.getAttribute("href") : null };
  act(() => root.unmount());
  host.remove();
  return out;
}

beforeEach(() => { lang = "en"; selfHosted = false; isAdmin = true; });

describe("self-hosting guide on the empty home screen", () => {
  for (const l of ["en", "ja"]) {
    it(`offers it on a self-hosted install (${l})`, () => {
      lang = l; selfHosted = true;
      const { text, link } = render();
      expect(text).toContain(copy("home.emptySelfHostGuide"));
      expect(link, "link points to the self-hosting guide").toContain("/getting-started/self-hosting");
    });
  }

  it("is hidden on a hosted deployment", () => {
    selfHosted = false;
    const { text, link } = render();
    expect(link, "guide link shown on a hosted deployment").toBeNull();
    expect(text, "guide text shown on a hosted deployment").not.toContain(copy("home.emptySelfHostGuide"));
    // The rest of the empty state is unchanged.
    expect(text).toContain(copy("home.emptyTitle"));
    expect(text).toContain(copy("home.emptyBody"));
  });

  it("is hidden from non-admin members on a self-hosted install", () => {
    selfHosted = true; isAdmin = false;
    const { text, link } = render();
    expect(link, "guide link shown to a non-admin").toBeNull();
    expect(text, "empty state body missing").toContain(copy("home.emptyBody"));
  });

  it("is hidden while selfHosted is unknown", () => {
    // Not loaded yet, or an older server that doesn't send the field.
    selfHosted = undefined;
    expect(render().link).toBeNull();
  });
});
