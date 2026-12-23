import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { Button } from "../ui/Button";
import { NoticeBand } from "../ui/NoticeBand";
import { useSeatsPreview, type SeatChangeAmounts } from "../data/queries";
import { formatMoney } from "./AdminBillingTab";

// Seats are charged on acceptance. Sending charges nothing. This only previews the cost, and the purchase happens in
// `enrolUnderSeatCap` on the server.
export function InviteSeatTopUp({
  neededQuantity,
  shortfall,
  pendingInvitesCount,
  recipients = 1,
  disabled,
  sending,
  onConfirmed,
  onCancel,
}: {
  /** The seat quantity to preview: current seatQuantity + shortfall. */
  neededQuantity: number;
  /** How many more seats this workspace is short overall, for the headline count. */
  shortfall: number;
  /** Pending invites already counted in `shortfall`, named in the headline so the totals add up. */
  pendingInvitesCount: number;
  /** How many addresses the invite dialog holds right now (the batch this confirm sends). */
  recipients?: number;
  /** True while the email field is empty. */
  disabled: boolean;
  /** The caller's in-flight send state. Disables the confirm button to prevent double submits. */
  sending: boolean;
  /** The caller's invite-creation call. No billing happens here. */
  onConfirmed: () => void | Promise<void>;
  /** The admin backed out of the confirmation. */
  onCancel: () => void;
}) {
  const { t, i18n } = useTranslation();
  const preview = useSeatsPreview();
  // Whether the confirmation step is open. Until then no preview call has been made.
  const [confirming, setConfirming] = useState(false);
  const [amounts, setAmounts] = useState<SeatChangeAmounts | null>(null);
  // Any preview failure. `seat_floor` cannot occur: the requested quantity is never below the active
  // member count.
  const [previewError, setPreviewError] = useState(false);

  const runPreview = () => {
    setPreviewError(false);
    preview.mutate({ quantity: neededQuantity }, {
      onSuccess: (r) => { if (r) setAmounts(r); },
      onError: () => { setPreviewError(true); },
    });
  };

  // The preview is fetched only on this click, never on mount or while typing.
  const startConfirm = () => {
    setConfirming(true);
    runPreview();
  };

  // Close any open confirmation when its inputs change, so a stale total is never shown.
  useEffect(() => {
    setConfirming(false);
    setAmounts(null);
    setPreviewError(false);
  }, [neededQuantity, disabled, recipients]);

  const doConfirm = () => {
    void onConfirmed();
  };

  const cancelConfirm = () => {
    setConfirming(false);
    setAmounts(null);
    setPreviewError(false);
    onCancel();
  };

  // Once seats are short the panel always renders something: empty field, loading, or failed.
  const previewLoading = confirming && preview.isPending && !amounts && !previewError;

  // Per-seat price: seats use a flat unit amount, so the previewed total divided by quantity.
  const perSeatAmount = amounts ? Math.round(amounts.newRecurringAmount / amounts.quantity) : 0;

  // `shortfall` includes pending invites, so name them when there are any. Several recipients get the
  // plural wording.
  const many = recipients > 1;
  const seatsNeededKey = many
    ? (pendingInvitesCount > 0 ? "members.inviteSeatsNeededManyWithPending" : "members.inviteSeatsNeededMany")
    : (pendingInvitesCount > 0 ? "members.inviteSeatsNeededWithPending" : "members.inviteSeatsNeeded");
  const seatsNeededNoRecipientKey = pendingInvitesCount > 0
    ? "members.inviteSeatsNeededNoRecipientWithPending" : "members.inviteSeatsNeededNoRecipient";
  const seatsNeededArgs = { count: shortfall, pending: pendingInvitesCount, recipients };

  return (
    <div className="mt-2" data-testid="invite-seats-topup" aria-disabled={disabled}>
      {/* No recipient yet, so the copy must not say "this person". */}
      {disabled && (
        <NoticeBand kind="info" title={t(seatsNeededNoRecipientKey, seatsNeededArgs)} testId="invite-seats-pending-email" className="mt-2">
          {t("members.inviteSeatsPendingEmail")}
        </NoticeBand>
      )}
      {/* Before the admin asks for a preview: no amount shown yet. */}
      {!disabled && !confirming && (
        <NoticeBand kind="info" title={t(seatsNeededKey, seatsNeededArgs)} testId="invite-seats-start" className="mt-2">
          <Button variant="primary" size="sm" onClick={startConfirm} data-testid="invite-seats-add-start">
            {t("members.inviteSeatsPreviewButton")}
          </Button>
        </NoticeBand>
      )}
      {previewLoading && (
        <NoticeBand kind="info" title={t(seatsNeededKey, seatsNeededArgs)} testId="invite-seats-preview-loading" className="mt-2">
          {t("members.inviteSeatsPreviewLoading")}
        </NoticeBand>
      )}
      {confirming && previewError && (
        <NoticeBand kind="danger" title={t("members.inviteSeatsPreviewFailedTitle")} testId="invite-seats-preview-failed" className="mt-2">
          <p className="m-0">{t("members.inviteSeatsPreviewFailed")}</p>
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <Button variant="default" size="sm" onClick={runPreview} data-testid="invite-seats-preview-retry">
              {t("members.inviteSeatsPreviewRetry")}
            </Button>
            <Link to="/admin/billing" data-testid="invite-seats-preview-billing-link">
              {t("members.inviteSeatsPreviewBillingLink")}
            </Link>
          </div>
        </NoticeBand>
      )}
      {confirming && amounts && (
        <NoticeBand kind="info" title={t(seatsNeededKey, seatsNeededArgs)} testId="invite-seats-needed" className="mt-2">
          <div className="text-sm">
            {amounts.trial ? (
              <p className="m-0 text-fg-dim">{t("billing.seatsChangeTrialNote")}</p>
            ) : (
              <p className="m-0 text-fg-dim" data-testid="invite-seats-amount">
                {t(many ? "members.inviteSeatsWillBeAddedOnJoinEach" : "members.inviteSeatsWillBeAddedOnJoin", { amount: formatMoney(perSeatAmount, amounts.currency, i18n.language) })}
              </p>
            )}
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <Button variant="primary" size="sm" disabled={disabled || sending} onClick={doConfirm} data-testid="invite-seats-add-confirm">
                {sending && <Loader2 size={14} className="animate-spin" />}
                {t("members.inviteSeatsConfirmButton")}
              </Button>
              <Button variant="default" size="sm" onClick={cancelConfirm} data-testid="invite-seats-add-cancel">
                {t("billing.seatsChangeCancelButton")}
              </Button>
            </div>
          </div>
        </NoticeBand>
      )}
    </div>
  );
}
