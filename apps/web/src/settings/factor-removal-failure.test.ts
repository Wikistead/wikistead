// classifyRemovalFailure separates a cancelled prompt, a rejected key, the admin factor policy and
// everything else, so a 404 or network error is never reported as a bad key.
import { describe, it, expect } from "vitest";
import { classifyRemovalFailure } from "./factor-removal-failure";
import { apiErrorFrom } from "../data/apiClient";

/** Built through the client's own error mapping. */
const apiError = (status: number, code?: string) =>
  apiErrorFrom(status, "/me/factors/x", code ? { code, message: "no" } : { message: "no" });

describe("classifyRemovalFailure", () => {
  it("treats a dismissed prompt as a cancellation", () => {
    // What Chromium throws when the WebAuthn sheet is closed.
    expect(classifyRemovalFailure(Object.assign(new Error("The operation either timed out or was not allowed"), { name: "NotAllowedError" }))).toBe("cancelled");
    expect(classifyRemovalFailure(Object.assign(new Error("aborted"), { name: "AbortError" }))).toBe("cancelled");
  });

  it("reports a key problem only for `passkey_invalid`", () => {
    expect(classifyRemovalFailure(apiError(400, "passkey_invalid"))).toBe("key");
  });

  it("treats route, server and network failures as other", () => {
    expect(classifyRemovalFailure(apiError(404, "not_found")), "404 on the challenge route").toBe("other");
    expect(classifyRemovalFailure(apiError(500)), "server error").toBe("other");
    expect(classifyRemovalFailure(new TypeError("Failed to fetch")), "network error").toBe("other");
    // No WebAuthn support: SimpleWebAuthn throws a plain Error.
    expect(classifyRemovalFailure(new Error("WebAuthn is not supported in this browser"))).toBe("other");
  });

  it("reports the last admin factor separately", () => {
    // The fix here is to turn the admin second-factor policy off. Retrying would not help.
    expect(classifyRemovalFailure(apiError(409, "last_admin_factor"))).toBe("lastAdmin");
  });

  it("returns four distinct results", () => {
    const seen = new Set([
      classifyRemovalFailure(Object.assign(new Error(""), { name: "NotAllowedError" })),
      classifyRemovalFailure(apiError(400, "passkey_invalid")),
      classifyRemovalFailure(apiError(409, "last_admin_factor")),
      classifyRemovalFailure(apiError(404)),
    ]);
    expect(seen.size, `distinct results: ${[...seen].join(",")}`).toBe(4);
  });
});
