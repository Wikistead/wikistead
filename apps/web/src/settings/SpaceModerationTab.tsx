import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useParams } from "react-router-dom";
import { Link2Off, ShieldAlert } from "lucide-react";
import { LoadFailed } from "../ui/LoadFailed";
import {
  useSpaceAbuseFilterConfig, useUpdateSpaceAbuseFilterConfig, type SpaceAbuseFilterResponseWithLinks,
} from "../data/queries";
import { notify } from "../ui/toast";
import { Input } from "../ui/Input";
import { Textarea } from "../ui/Textarea";
import { SettingsSection } from "../ui/SettingsSection";
import { SettingsField } from "../ui/SettingsField";
import { SettingsSaveBar, useDirtyForm } from "../ui/SettingsSaveBar";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { SettingsPane } from "./SettingsShell";
import { percentTextToRatio, ratioToPercent, ratioToPercentText } from "./moderation-percent";
import { ReviewQueue } from "../review/ReviewQueue";
import { useReviewQueue } from "../review/useReviewQueue";
import { ScrollBox } from "../ui/ScrollBox";

// Space moderation: the review queue scoped to this space, and the space's extra abuse rules on top of
// the workspace floor. The server enforces space#moderate, and a 403 is shown as a denial (never an empty queue).
export function SpaceModerationTab() {
  const { t } = useTranslation();
  const { spaceId } = useParams<{ spaceId: string }>();
  // Same query key as the queue's first render, so no extra request. Read only for a 403.
  const probe = useReviewQueue({ spaceId: spaceId ?? null, type: null, status: "pending" }, !!spaceId);
  const rules = useSpaceAbuseFilterConfig(spaceId);
  const noEditShareLink = !rules.isError && (rules.data as SpaceAbuseFilterResponseWithLinks | undefined)?.hasEditShareLink === false;
  const denied = (probe.error as { status?: number } | null)?.status === 403;

  return (
    <SettingsPane width="wide" testId="space-moderation" icon={ShieldAlert} title={t("moderation.title")} description={t("moderation.body")}>
      {denied ? (
        <p className="text-sm text-fg-dim" data-testid="moderation-denied">{t("moderation.denied")}</p>
      ) : (
        <>
          <SettingsSection
            heading={t("spaceModeration.queueTitle")}
            description={t("spaceModeration.queueBody")}
            testId="moderation-queue"
          >
            {/* Shown only once the read has succeeded. */}
            {noEditShareLink && (
              <p className="mb-3 mt-0 flex items-start gap-2 text-sm text-fg-dim" data-testid="moderation-no-edit-link">
                <Link2Off size={14} aria-hidden className="mt-0.5 flex-none" />
                <span>{t("spaceModeration.noEditLink")}</span>
              </p>
            )}
            {/* Scrolls internally so a long queue does not push the rules section off-screen. */}
            <ScrollBox data-testid="moderation-list">
              {spaceId && <ReviewQueue spaceId={spaceId} />}
            </ScrollBox>
          </SettingsSection>
          <SpaceAbuseFilterSection spaceId={spaceId} />
        </>
      )}
    </SettingsPane>
  );
}

type LayerForm = { percent: string; words: string };

// Per-space abuse rules: may add banned words or tighten the shrink guard, never weaken the tenant floor.
// A blank field inherits.
function SpaceAbuseFilterSection({ spaceId }: { spaceId: string | undefined }) {
  const { t } = useTranslation();
  const { data, isLoading, isError, refetch } = useSpaceAbuseFilterConfig(spaceId);
  const showAbuseFilterSkeleton = useDelayedFlag(isLoading);
  const update = useUpdateSpaceAbuseFilterConfig(spaceId);
  const initial = useMemo<LayerForm>(() => ({
    percent: ratioToPercentText(data?.space.shrinkRatio),
    words: (data?.space.bannedWords ?? []).join("\n"),
  }), [data]);
  const form = useDirtyForm<LayerForm>({
    initial,
    onSave: async (v) => {
      if (!data) throw new Error("not loaded");
      const shrinkRatio = percentTextToRatio(v.percent);
      if (shrinkRatio === undefined) throw new Error("invalid");
      const list = v.words.split("\n").map((w) => w.trim()).filter(Boolean);
      try {
        await update.mutateAsync({ shrinkRatio, bannedWords: list.length ? list : null });
        notify.success(t("toast.saved"));
      } catch (e) {
        notify.error(t("toast.actionFailed"));
        throw e;
      }
    },
  });
  const percentError = percentTextToRatio(form.values.percent) === undefined ? t("spaceModeration.percentInvalid") : undefined;
  const pct = (ratio: number | null) => {
    const p = ratioToPercent(ratio);
    if (p == null) return t("spaceModeration.off");
    return p === 0 ? t("spaceModeration.percentAny") : t("spaceModeration.percentValue", { percent: p });
  };

  const heading = t("spaceModeration.abuseTitle");
  if (isLoading) {
    return (
      <SettingsSection heading={heading} testId="space-abuse-filter-skeleton">
        {showAbuseFilterSkeleton && <PanelRowsSkeleton rows={3} />}
      </SettingsSection>
    );
  }
  // A 403 is already handled by the outer tab, so any error here is a real failure.
  if (isError) {
    return (
      <SettingsSection heading={heading} testId="space-abuse-filter">
        <LoadFailed testId="space-abuse-filter-failed" onRetry={() => { void refetch(); }} />
      </SettingsSection>
    );
  }
  if (!data) return null;
  const floor = data.tenantFloor;

  return (
    <SettingsSection heading={heading} description={t("spaceModeration.abuseBody")} testId="space-abuse-filter">
      <p className="mb-4 mt-0 text-xs text-fg-dim" data-testid="space-abuse-floor">
        {t("spaceModeration.tenantFloor", { ratio: pct(floor.shrinkRatio), count: floor.bannedWords.length })}
      </p>

      <SettingsField label={t("spaceModeration.shrinkLabel")} hint={t("spaceModeration.shrinkHint")} error={percentError}>
        {(p) => (
          <div className="flex items-center gap-2">
            <Input
              {...p}
              type="number" inputMode="decimal" min="0" max="99" step="1" data-testid="space-abuse-shrink-percent"
              className="w-28" value={form.values.percent} onChange={(e) => form.setField("percent", e.target.value)}
              placeholder={t("spaceModeration.inherit")} disabled={form.saving}
            />
            <span className="text-sm text-fg-dim" aria-hidden>%</span>
          </div>
        )}
      </SettingsField>

      <SettingsField label={t("spaceModeration.wordsLabel")} hint={t("spaceModeration.wordsHint")}>
        <Textarea
          rows={5} data-testid="space-abuse-words" spellCheck={false} className="font-mono"
          value={form.values.words} onChange={(e) => form.setField("words", e.target.value)} disabled={form.saving}
        />
      </SettingsField>

      <p className="mb-0 mt-3 text-xs text-fg-dim" data-testid="space-abuse-effective">
        {t("spaceModeration.effective", { ratio: pct(data.effective.shrinkRatio), count: data.effective.bannedWords.length })}
      </p>

      <SettingsSaveBar form={{ ...form, save: () => (percentError ? Promise.resolve(false) : form.save()) }} testId="space-abuse" />
    </SettingsSection>
  );
}
