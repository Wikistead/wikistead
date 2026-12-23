import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAiCapability, useBillingStatus, useBillingUsage, useEntitlements, useCheckout, usePortal, useRedeemVoucher, type BillingGrant, useCustomDomains, useSeatsPreview, useChangeSeats, type UsageResource, type StorageUsage, type OpenDocumentsUsage, type SeatsUsage, type SeatChangeAmounts } from "../data/queries";
import { ApiError } from "../data/apiClient";
import { Button } from "../ui/Button";
import { notify } from "../ui/toast";
import { NoticeBand } from "../ui/NoticeBand";
import { LoadFailed } from "../ui/LoadFailed";
import { useDebouncedValue } from "../search/useDebouncedValue";
import { SettingsPane } from "./SettingsShell";
import { portalFailureKey, showManageBilling } from "./billing-portal";
import { aiUsageRow } from "./ai-usage-row";
import { Link } from "react-router-dom";
import { SALES_CONTACT_EMAIL } from "../app/product-name";

// Billing (/admin/billing, admin-only). With billing disabled (self-host) it is a Usage screen showing
// only what the deployment has used. With billing enabled it shows the plan, Upgrade (Checkout) and
// Manage billing (Customer Portal). Business is contact-sales. UsageSection does not flag any usage
// as too high, because that is a pricing decision.
function UsageSection({ resources: all }: { resources: UsageResource[] }) {
  const { t } = useTranslation();
  const ai = aiUsageRow(useAiCapability().data);
  const resources = all.filter((r) => !(r.resource === "ai.tokens" && ai === "hidden"));
  if (resources.length === 0) return null;
  const fmt = new Intl.NumberFormat();
  return (
    <div className="mt-4 border-t border-border pt-3" data-testid="billing-usage">
      <p className="m-0 mb-2 text-xs font-medium text-fg-dim">{t("billing.usageTitle")}</p>
      <div className="flex flex-col gap-1">
        {resources.map((r) => r.resource === "ai.tokens" && ai === "needsKey" ? (
          <div key={r.resource} className="flex items-baseline justify-between gap-3 text-sm" data-testid="billing-usage-ai-needs-key">
            <span className="text-fg-dim">{t([`billing.resource_${r.resource}`, "billing.resource_other"], { resource: r.resource })}</span>
            <span className="text-right">
              {t("billing.aiNeedsKey")}{" "}
              <Link to="/admin/ai" className="text-[var(--accent)]" data-testid="billing-usage-ai-settings">{t("billing.aiOpenSettings")}</Link>
            </span>
          </div>
        ) : (
          <div key={r.resource} className="flex items-baseline justify-between text-sm" data-testid={`billing-usage-${r.resource}`}>
            <span className="text-fg-dim">{t([`billing.resource_${r.resource}`, "billing.resource_other"], { resource: r.resource })}</span>
            <span>
              {/* `allowance: null` means unlimited, so it gets its own sentence with no number. */}
              {r.allowance === null
                ? t("billing.usedUnlimited", { used: fmt.format(r.used) })
                : t("billing.usedOf", { used: fmt.format(r.used), allowance: fmt.format(r.allowance) })}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

// Decimal (1000-based), matching the server's GB constant, so usage and allowance scale the same way.
function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n, i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${i === 0 ? v : v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

// Storage is a current total across all periods. `allowance: null` means counting-only, and
// uploads can still be rejected. The 90% mark applies to storage only (a resource allowance of 0 would
// trip it permanently).
function StorageSection({ storage }: { storage: StorageUsage | undefined }) {
  const { t } = useTranslation();
  if (!storage) return null;
  // Show the plan's limit whenever there is one. The 90% mark still uses only the enforced allowance.
  const shownLimit = storage.limit !== undefined ? storage.limit : storage.allowance;
  const nearLimit = storage.allowance !== null && storage.allowance > 0 && storage.used / storage.allowance >= 0.9;
  return (
    <div className="mt-4 border-t border-border pt-3" data-testid="billing-storage">
      <p className="m-0 mb-2 text-xs font-medium text-fg-dim">{t("billing.storageTitle")}</p>
      <div className="flex items-baseline justify-between text-sm" data-testid="billing-storage-used">
        <span className="text-fg-dim">{t("billing.storageLabel")}</span>
        <span>
          {shownLimit === null
            ? t("billing.storageUsedOnly", { used: formatBytes(storage.used) })
            : t("billing.usedOf", { used: formatBytes(storage.used), allowance: formatBytes(shownLimit) })}
        </span>
      </div>
      {nearLimit && (
        <NoticeBand kind="danger" title={t("billing.storageNearLimitTitle")} testId="billing-storage-warning" className="mt-2">
          {t("billing.storageNearLimit")}
        </NoticeBand>
      )}
    </div>
  );
}

// Documents open right now. `data === null` means TENANT_MAX_OPEN_DOCS is unset. `data.used === null`
// means the figure is unavailable (no collab pod reachable), which is shown as such. Never show it as 0.
function OpenDocumentsSection({ data }: { data: OpenDocumentsUsage | null }) {
  const { t } = useTranslation();
  if (!data) return null; // not configured on this deployment
  return (
    <div className="mt-4 border-t border-border pt-3" data-testid="collab-open-documents">
      <p className="m-0 mb-2 text-xs font-medium text-fg-dim">{t("billing.openDocumentsTitle")}</p>
      {data.used === null
        ? <span className="text-sm text-fg-dim">{t("billing.openDocumentsUnavailable")}</span>
        : <span className="text-sm">{t("billing.usedOf", { used: data.used, allowance: data.allowance })}</span>}
    </div>
  );
}

// Members counted now against seats paid for. Neither number is coerced to 0, or every new workspace
// would look over its cap. The banner shows only when both are known and members exceed seats.
export function SeatsSection({ data }: { data: SeatsUsage | null }) {
  const { t } = useTranslation();
  if (!data) return null;
  // Only a failed member count is unknown. A null seat quantity is normal on Free and Business.
  const unknown = data.billableMemberCount === null;
  const limit = data.seatLimit !== undefined ? data.seatLimit : data.seatQuantity;
  const unlimited = data.seatLimitSource === "unlimited";
  const belowActive = !unknown && data.seatQuantity !== null && data.billableMemberCount! > data.seatQuantity;
  return (
    <div className="mt-4 border-t border-border pt-3" data-testid="billing-seats">
      <p className="m-0 mb-2 text-xs font-medium text-fg-dim">{t("billing.seatsTitle")}</p>
      {unknown
        ? <span className="text-sm text-fg-dim" data-testid="billing-seats-unknown">{t("billing.seatsUnknown")}</span>
        : unlimited
          ? <span className="text-sm" data-testid="billing-seats-count">{t("billing.seatsUnlimited", { used: data.billableMemberCount })}</span>
          : limit === null || limit === undefined
            ? <span className="text-sm text-fg-dim" data-testid="billing-seats-unknown">{t("billing.seatsUnknown")}</span>
            : <span className="text-sm" data-testid="billing-seats-count">{t("billing.seatsOfLimit", { used: data.billableMemberCount, allowance: limit })}</span>}
      {belowActive && (
        <NoticeBand kind="danger" title={t("billing.seatsBelowActiveTitle")} testId="billing-seats-below-active-warning" className="mt-2">
          {t("billing.seatsBelowActive")}
        </NoticeBand>
      )}
    </div>
  );
}

// Minor units → locale currency string. Assumes a two-decimal currency (USD), so zero-decimal currencies
// such as JPY are not handled. Also used by the invite screen's add-a-seat panel.
export function formatMoney(amountMinor: number, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency: currency.toUpperCase() }).format(amountMinor / 100);
  } catch {
    return `${(amountMinor / 100).toFixed(2)} ${currency.toUpperCase()}`;
  }
}

// Debounce before a preview request, so a burst of typing makes one Stripe call. Exported for tests.
export const SEATS_PREVIEW_DEBOUNCE_MS = 400;

// Whether a settled quantity should be previewed: a positive whole number different from the current
// one. The input already clamps, but this is checked again where the request is sent.
export function shouldPreviewSeatChange(next: number, current: number): boolean {
  return next !== current && Number.isInteger(next) && next >= 1;
}

// Seat change form: previews the cost once the number settles, then confirms with one click. The server
// recomputes the amounts and never trusts the preview. `requestIdRef` drops replies for an outdated
// quantity, and the panel is hidden while `pending` so a stale total never sits next to a newer number.
function SeatsChangeForm({ current }: { current: SeatsUsage | null }) {
  const { t, i18n } = useTranslation();
  const preview = useSeatsPreview();
  const confirm = useChangeSeats();
  const [quantity, setQuantity] = useState<number | null>(null);
  const [amounts, setAmounts] = useState<SeatChangeAmounts | null>(null);
  const [floorError, setFloorError] = useState<{ activeMemberCount: number; mustRemove: number } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  // A confirmed increase awaiting 3D Secure or declined. Kept after the form resets, since the admin
  // still has to act on it.
  const [paymentPending, setPaymentPending] = useState<NonNullable<SeatChangeAmounts["payment"]> | null>(null);
  const requestIdRef = useRef(0);
  const currentSeatQuantity = current?.seatQuantity ?? null;

  const value = quantity ?? currentSeatQuantity ?? 1;
  const debouncedValue = useDebouncedValue(value, SEATS_PREVIEW_DEBOUNCE_MS);

  // Reset after cancel or a successful confirm. Bumping `requestIdRef` drops any reply still in flight.
  const cancelChange = () => {
    requestIdRef.current++;
    setQuantity(null);
    setAmounts(null);
    setFloorError(null);
    setPreviewing(false);
  };

  useEffect(() => {
    if (currentSeatQuantity == null) return;
    // Nothing to preview. Clear any panel left from an undone value.
    if (!shouldPreviewSeatChange(debouncedValue, currentSeatQuantity)) {
      setAmounts(null);
      setFloorError(null);
      setPreviewing(false);
      return;
    }
    const id = ++requestIdRef.current;
    setFloorError(null);
    setAmounts(null); // never show the previous total while this one is loading
    setPreviewing(true);
    preview.mutate({ quantity: debouncedValue }, {
      onSuccess: (r) => {
        if (requestIdRef.current !== id) return; // a newer quantity has since been requested
        setPreviewing(false);
        if (r) setAmounts(r);
      },
      onError: (err) => {
        if (requestIdRef.current !== id) return;
        setPreviewing(false);
        if (err instanceof ApiError && err.code === "seat_floor" && err.activeMemberCount != null && err.mustRemove != null) {
          setFloorError({ activeMemberCount: err.activeMemberCount, mustRemove: err.mustRemove });
        } else {
          notify.error(t("billing.seatsChangeFailed"));
        }
      },
    });
    // `preview`/`t` are stable per mount, so only the settled quantity should re-fire this.
  }, [debouncedValue, currentSeatQuantity]);

  if (currentSeatQuantity == null) return null;

  // Hide the panel while the typed value differs from the settled one, so Confirm never sits next to a
  // total for another quantity. The preview check avoids a "loading" panel right after cancel.
  const pending = value !== debouncedValue && shouldPreviewSeatChange(value, currentSeatQuantity);

  const doConfirm = () => {
    setPaymentPending(null);
    confirm.mutate({ quantity: value }, {
      onSuccess: (r) => {
        // Stripe keeps the change pending until the invoice is paid. The band below links to it.
        if (r?.payment) setPaymentPending(r.payment);
        else notify.success(t("billing.seatsChangeSuccess"));
        cancelChange();
      },
      onError: (err) => {
        if (err instanceof ApiError && err.code === "seat_floor" && err.activeMemberCount != null && err.mustRemove != null) {
          setFloorError({ activeMemberCount: err.activeMemberCount, mustRemove: err.mustRemove });
          setAmounts(null);
        } else {
          notify.error(t("billing.seatsChangeFailed"));
        }
      },
    });
  };

  // While `floorError` shows, the input is marked invalid and described by it. Same `!pending` gate as
  // the band, so the id is never referenced after the band unmounts.
  const floorErrorId = "billing-seats-floor-error-band";
  // The hosted invoice page handles confirmation or another card. Opens in a new tab, and the webhook
  // updates the count once Stripe applies the change.
  const invoiceLink = paymentPending?.hostedInvoiceUrl ? (
    <a
      href={paymentPending.hostedInvoiceUrl}
      target="_blank"
      rel="noopener noreferrer"
      className="mt-2 inline-block text-sm font-medium underline"
      data-testid="billing-seats-open-invoice"
    >
      {t("billing.seatsOpenInvoice")}
    </a>
  ) : null;
  const floorErrorShowing = !!floorError && !pending;

  return (
    <div className="mt-3" data-testid="billing-seats-change">
      <p className="m-0 mb-2 text-xs font-medium text-fg-dim">{t("billing.seatsChangeLabel")}</p>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <label htmlFor="seats-change-quantity" className="text-sm text-fg-dim">{t("billing.seatsChangeQuantityLabel")}</label>
        <input
          id="seats-change-quantity"
          type="number"
          min={1}
          value={value}
          data-testid="billing-seats-change-input"
          onChange={(e) => setQuantity(Math.max(1, Math.floor(Number(e.target.value) || 1)))}
          aria-describedby={floorErrorShowing ? floorErrorId : undefined}
          aria-invalid={floorErrorShowing}
          style={{ width: 72 }}
        />
        {(previewing || pending) && (
          <span className="text-sm text-fg-dim" data-testid="billing-seats-change-loading">{t("common.loading")}</span>
        )}
      </div>
      {/* 3D Secure is a step to take (info), while a decline is an error. */}
      {paymentPending?.status === "requires_action" && (
        <NoticeBand kind="info" title={t("billing.seatsPaymentActionTitle")} testId="billing-seats-payment-pending" className="mt-2">
          <p className="m-0">{t("billing.seatsPaymentAction")}</p>
          {invoiceLink}
        </NoticeBand>
      )}
      {paymentPending?.status === "requires_payment_method" && (
        <NoticeBand kind="danger" title={t("billing.seatsPaymentFailedTitle")} testId="billing-seats-payment-pending" className="mt-2">
          <p className="m-0">{t("billing.seatsPaymentFailed")}</p>
          {invoiceLink}
        </NoticeBand>
      )}
      {floorErrorShowing && (
        <NoticeBand id={floorErrorId} kind="danger" title={t("billing.seatsFloorErrorTitle")} testId="billing-seats-floor-error" className="mt-2">
          {t("billing.seatsFloorError", floorError)}
        </NoticeBand>
      )}
      {amounts && !pending && (
        <div className="mt-2 text-sm" data-testid="billing-seats-change-amounts">
          {amounts.trial ? (
            <p className="m-0 text-fg-dim">{t("billing.seatsChangeTrialNote")}</p>
          ) : (
            <>
              <p className="m-0 text-fg-dim">{t("billing.seatsChangeImmediateCharge", { amount: formatMoney(amounts.immediateAmount, amounts.currency, i18n.language) })}</p>
              {/* A decrease charges $0.00 today because Stripe issues a credit and no refund. Explain that. */}
              {amounts.quantity < amounts.previousQuantity && (
                <p className="m-0 text-fg-dim" data-testid="billing-seats-change-decrease-note">{t("billing.seatsChangeDecreaseNote")}</p>
              )}
            </>
          )}
          <p className="m-0 text-fg-dim">
            {t("billing.seatsChangeNewRecurring", {
              amount: formatMoney(amounts.newRecurringAmount, amounts.currency, i18n.language),
              interval: t(`billing.seatsChangeInterval_${amounts.interval}`),
            })}
          </p>
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <Button variant="primary" size="sm" disabled={confirm.isPending} onClick={doConfirm} data-testid="billing-seats-change-confirm">
              {t("billing.seatsChangeConfirmButton")}
            </Button>
            <Button variant="default" size="sm" onClick={cancelChange} data-testid="billing-seats-change-cancel">
              {t("billing.seatsChangeCancelButton")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

// A plan granted outside Stripe (voucher or operator). Dates are calendar days in the user's locale;
// once ended, both the end and the day features stop (end plus grace) are shown.
const VOUCHER_ERRORS = new Set(["voucher_not_found", "grant_active", "subscription_exists", "voucher_not_eligible", "voucher_already_redeemed", "voucher_rate_limited"]);

export function grantLine(grant: BillingGrant, t: (k: string | string[], o?: Record<string, unknown>) => string, locale: string, now = Date.now()): string {
  const day = (iso: string) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(iso));
  const plan = t([`billing.plan_${grant.plan}`, "billing.plan_free"]);
  const source = t(`billing.grantSource_${grant.source}`);
  if (!grant.endsAt) return t("billing.grantForever", { plan, source });
  if (Date.parse(grant.endsAt) <= now && grant.lapsesAt) return t("billing.grantEnded", { plan, date: day(grant.endsAt), kept: day(grant.lapsesAt) });
  return t("billing.grantUntil", { plan, date: day(grant.endsAt), source });
}

/** Whether "Subscribe to continue after <date>" applies: a dated Pro grant still running on a workspace that pays for nothing. */
export function offersGrantSubscribe(grant: BillingGrant | null | undefined, now = Date.now()): boolean {
  return !!grant && grant.plan === "pro" && !!grant.endsAt && Date.parse(grant.endsAt) > now && (grant.paidPlan ?? "free") === "free";
}

/** Whether the voucher field shows: no plan given and none paid for, or a given plan that has already ended. */
export function offersVoucher(plan: string, grant: BillingGrant | null | undefined, now = Date.now()): boolean {
  if (grant) return !!grant.endsAt && Date.parse(grant.endsAt) <= now && (grant.paidPlan ?? "free") === "free";
  return plan === "free";
}

function VoucherForm() {
  const { t } = useTranslation();
  const redeem = useRedeemVoucher();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim()) return;
    setError(null);
    redeem.mutate(code.trim(), {
      // The new plan line above is the confirmation (on screen, so no toast).
      onSuccess: () => { setCode(""); },
      onError: (err) => setError(err instanceof ApiError && err.code && VOUCHER_ERRORS.has(err.code) ? err.code : "other"),
    });
  };
  return (
    <form className="mt-4" data-testid="billing-voucher" onSubmit={submit}>
      <p className="m-0 mb-2 text-xs font-medium text-fg-dim">{t("billing.voucherTitle")}</p>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <label htmlFor="billing-voucher-code" className="text-sm text-fg-dim">{t("billing.voucherLabel")}</label>
        <input id="billing-voucher-code" data-testid="billing-voucher-input" value={code} autoComplete="off" spellCheck={false}
          onChange={(e) => setCode(e.target.value)} aria-invalid={error != null} style={{ width: 260 }} />
        <Button type="submit" variant="default" size="sm" disabled={redeem.isPending || !code.trim()} data-testid="billing-voucher-submit">{t("billing.voucherButton")}</Button>
      </div>
      {error && (
        <p className="mt-2 mb-0 text-sm text-[var(--danger)]" role="alert" data-testid="billing-voucher-error">{t(`billing.voucherError_${error}`)}</p>
      )}
    </form>
  );
}

export function AdminBillingTab() {
  const { t, i18n } = useTranslation();
  const status = useBillingStatus();
  const usage = useBillingUsage();
  const ent = useEntitlements();
  const checkout = useCheckout();
  const portal = usePortal();
  // What a downgrade takes away, said where the plan is changed.
  const domains = useCustomDomains();

  const plan = status.data?.plan ?? "free";
  const planLabel = t([`billing.plan_${plan}`, "billing.plan_free"]);

  const offers = status.data?.checkout ?? null;
  // 409 `subscription_exists`: another tab or admin already subscribed, or the webhook has not caught up.
  const [subscriptionExists, setSubscriptionExists] = useState(false);
  const goCheckout = (plan: string, interval?: "month" | "year") => checkout.mutate({ plan, ...(interval ? { interval } : {}) }, {
    onSuccess: (r) => { if (r?.url) window.location.href = r.url; },
    onError: (err) => {
      if (err instanceof ApiError && err.code === "subscription_exists") setSubscriptionExists(true);
      else notify.error(t("toast.actionFailed"));
    },
  });
  const goPortal = () => portal.mutate(undefined, {
    onSuccess: (r) => { if (r?.url) window.location.href = r.url; },
    onError: (err) => notify.error(t(portalFailureKey(err))),
  });

  if (status.isLoading) return <SettingsPane width="page" title={t("billing.title")}><p className="mt-0 text-sm text-fg-dim">{t("common.loading")}</p></SettingsPane>;

  // A failed status fetch must not fall through to the self-host branch below, which would hide the
  // plan and billing links from a paying workspace. Show the failure with a retry.
  if (status.isError) {
    return (
      <SettingsPane width="page" testId="admin-billing" title={t("billing.title")}>
        <LoadFailed testId="billing-status-failed" onRetry={() => { void status.refetch(); }} />
      </SettingsPane>
    );
  }

  // Billing disabled: titled "Usage", like the tab.
  if (!status.data?.billingEnabled) {
    return (
      <SettingsPane width="page" testId="admin-billing" title={t("adminNav.usage")}
        description={<span data-testid="billing-selfhosted">{t("billing.selfHosted")}</span>}>
        {/* A failed usage fetch shows a retryable failure instead of zero usage. */}
        {usage.isError ? (
          <LoadFailed testId="billing-usage-failed" onRetry={() => { void usage.refetch(); }} />
        ) : (
          <>
            <UsageSection resources={usage.data?.resources ?? []} />
            <StorageSection storage={usage.data?.storage} />
            <OpenDocumentsSection data={usage.data?.openDocuments ?? null} />
          </>
        )}
      </SettingsPane>
    );
  }

  return (
    <SettingsPane width="page" testId="admin-billing" title={t("billing.title")}>
      <p className="mt-0 text-sm text-fg-dim">{t("billing.currentPlan")} <strong data-testid="billing-plan">{planLabel}</strong></p>
      {status.data?.grant && (
        <p className="mt-0 text-sm text-fg-dim" data-testid="billing-grant">{grantLine(status.data.grant, t as never, i18n.language)}</p>
      )}
      <p className="mt-0 text-sm text-fg-dim">{t("billing.branding")}: {ent.data?.branding ? t("billing.included") : t("billing.notIncluded")}</p>

      <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
        {plan !== "pro" && plan !== "team" && (
          <Button variant="primary" size="sm" disabled={checkout.isPending} onClick={() => goCheckout("pro", "month")} data-testid="billing-upgrade">{t("billing.upgradePro")}</Button>
        )}
        {plan !== "pro" && plan !== "team" && offers?.intervals.includes("year") && (
          <Button variant="default" size="sm" disabled={checkout.isPending} onClick={() => goCheckout("pro", "year")} data-testid="billing-upgrade-yearly">{t("billing.upgradeProYearly")}</Button>
        )}
        {/* A dated Pro grant can be followed by a subscription that starts charging at the grant's end. */}
        {offersGrantSubscribe(status.data?.grant) && (
          <Button variant="primary" size="sm" disabled={checkout.isPending} onClick={() => goCheckout("pro", "month")} data-testid="billing-grant-subscribe">
            {t("billing.grantSubscribe", { date: new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(status.data!.grant!.endsAt!)) })}
          </Button>
        )}
        {/* The portal needs a billing customer. Without one it answers 409 (Free and operator-set plans). */}
        {showManageBilling(status.data?.billingCustomer) && (
          <Button variant="default" size="sm" disabled={portal.isPending} onClick={goPortal} data-testid="billing-manage">{t("billing.manage")}</Button>
        )}
      </div>
      {subscriptionExists && (
        <NoticeBand kind="danger" title={t("billing.subscriptionExistsTitle")} testId="billing-subscription-exists" className="mt-2">
          <p className="m-0">{t("billing.subscriptionExists")}</p>
        </NoticeBand>
      )}
      {offersGrantSubscribe(status.data?.grant) && (
        <p className="mt-2 text-sm text-fg-dim" data-testid="billing-grant-subscribe-note">
          {t("billing.grantSubscribeNote", { date: new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(status.data!.grant!.endsAt!)) })}
        </p>
      )}
      {offersVoucher(plan, status.data?.grant) && <VoucherForm />}
      {plan !== "pro" && plan !== "team" && offers?.trialDays ? (
        <p className="mt-2 text-sm text-fg-dim" data-testid="billing-trial-note">{t("billing.trialNote", { days: offers.trialDays })}</p>
      ) : null}
      {/* A downgrade releases custom domains, and getting one back means verifying ownership again.
          Named explicitly, since the plan change happens in Stripe's portal after this screen. */}
      {(domains.data?.length ?? 0) > 0 && (
        <p className="mt-4 text-sm text-fg-dim" data-testid="billing-domains-released">
          {t("billing.domainsAtRisk", { domains: (domains.data ?? []).map((d) => d.domain).join(", ") })}
        </p>
      )}
      {/* A failed usage fetch shows a failure. An empty state would hide the seat controls. */}
      {usage.isError ? (
        <LoadFailed testId="billing-usage-failed" onRetry={() => { void usage.refetch(); }} />
      ) : (
        <>
          <UsageSection resources={usage.data?.resources ?? []} />
          <StorageSection storage={usage.data?.storage} />
          <OpenDocumentsSection data={usage.data?.openDocuments ?? null} />
          <SeatsSection data={usage.data?.seats ?? null} />
          {/* Only Pro has a changeable seat_quantity. SeatsChangeForm also checks `seatQuantity != null`. */}
          {plan === "pro" && <SeatsChangeForm current={usage.data?.seats ?? null} />}
        </>
      )}
      {/* The note offers a way to contact sales, and does not contradict the yearly Pro button above. */}
      <p className="mt-0 text-sm text-fg-dim" style={{ marginTop: 16 }} data-testid="billing-team-note">
        {t("billing.teamNote")}{" "}
        <a className="text-[var(--accent)]" href={`mailto:${SALES_CONTACT_EMAIL}`} data-testid="billing-team-contact">{t("billing.teamContact", { email: SALES_CONTACT_EMAIL })}</a>
      </p>
    </SettingsPane>
  );
}
