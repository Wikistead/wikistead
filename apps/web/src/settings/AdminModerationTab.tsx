import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  useAbuseFilterConfig, useUpdateAbuseFilterConfig, useGuestLimits, useUpdateGuestLimits,
  type GuestLimits,
} from "../data/queries";
import { notify } from "../ui/toast";
import { LoadFailed } from "../ui/LoadFailed";
import { Input } from "../ui/Input";
import { Textarea } from "../ui/Textarea";
import { SettingsSection } from "../ui/SettingsSection";
import { SettingsField } from "../ui/SettingsField";
import { SettingsSaveBar, useDirtyForm } from "../ui/SettingsSaveBar";
import { SettingsPane } from "./SettingsShell";
import { percentTextToRatio, ratioToPercentText } from "./moderation-percent";

// Moderation settings, protecting pages that people without an account can change. Defaults are
// all-permissive. The server re-checks admin on every read and write.
export function AdminModerationTab() {
  const { t } = useTranslation();
  return (
    <SettingsPane width="page" testId="admin-moderation" title={t("adminModeration.title")} description={t("adminModeration.body")}>
      <PublishChecksSection />
      <GuestLimitsSection />
    </SettingsPane>
  );
}

type FilterForm = { percent: string; words: string };

function PublishChecksSection() {
  const { t } = useTranslation();
  const { data, isLoading, isError, refetch } = useAbuseFilterConfig();
  const update = useUpdateAbuseFilterConfig();

  // After a failed load the form holds blank defaults, and saving would overwrite the stored settings.
  // The fields are disabled, and onSave refuses as well.
  const disabled = isLoading || isError;
  const initial = useMemo<FilterForm>(() => ({
    percent: ratioToPercentText(data?.shrinkRatio),
    words: (data?.bannedWords ?? []).join("\n"),
  }), [data]);
  const form = useDirtyForm<FilterForm>({
    initial,
    onSave: async (v) => {
      if (disabled) throw new Error("load failed");
      const shrinkRatio = percentTextToRatio(v.percent);
      if (shrinkRatio === undefined) throw new Error("invalid");
      const bannedWords = v.words.split("\n").map((w) => w.trim()).filter(Boolean);
      try {
        await update.mutateAsync({ shrinkRatio, bannedWords });
        notify.success(t("toast.saved"));
      } catch (e) {
        notify.error(t("toast.actionFailed"));
        throw e;
      }
    },
  });
  const ratio = percentTextToRatio(form.values.percent);
  const percentError = ratio === undefined ? t("adminModeration.percentInvalid") : undefined;
  const percentHint = ratio == null || ratio === undefined
    ? t("adminModeration.shrinkHintOff")
    : ratio === 1
      ? t("adminModeration.shrinkHintAny") // 0%: any shrink is refused; "more than 0%" reads badly
      : t("adminModeration.shrinkHintOn", { percent: form.values.percent.trim() });

  return (
    <SettingsSection heading={t("adminModeration.filterTitle")} description={t("adminModeration.filterBody")} testId="admin-moderation-filter">
      {/* A failed load must not look like an empty form ready to be saved over what is stored. */}
      {isError && <LoadFailed testId="admin-moderation-failed" onRetry={() => { void refetch(); }} />}

      <SettingsField label={t("adminModeration.shrinkLabel")} hint={percentHint} error={percentError}>
        {(p) => (
          <div className="flex items-center gap-2">
            <Input
              {...p}
              type="number" inputMode="decimal" min="0" max="99" step="1" data-testid="abuse-shrink-percent"
              className="w-28" value={form.values.percent}
              onChange={(e) => form.setField("percent", e.target.value)}
              placeholder={t("adminModeration.off")} disabled={disabled}
            />
            <span className="text-sm text-fg-dim" aria-hidden>%</span>
          </div>
        )}
      </SettingsField>

      <SettingsField label={t("adminModeration.wordsLabel")} hint={t("adminModeration.wordsHint")}>
        <Textarea
          rows={6} data-testid="abuse-banned-words" spellCheck={false} className="font-mono"
          value={form.values.words} onChange={(e) => form.setField("words", e.target.value)} disabled={disabled}
        />
      </SettingsField>

      <SettingsSaveBar form={{ ...form, save: () => (percentError ? Promise.resolve(false) : form.save()) }} testId="abuse" />
    </SettingsSection>
  );
}

// Guest caps, ordered by how often guests do each thing. Each count has a per-link and a
// per-anonymous-session cap. Attachment size is in MB (stored in bytes).
const COUNT_FIELDS = [
  "publishPerLink", "publishPerSession",
  "searchPerLink", "searchPerSession",
  "createPagePerLink", "createPagePerSession",
  "attachPerLink", "attachPerSession",
  "connectPerLink", "connectPerSession",
] as const satisfies readonly (keyof GuestLimits)[];
type LimitsForm = Record<keyof GuestLimits, string>;
const MAX_LIMIT = 1_000_000; // mirrors MAX_GUEST_LIMIT on the server
const MB = 1024 * 1024;
const MAX_ATTACH_MB = 100 * 1024; // mirrors MAX_GUEST_ATTACH_BYTES (100 GiB) on the server

