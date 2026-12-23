// @vitest-environment happy-dom
// Accepting a password invitation creates a new identity, so the form asks for a display name. Otherwise
// the member shows as a bare `wlocal_…` sub. Asked on accept only (reset has no such field). The form requires it, because a
// server refusal would only be the flow's generic 404.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const bundles = Object.fromEntries(["en", "ja"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));
let lang = "en";
const copy = (key: string): string => lookup(bundles[lang], key) as string;

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (k: string, v?: Record<string, string>) => (copy(k) ?? k).replace(/\{\{(\w+)\}\}/g, (_m, n) => v?.[n] ?? ""),
    i18n: { language: lang },
  }),
}));
vi.mock("../data/apiClient", () => ({ assetUrl: (p: string) => p }));

const { SetPasswordForm } = await import("./SetPasswordForm");

const render = (mode: "accept" | "reset") => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    createElement(SetPasswordForm, { token: "t", mode, onDone: () => {} }),
  );
  return host;
};

afterEach(() => { lang = "en"; });

describe("a password invitation asks what to call you", () => {
  for (const l of ["en", "ja"]) {
    it(`asks for a display name on accept and says it can be changed (${l})`, () => {
      lang = l;
      const host = render("accept");
      expect(host.querySelector('[data-testid="set-password-display-name"]'), "the field itself").not.toBeNull();
      const text = host.textContent ?? "";
      // Says who sees it and that it can be changed later.
      expect(text).toContain(copy("auth.displayNameHint"));
    });
  }

  it("does not ask on reset", () => {
    const host = render("reset");
    expect(host.querySelector('[data-testid="set-password-display-name"]')).toBeNull();
    expect(host.textContent ?? "").not.toContain(copy("auth.displayNameHint"));
  });
});
