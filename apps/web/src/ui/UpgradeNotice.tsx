import { useTranslation } from "react-i18next";
import { shouldShowUpgradeAffordance, type DisclosureKind, type ViewerRole } from "./upgrade-affordance";
import { NoticeBand } from "./NoticeBand";
import { UpgradeAction } from "./UpgradeAction";
import { planLabelKey } from "./upgrade-path";
import { useEntitlements } from "../data/queries";

// The only client-side upgrade notice for lost access. shouldShowUpgradeAffordance decides: an authz
// failure (or no kind) shows nothing, so existence is not revealed. An entitlement failure shows it to
// owners and admins only. `lever` names the required plan.
export function UpgradeNotice({
  kind,
  isAdmin,
  testId = "upgrade-notice",
  title,
  body,
  lever,
}: {
  kind: DisclosureKind | null;
  isAdmin: boolean;
  testId?: string;
  title?: string;
  body?: string;
  /** The entitlement lever this notice is about (e.g. "scim"). Its required plan is named when the server knows it. */
  lever?: string;
}) {
  const { t } = useTranslation();
  const ent = useEntitlements();
  const role: ViewerRole = isAdmin ? "admin" : "member";
  if (!kind || !shouldShowUpgradeAffordance(kind, role)) return null;
  const planKey = planLabelKey(lever ? ent.data?.requiredPlans?.[lever] : null);
  return (
    <NoticeBand kind="info" title={title ?? t("upgrade.title")} testId={testId} role="status" className="mb-5">
      <p className="m-0">{body ?? t("upgrade.body")}</p>
      {planKey && <p className="m-0 mt-1" data-testid={`${testId}-plan`}>{t("upgrade.needsPlan", { plan: t(planKey) })}</p>}
      <p className="m-0 mt-1"><UpgradeAction testId={`${testId}-action`} /></p>
    </NoticeBand>
  );
}
