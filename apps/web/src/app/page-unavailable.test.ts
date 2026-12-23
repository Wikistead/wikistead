// /p/:pageId shows a retryable "unavailable" state on server errors instead of "not found". A page
// the viewer may not see still reads as "not found" so its existence isn't revealed.
// The predicates run against real `ApiError`s.
import { describe, it, expect } from "vitest";
import { isServerFaultError, loadVerdict, HttpStatusError } from "./serverFault";
import { ApiError } from "../data/apiClient";

describe("page load failures", () => {
  it("isServerFaultError handles ApiError and HttpStatusError", () => {
    // instanceof is unreliable across module copies, so the predicate reads `.status` structurally.
    expect(isServerFaultError(new ApiError(404, "/pages/x", "not found")), "404 is not a server fault").toBe(false);
    expect(isServerFaultError(new ApiError(403, "/pages/x", "forbidden")), "403 is not a server fault").toBe(false);
    expect(isServerFaultError(new ApiError(502, "/pages/x", "bad gateway"))).toBe(true);
    expect(isServerFaultError(new ApiError(500, "/pages/x", "boom"))).toBe(true);
    expect(isServerFaultError(new HttpStatusError(502)), "HttpStatusError").toBe(true);
    expect(isServerFaultError(new TypeError("Failed to fetch")), "network failure").toBe(true);
    expect(isServerFaultError(null), "null error").toBe(true);
  });

  it("loadVerdict handles ApiError", () => {
    expect(loadVerdict(false, undefined)).toBe("ok");
    expect(loadVerdict(true, new ApiError(502, "/pages/x", "bad gateway"))).toBe("unavailable");
    expect(loadVerdict(true, new ApiError(404, "/pages/x", "not found")), "404 stays not found").toBe("notfound");
    expect(loadVerdict(true, new ApiError(403, "/pages/x", "forbidden")), "403 reads as not found").toBe("notfound");
  });
});
