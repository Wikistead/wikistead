// @vitest-environment happy-dom
// The re-auth form replaces the connection's row while linking or unlinking, so its prompt names the
// connection in both the chooser and the proof-entry steps.
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { RecoveryReauthForm } = await import("./RecoveryCodesPanel");

describe("reauth prompt names the connection", () => {
  it("puts {{name}} in both en and ja reauth prompts", () => {
    for (const key of ["connectionLinkReauthPrompt", "connectionUnlinkReauthPrompt"] as const) {
      expect(en.account[key], `en.account.${key}`).toContain("{{name}}");
      expect(ja.account[key], `ja.account.${key}`).toContain("{{name}}");
    }
  });
});

describe("named prompt renders in every re-auth step", () => {
  const NAMED_PROMPT = "confirm it is you: Acme SSO";

  function render(method: "totp" | "password" | "passkey" | null): { host: HTMLElement; unmount: () => void } {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => {
      root.render(createElement(RecoveryReauthForm, {
        method, methods: ["totp", "password", "passkey"],
        proving: { code: "", password: "" },
        onChange: () => {}, onPick: () => {}, busy: false, passkeyBusy: false,
        onSubmit: () => {}, onPasskey: () => {}, onCancel: () => {},
        prompt: NAMED_PROMPT,
      }));
    });
    return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
  }

  for (const method of [null, "totp", "password", "passkey"] as const) {
    it(`shows the ${method === null ? "chooser" : method} step`, () => {
      const { host, unmount } = render(method);
      expect(host.querySelector('[data-testid="recovery-reauth-prompt"]')?.textContent, `named prompt in the ${method ?? "chooser"} step`)
        .toContain(NAMED_PROMPT);
      unmount();
    });
  }
});
