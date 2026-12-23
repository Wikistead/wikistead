import { describe, it, expect } from "vitest";
import { connectionButtonText, connectionsFor, connectionStartUrl, type LoginConnection } from "./LoginScreen";

// Login-screen layout: the screen follows the ordered connection list. The legacy method synthesis
// (no `connections` field because of an older server or a failed fetch) keeps the older semantics: OIDC
// outranks SAML, single method → no fold, empty ids → the connection-less legacy start URLs
// (byte-compatible for one connection).
const conn = (kind: string, id = "", label: string | null = null): LoginConnection => ({ id, kind, label, brand: null });

describe("connectionsFor", () => {
  it("passes the server's ordered list through untouched (sort order = screen order)", () => {
    const list = [conn("oidc", "b-second"), conn("oidc", "a-first"), conn("platform", "platform")];
    expect(connectionsFor(list, [])).toBe(list);
  });
  it("synthesizes legacy connections with OIDC before SAML and none when no method is on", () => {
    expect(connectionsFor(undefined, ["oidc", "saml"]).map((c) => c.kind)).toEqual(["oidc", "saml"]);
    expect(connectionsFor(undefined, ["oidc"]).map((c) => c.kind)).toEqual(["oidc"]);
    expect(connectionsFor(undefined, ["saml"]).map((c) => c.kind)).toEqual(["saml"]);
    expect(connectionsFor(undefined, [])).toEqual([]);
    for (const c of connectionsFor(undefined, ["oidc", "saml"])) expect(c.id, "legacy ids are empty → legacy URLs").toBe("");
  });
});

describe("connectionStartUrl", () => {
  it("starts a named connection by id and keeps the legacy URL for an empty id", () => {
    expect(connectionStartUrl(conn("oidc", "abc-123"), "/x")).toBe("/auth/login?connection=abc-123&returnTo=%2Fx");
    expect(connectionStartUrl(conn("oidc"), "/x")).toBe("/auth/login?returnTo=%2Fx");
    expect(connectionStartUrl(conn("platform", "platform"), "/")).toBe("/auth/login?connection=platform&returnTo=%2F");
  });
  it("uses SAML's own route with no id", () => {
    expect(connectionStartUrl(conn("saml", "some-uuid"), "/x")).toBe("/auth/saml/login?returnTo=%2Fx");
  });
  it("carries an invite token on every start URL, including SAML", () => {
    expect(connectionStartUrl(conn("saml", "some-uuid"), "/", "inv_a+b")).toBe("/auth/saml/login?invite=inv_a%2Bb&returnTo=%2F");
    expect(connectionStartUrl(conn("oidc", "abc-123"), "/", "inv_x")).toBe("/auth/login?connection=abc-123&invite=inv_x&returnTo=%2F");
    expect(connectionStartUrl(conn("platform", "platform"), "/", "inv_x")).toBe("/auth/login?connection=platform&invite=inv_x&returnTo=%2F");
  });
});

describe("connectionButtonText (fixed branding)", () => {
  const t = (k: string) => k;
  it("uses fixed wording for platform and SAML, and the label or a fallback for oidc", () => {
    expect(connectionButtonText(conn("platform", "platform"), t, "Wikistead")).toBe("auth.signInPlatform");
    expect(connectionButtonText(conn("saml"), t, "Wikistead")).toBe("auth.signInSaml");
    expect(connectionButtonText(conn("oidc", "x", "Corp SSO"), t, "Wikistead")).toBe("Corp SSO");
    // The nameless fallback differs from the submit verb (rendered check: sign-in-option-labels.test.ts).
    expect(connectionButtonText(conn("oidc", "x"), t, "Wikistead")).toBe("auth.signInSso");
  });
  it("uses a preset's fixed brand and ignores its label", () => {
    expect(connectionButtonText({ id: "x", kind: "oidc", label: null, brand: "google" }, t, "Wikistead")).toBe("auth.continueWith");
    expect(connectionButtonText({ id: "x", kind: "oidc", label: "Evil", brand: "microsoft" }, t, "Wikistead")).toBe("auth.continueWith");
  });

  // PLATFORM_OIDC_LABEL: when set, the platform button reads "Continue with {label}".
  it("labels the platform button with its configured label and falls back to signInPlatform", () => {
    const capture = (k: string, o?: Record<string, string>) => (o ? `${k}(${JSON.stringify(o)})` : k);
    expect(connectionButtonText(conn("platform", "platform", "Wikistead"), capture, "Wikistead")).toBe('auth.continueWith({"provider":"Wikistead"})');
    expect(connectionButtonText(conn("platform", "platform", null), capture, "Wikistead")).toBe('auth.signInPlatform({"product":"Wikistead"})');
  });
});
