// The API-key and webhook creation forms are gated on the resolved entitlement, so a plan without the lever
// does not offer a form that fails on submit. An unanswered read draws nothing, and a failed one is a failure.
import { describe, it, expect } from "vitest";
import { issuanceGate } from "./issuance-gate";

describe("issuanceGate", () => {
  it("is locked with the lever off and open with it on", () => {
    expect(issuanceGate({ data: { apiAccess: false, webhooks: true } }, "apiAccess")).toBe("locked");
    expect(issuanceGate({ data: { apiAccess: false, webhooks: false } }, "webhooks")).toBe("locked");
    expect(issuanceGate({ data: { apiAccess: true } }, "apiAccess")).toBe("open");
  });
  it("reports loading while loading and error on failure, never open by default", () => {
    expect(issuanceGate({ data: undefined }, "apiAccess")).toBe("loading");
    expect(issuanceGate({ isError: true, data: undefined }, "webhooks")).toBe("error");
  });
});
