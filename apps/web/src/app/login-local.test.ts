// Password sign-in on the login screen: shown as a form in the ordered method list, never as a button,
// with one failure message so the form does not reveal which accounts exist.
import { describe, it, expect } from "vitest";
import { connectionsFor, connectionButtonText } from "./LoginScreen";
const t = (k: string) => k;

describe("the password form is not a button", () => {

  it("never turns a local connection into a redirect button", () => {
    // connectionsFor builds a fallback from the legacy `methods` array, which cannot express `local`.
    expect(connectionsFor(undefined, ["oidc", "saml", "local"]).some((c) => c.kind === "local")).toBe(false);
    // and the helper still answers for the kinds that are buttons
    expect(connectionButtonText({ id: "", kind: "saml", label: null, brand: null }, t, "Wikistead")).toBe("auth.signInSaml");
  });
});