/** "" = unlimited (null). A whole number 1..MAX_LIMIT is a cap, and anything else is invalid (undefined). */
export function parseLimit(text: string): number | null | undefined {
  const s = text.trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isInteger(n) && n > 0 && n <= MAX_LIMIT ? n : undefined;
}

/** The size field in MB: "" = unlimited (null). A positive number up to 100 GiB becomes whole bytes. */
export function parseMegabytes(text: string): number | null | undefined {
  const s = text.trim();
  if (s === "") return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_ATTACH_MB) return undefined;
  const bytes = Math.round(n * MB);
  return bytes > 0 ? bytes : undefined;
}
export function bytesToMegabytesText(bytes: number | null | undefined): string {
  return bytes == null ? "" : String(Math.round((bytes / MB) * 100) / 100);
}

function GuestLimitsSection() {
  const { t } = useTranslation();
  const { data, isLoading, isError, refetch } = useGuestLimits();
  const update = useUpdateGuestLimits();
  // The same guard as the section above: never save a form that was not loaded.
  const disabled = isLoading || isError;
  const initial = useMemo<LimitsForm>(() => {
    const out = {} as LimitsForm;
    for (const k of COUNT_FIELDS) out[k] = data?.limits[k] != null ? String(data.limits[k]) : "";
    out.attachMaxBytes = bytesToMegabytesText(data?.limits.attachMaxBytes);
    return out;
  }, [data]);
  const form = useDirtyForm<LimitsForm>({
    initial,
    onSave: async (v) => {
      if (disabled) throw new Error("load failed");
      const body = {} as GuestLimits;
      for (const k of COUNT_FIELDS) {
        const n = parseLimit(v[k]);
        if (n === undefined) throw new Error("invalid");
        body[k] = n;
      }
      const bytes = parseMegabytes(v.attachMaxBytes);
      if (bytes === undefined) throw new Error("invalid");
      // An untouched size field sends the stored bytes back unchanged, avoiding MB rounding.
      body.attachMaxBytes = v.attachMaxBytes === initial.attachMaxBytes ? (data?.limits.attachMaxBytes ?? null) : bytes;
      try {
        await update.mutateAsync(body);
        notify.success(t("toast.saved"));
      } catch (e) {
        notify.error(t("toast.actionFailed"));
        throw e;
      }
    },
  });
  const sizeInvalid = parseMegabytes(form.values.attachMaxBytes) === undefined;
  const invalid = sizeInvalid || COUNT_FIELDS.some((k) => parseLimit(form.values[k]) === undefined);

  return (
    <SettingsSection
      heading={t("adminModeration.guestTitle")}
      description={t("adminModeration.guestBody", { seconds: data?.windowSeconds ?? 60 })}
      testId="admin-guest-limits"
    >
      {isError && <LoadFailed testId="admin-guest-limits-failed" onRetry={() => { void refetch(); }} />}
      {COUNT_FIELDS.map((k) => (
        <SettingsField key={k} label={t(`adminModeration.limit_${k}`)}
          error={parseLimit(form.values[k]) === undefined ? t("adminModeration.limitInvalid") : undefined}>
          <Input
            type="number" inputMode="numeric" min="1" step="1" data-testid={`guest-limit-${k}`}
            className="w-32" value={form.values[k]} onChange={(e) => form.setField(k, e.target.value)}
            placeholder={t("adminModeration.unlimited")} disabled={disabled}
          />
        </SettingsField>
      ))}
      <SettingsField label={t("adminModeration.limit_attachMaxBytes")} hint={t("adminModeration.attachSizeHint")}
        error={sizeInvalid ? t("adminModeration.attachSizeInvalid") : undefined}>
        {(p) => (
          <div className="flex items-center gap-2">
            <Input
              {...p}
              type="number" inputMode="decimal" min="0" step="any" data-testid="guest-limit-attachMaxBytes"
              className="w-32" value={form.values.attachMaxBytes} onChange={(e) => form.setField("attachMaxBytes", e.target.value)}
              placeholder={t("adminModeration.unlimited")} disabled={disabled}
            />
            <span className="text-sm text-fg-dim" aria-hidden>MB</span>
          </div>
        )}
      </SettingsField>
      <SettingsSaveBar form={{ ...form, save: () => (invalid ? Promise.resolve(false) : form.save()) }} testId="guest-limits" />
    </SettingsSection>
  );
}
