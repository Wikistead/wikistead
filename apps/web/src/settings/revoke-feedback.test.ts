// Revoke toasts report when access remains through another assignment: 200 with `stillCovered`, or
// 409 `still_covered` when nothing would change.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { notifyRevokeOutcome, notifyRevokeError } from "./revoke-feedback";
import { ApiError } from "../data/apiClient";
import { notify } from "../ui/toast";

vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

// Echoes the key and `via`, enough to check the chosen message and the covering name.
const t = (key: string, opts?: Record<string, unknown>) => (opts?.via ? `${key}:${opts.via}` : key);

beforeEach(() => vi.clearAllMocks());

describe("revoke feedback", () => {
  it("shows a plain success when access was removed", () => {
    notifyRevokeOutcome(t, { removed: true, stillCovered: [] });
    expect(notify.success).toHaveBeenCalledWith("toast.accessRevoked");
    expect(notify.info).not.toHaveBeenCalled();
  });

  it("names the assignment that still grants access", () => {
    notifyRevokeOutcome(t, { removed: true, stillCovered: [{ capability: "view", via: "proofreader" }] });
    expect(notify.info).toHaveBeenCalledWith("toast.accessRevokedStillCovered:proofreader");
    expect(notify.success).not.toHaveBeenCalled();
  });

  it("lists each covering assignment once", () => {
    notifyRevokeOutcome(t, {
      removed: true,
      stillCovered: [{ capability: "view", via: "roleA" }, { capability: "comment", via: "roleA" }, { capability: "edit", via: "roleB" }],
    });
    expect(notify.info).toHaveBeenCalledWith("toast.accessRevokedStillCovered:roleA, roleB");
  });

  it("names what to remove instead on a 409", () => {
    const err = new ApiError(409, "/pages/p/access", "still granted by another assignment");
    err.code = "still_covered";
    err.coveredBy = ["proofreader"];
    notifyRevokeError(t, err);
    expect(notify.error).toHaveBeenCalledWith("toast.accessRevokeCovered:proofreader");
  });

  it("uses the generic message for other failures", () => {
    notifyRevokeError(t, new ApiError(403, "/pages/p/access", "forbidden"));
    expect(notify.error).toHaveBeenCalledWith("toast.actionFailed");
  });

  it("treats a missing body as a plain success", () => {
    notifyRevokeOutcome(t, null);
    expect(notify.success).toHaveBeenCalledWith("toast.accessRevoked");
  });

  it("names a built-in coverer by its localized role name", () => {
    notifyRevokeOutcome(t, { removed: true, stillCovered: [{ capability: "view", via: "view" }] });
    expect(notify.info).toHaveBeenCalledWith("toast.accessRevokedStillCovered:roleNames.viewer");
  });

  // The server omits `via` when the caller may not read role definitions.
  it("says access remains when no name is given", () => {
    notifyRevokeOutcome(t, { removed: true, stillCovered: [{ capability: "view" }] });
    expect(notify.info).toHaveBeenCalledWith("toast.accessRevokedStillCoveredUnnamed");
    expect(notify.success).not.toHaveBeenCalled();
  });

  it("uses the unnamed message for a 409 without names", () => {
    const err = new ApiError(409, "/pages/p/access", "still granted by another assignment");
    err.code = "still_covered";
    err.coveredBy = [];
    notifyRevokeError(t, err);
    expect(notify.error).toHaveBeenCalledWith("toast.accessRevokeCoveredUnnamed");
  });
});
