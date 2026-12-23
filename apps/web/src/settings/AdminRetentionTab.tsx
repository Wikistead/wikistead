import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight } from "lucide-react";
import { useRevisionRetention, useUpdateRevisionRetention } from "../data/queries";
import { ApiError } from "../data/apiClient";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { LoadFailed } from "../ui/LoadFailed";
import { notify } from "../ui/toast";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { SettingsField } from "../ui/SettingsField";
import { SettingsSaveBar, useDirtyForm } from "../ui/SettingsSaveBar";
import { SettingsPane } from "./SettingsShell";

// History retention limits (days, versions per page), which can only tighten the plan's. Saving deletes
// nothing: versions are trimmed on the next publish, and the day limit applies after a grace period.
type Values = { days: string; maxVersions: string };

/** Thrown by a save the form refused before sending. The reason is already on screen. */
class Refused extends Error {}

export function AdminRetentionTab() {
  const { t } = useTranslation();
  const q = useRevisionRetention();
  const showRetentionSkeleton = useDelayedFlag(q.isLoading);
  const update = useUpdateRevisionRetention();
  const [formError, setFormError] = useState<string | null>(null);
  const [graceOpen, setGraceOpen] = useState(false);

  const data = q.data;
  // Server values as form strings. useDirtyForm keeps in-progress edits when a background refetch arrives.
  const initial = useMemo<Values>(() => ({
    days: data?.days == null ? "" : String(data.days),
    maxVersions: data?.maxVersions == null ? "" : String(data.maxVersions),
  }), [data?.days, data?.maxVersions]);

  // Blank means "no additional restriction" (null on the wire). Anything else must be a positive whole number.
  const parse = (v: string): number | null | "bad" => {
    const trimmed = v.trim();
    if (trimmed === "") return null;
    const n = Number(trimmed);
    return Number.isInteger(n) && n > 0 ? n : "bad";
  };

  const save = async (values: Values) => {
    setFormError(null);
    const refuse = (msg: string): never => { setFormError(msg); throw new Refused(msg); };
    const d = data?.daysAxisAvailable ? parse(values.days) : null;
    const m = parse(values.maxVersions);
    if (d === "bad" || m === "bad") return refuse(t("adminRetention.invalid"));
    // Save is not a form submit, so the browser never checks `max`. Check the ceilings here.
    if (d != null && data?.daysCeiling != null && d > data.daysCeiling) refuse(t("adminRetention.tooHigh", { max: data.daysCeiling }));
    if (m != null && data && m > data.maxVersionsCeiling) refuse(t("adminRetention.tooHigh", { max: data.maxVersionsCeiling }));
    await new Promise<void>((resolve, reject) => {
      update.mutate(
        { ...(data?.daysAxisAvailable ? { days: d } : {}), maxVersions: m },
        {
          onSuccess: () => { notify.success(t("toast.saved")); resolve(); },
          // Plan-dependent refusals also refetch so the hints match the current plan. Typed values are kept.
          onError: (err) => {
            let msg = t("toast.actionFailed");
            let refetch = false;
            if (err instanceof ApiError && err.status === 400) {
              if (err.code === "not_integer") msg = t("adminRetention.invalid");
              else if (err.code === "no_days_axis") { msg = t("adminRetention.daysUnavailable"); refetch = true; }
              else if (err.code === "above_ceiling" && err.ceiling != null) { msg = t("adminRetention.tooHigh", { max: err.ceiling }); refetch = true; }
              else { msg = t("adminRetention.refused"); refetch = true; }
            }
            setFormError(msg);
            notify.error(msg);
            if (refetch) void q.refetch();
            reject(err);
          },
        },
      );
    });
  };

  const form = useDirtyForm<Values>({ initial, onSave: save });
  const invalid = formError ? true : undefined;

  return (
    <SettingsPane width="page" testId="admin-retention" title={t("adminRetention.title")} description={t("adminRetention.body")}>
      {q.isLoading && showRetentionSkeleton && <div className="mt-4"><PanelRowsSkeleton rows={2} testid="admin-retention-skeleton" /></div>}
      {/* Show the error, never an empty form. */}
      {q.isError && <LoadFailed testId="retention-failed" onRetry={() => { void q.refetch(); }} />}
      {data && (
        <>
          {data.daysAxisAvailable && (
            <SettingsField
              label={t("adminRetention.daysLabel")}
              hint={data.daysCeiling == null ? t("adminRetention.daysHintUnlimited") : t("adminRetention.daysHintUpTo", { max: data.daysCeiling })}
            >
              <Input inputSize="sm" type="number" min={1} value={form.values.days} onChange={(e) => form.setField("days", e.target.value)}
                max={data.daysCeiling ?? undefined} aria-invalid={invalid}
                placeholder={t("adminRetention.noLimit")} data-testid="retention-days" />
            </SettingsField>
          )}
          {data.daysAxisAvailable && data.days != null && data.deleteCutoffDays != null && (
            // The grace period details sit behind a disclosure.
            <div className="mt-1 text-xs text-fg-dim" data-testid="retention-cutoff">
              <p className="m-0">{t("adminRetention.cutoff", { days: data.days, cutoff: data.deleteCutoffDays })}</p>
              <Button variant="ghost" size="sm" className="-ml-2 mt-0.5" data-testid="retention-cutoff-more"
                aria-expanded={graceOpen} aria-controls="retention-cutoff-detail" onClick={() => setGraceOpen((v) => !v)}>
                <ChevronRight size={14} aria-hidden className={`transition-transform duration-150 ${graceOpen ? "rotate-90" : ""}`} />
                {t("adminRetention.cutoffMore")}
              </Button>
              {graceOpen && (
                // Old versions stay until the cutoff. Only widening or removing the limit before then keeps them.
                <p id="retention-cutoff-detail" className="m-0" data-testid="retention-cutoff-detail">
                  {t("adminRetention.cutoffVisible", { grace: data.deleteCutoffDays - data.days })}
                </p>
              )}
            </div>
          )}
          {!data.daysAxisAvailable && (
            <p className="m-0 text-sm text-fg-dim" data-testid="retention-days-unavailable">{t("adminRetention.daysUnavailable")}</p>
          )}

          <SettingsField className="mt-4" label={t("adminRetention.versionsLabel")} hint={t("adminRetention.versionsHint", { max: data.maxVersionsCeiling })}>
            <Input inputSize="sm" type="number" min={1} max={data.maxVersionsCeiling} value={form.values.maxVersions}
              onChange={(e) => form.setField("maxVersions", e.target.value)} aria-invalid={invalid}
              placeholder={t("adminRetention.versionsDefault", { max: data.maxVersionsCeiling })} data-testid="retention-versions" />
          </SettingsField>

          {formError && <p className="mb-0 mt-2 text-sm text-destructive" role="alert" data-testid="retention-form-error">{formError}</p>}
          {/* testId "retention" keeps the Save button's id `retention-save`. */}
          <SettingsSaveBar form={form} testId="retention" />
        </>
      )}
    </SettingsPane>
  );
}
