// @vitest-environment happy-dom
// The second-factor add buttons wait for the tenant's stance: a null stance means "no restriction" only
// once the fetch has answered. Nothing shows while it is pending.
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const idle = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false };
let factorsResult: { data: unknown; isError: boolean; isPending: boolean; refetch: () => void };

vi.mock("../data/queries", () => ({
  useMyFactors: () => factorsResult,
  useStartTotpEnrolment: () => idle,
  useConfirmFactor: () => idle,
  useRemoveFactor: () => idle,
  useRemovePasskeyChallenge: () => idle,
  useRenameFactor: () => idle,
  useStartPasskeyEnrolment: () => idle,
  useConfirmPasskey: () => idle,
}));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("@simplewebauthn/browser", () => ({ startAuthentication: vi.fn(), startRegistration: vi.fn() }));
// WebAuthn is available, so only the stance decides which buttons render.
(globalThis as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential = class {};

const { SecondFactorPanel } = await import("./SecondFactorPanel");

const render = () => renderToStaticMarkup(createElement(SecondFactorPanel));
// Matches the full attribute, since `factor-add` is a prefix of `factor-add-passkey`.
const hasTestid = (html: string, id: string) => html.includes(`data-testid="${id}"`);

describe("no add button offered before the tenant's stance is known", () => {
  it("renders neither add button while pending with no data yet", () => {
    factorsResult = { data: undefined, isError: false, isPending: true, refetch: vi.fn() };
    const html = render();
    expect(hasTestid(html, "factor-add"), "totp add button drawn before the stance is known").toBe(false);
    expect(hasTestid(html, "factor-add-passkey"), "passkey add button drawn before the stance is known").toBe(false);
  });

  it("answered with no restriction (stance null): both buttons render", () => {
    factorsResult = { data: { factors: [], stance: null }, isError: false, isPending: false, refetch: vi.fn() };
    const html = render();
    expect(hasTestid(html, "factor-add")).toBe(true);
    expect(hasTestid(html, "factor-add-passkey")).toBe(true);
  });

  it("renders only the accepted kind's button once a narrowed stance is answered", () => {
    factorsResult = { data: { factors: [], stance: "passkey" }, isError: false, isPending: false, refetch: vi.fn() };
    const html = render();
    expect(hasTestid(html, "factor-add"), "no totp button when the stance forbids it").toBe(false);
    expect(hasTestid(html, "factor-add-passkey")).toBe(true);
  });

  it("a failed fetch still shows LoadFailed and offers neither button", () => {
    factorsResult = { data: undefined, isError: true, isPending: false, refetch: vi.fn() };
    const html = render();
    expect(hasTestid(html, "second-factor-failed")).toBe(true);
    expect(hasTestid(html, "factor-add")).toBe(false);
    expect(hasTestid(html, "factor-add-passkey")).toBe(false);
  });
});
