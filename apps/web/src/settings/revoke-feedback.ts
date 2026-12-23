// Toasts for revoke/unassign. `stillCovered` (200) and `still_covered` (409) mean another assignment still
// grants the capability, so don't report a plain success.
import type { RevokeOutcome } from "../data/queries";
import { ApiError } from "../data/apiClient";
import { capRoleName } from "./role-nouns";
import { notify } from "../ui/toast";

type T = (key: string, options?: Record<string, unknown>) => string;

// Names the covering roles. Raw capability ids ("view", "edit") are never shown.
const viaLabel = (vias: (string | undefined)[], t: T): string =>
  [...new Set(vias.filter((v): v is string => !!v).map((v) => capRoleName(v, t)))].join(", ");

// The server omits the role name when the caller may not read role definitions on this resource.
export function notifyRevokeOutcome(t: T, data: RevokeOutcome | null | undefined): void {
  const covered = data?.stillCovered ?? [];
  if (covered.length === 0) {
    notify.success(t("toast.accessRevoked"));
    return;
  }
  const via = viaLabel(covered.map((c) => c.via), t);
  notify.info(via ? t("toast.accessRevokedStillCovered", { via }) : t("toast.accessRevokedStillCoveredUnnamed"));
}

// A `still_covered` 409 gets its own message. Anything else is the generic failure.
export function notifyRevokeError(t: T, err: unknown): void {
  if (err instanceof ApiError && err.code === "still_covered") {
    const via = viaLabel(err.coveredBy ?? [], t);
    notify.error(via ? t("toast.accessRevokeCovered", { via }) : t("toast.accessRevokeCoveredUnnamed"));
    return;
  }
  notify.error(t("toast.actionFailed"));
}
