import { useTranslation } from "react-i18next";
import { Lock } from "lucide-react";
import { useEntitlements } from "../data/queries";
import { UpgradeAction } from "../ui/UpgradeAction";
import { planLabelKey } from "../ui/upgrade-path";

// The SAML row on a plan without SAML SSO: lock, required plan and upgrade action.
const LEVER = "samlSso";

export function SamlLockedBadge() {
  const { t } = useTranslation();
  const entitlements = useEntitlements();
  // On a failed read the copy falls back to "not on your plan".
  const planKey = planLabelKey(entitlements.data?.requiredPlans?.[LEVER]);
  return (
    <span className="flex flex-none items-center gap-2 text-xs text-fg-dim">
      <span className="flex items-center gap-1" data-testid="sign-in-method-blocked">
        <Lock size={12} aria-hidden />{planKey ? t("upgrade.needsPlan", { plan: t(planKey) }) : t("adminAuth.method_unentitled")}
      </span>
      <UpgradeAction testId="sign-in-method-saml-upgrade" />
    </span>
  );
}
