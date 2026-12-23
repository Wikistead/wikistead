// Passkey enrolment failure classification: cancelled, already registered, factor limit, or other.
// SimpleWebAuthn re-throws browser errors as a `WebAuthnError` with its own code and the original name.
import { describe, it, expect } from "vitest";
import { classifyEnrolmentFailure } from "./factor-removal-failure";
import { apiErrorFrom } from "../data/apiClient";

const apiError = (status: number, code?: string) =>
  apiErrorFrom(status, "/me/factors/passkey", code ? { code, message: "no" } : { message: "no" });

/** What SimpleWebAuthn hands the caller: its own code, and the underlying exception's name. */
const wrapped = (code: string, name: string) => Object.assign(new Error("wrapped"), { code, name });

describe("classifyEnrolmentFailure", () => {
  it("treats a dismissed prompt as cancelled", () => {
    // Chrome reports both a dismissal and a timeout this way.
    expect(classifyEnrolmentFailure(Object.assign(new Error("not allowed"), { name: "NotAllowedError" })))
      .toBe("cancelled");
    expect(classifyEnrolmentFailure(Object.assign(new Error("aborted"), { name: "AbortError" })))
      .toBe("cancelled");
    expect(classifyEnrolmentFailure(wrapped("ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY", "NotAllowedError")))
      .toBe("cancelled");
  });

  it("detects a key that is already registered", () => {
    // `excludeCredentials` matched an existing credential.
    expect(classifyEnrolmentFailure(wrapped("ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED", "InvalidStateError")))
      .toBe("already");
    // Detected by code: a bare InvalidStateError is "other".
    expect(classifyEnrolmentFailure(Object.assign(new Error("x"), { name: "InvalidStateError" })))
      .toBe("other");
  });

  it("detects the factor limit by server code", () => {
    expect(classifyEnrolmentFailure(apiError(409, "factor_limit_reached"))).toBe("limit");
    expect(classifyEnrolmentFailure(apiError(500))).toBe("other");
    expect(classifyEnrolmentFailure(apiError(404, "factor_not_pending"))).toBe("other");
  });

  it("classifies unrecognised errors as other", () => {
    expect(classifyEnrolmentFailure(new Error("network"))).toBe("other");
    expect(classifyEnrolmentFailure(null)).toBe("other");
    expect(classifyEnrolmentFailure("a string")).toBe("other");
  });
});
