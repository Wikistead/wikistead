import { UserPlus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/Button";
import { NoticeBand } from "../ui/NoticeBand";
import { UpgradeAction } from "../ui/UpgradeAction";
import { BILLING_PATH, planLabelKey } from "../ui/upgrade-path";
import { Link } from "react-router-dom";
import { DOCS_ORIGIN } from "../app/product-name";

/** The share-link guide: the way to bring people in without a seat. */
export const SHARE_LINKS_GUIDE = `${DOCS_ORIGIN}/guides/share-links/`;

// When seats are full and cannot be bought, invitations could never be accepted, so the button is
// hidden and InviteSeatsFull explains the plan limit, share links and the upgrade path instead.
export function InviteButton({ full, onOpen }: { full: boolean; onOpen: () => void }) {
  const { t } = useTranslation();
  if (full) return null;
  return (
    <Button variant="primary" size="sm" className="flex-1 sm:flex-none" data-testid="invite-open" onClick={onOpen}>
      <UserPlus size={14} aria-hidden />
      {t("members.inviteTitle")}
    </Button>
  );
}

export function InviteSeatsFull({ cap, plan, heldAtFloor, billingCustomer }: {
  cap: number;
  /** The lowest plan with room for more members (server requiredPlans.maxSeats), when named. */
  plan: string | undefined;
  /**
   * The plan sells seats but the workspace has no subscription (the operator set the plan), so no
   * purchase path is offered.
   */
  heldAtFloor: boolean;
  billingCustomer: boolean | null | undefined;
}) {
  const { t } = useTranslation();
  const planKey = planLabelKey(plan);
  const shareLinks = (
    <p className="m-0">
      {t("members.seatsFullShareLinks")}{" "}
      <a className="text-[var(--accent)]" href={SHARE_LINKS_GUIDE} target="_blank" rel="noopener noreferrer" data-testid="invite-seats-full-guide">{t("members.seatsFullShareLinksGuide")}</a>
    </p>
  );
  if (heldAtFloor) {
    return (
      <NoticeBand kind="info" testId="invite-seats-full" className="mb-4" title={t("members.seatsFullHeldTitle")}>
        <p className="m-0" data-testid="invite-seats-full-held">{t("members.seatsFullHeld")}</p>
        {shareLinks}
        {billingCustomer === true && (
          <p className="m-0 mt-1">
            <Link to={BILLING_PATH} className="text-[var(--accent)]" data-testid="invite-seats-full-billing">{t("billing.manage")}</Link>
          </p>
        )}
      </NoticeBand>
    );
  }
  return (
    <NoticeBand kind="info" testId="invite-seats-full" className="mb-4"
      title={cap === 1 ? t("members.seatsFullSoloTitle") : t("members.seatsFullTitle", { cap })}>
      {shareLinks}
      <p className="m-0 mt-1">
        {planKey ? t("members.seatsFullNeedsPlan", { plan: t(planKey) }) : t("members.seatsFullNeedsMore")}{" "}
        <UpgradeAction testId="invite-seats-full-action" />
      </p>
    </NoticeBand>
  );
}
