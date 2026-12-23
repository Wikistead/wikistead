import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  useAiProviderConfig, useUpdateAiProviderConfig, useDeleteAiProviderConfig,
  useAdminAiSettings, useUpdateAdminAiSettings, useAiCapability, useEntitlements,
  type AiProvider,
} from "../data/queries";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { SwitchRow } from "../ui/Switch";
import { ConfirmDialog } from "../ui/dialogs";
import { LoadFailed } from "../ui/LoadFailed";
import { notify } from "../ui/toast";
import { SettingsField } from "../ui/SettingsField";
import { SettingsSaveBar, useDirtyForm, type DirtyForm } from "../ui/SettingsSaveBar";
import { SettingsSection } from "../ui/SettingsSection";
import { SettingsPane } from "./SettingsShell";
import { problemMessage, problemToast } from "../data/problem-message";

type Connection = { provider: AiProvider; model: string; baseUrl: string };
const EMPTY: Connection = { provider: "anthropic", model: "", baseUrl: "" };

/** Thrown by a save the form refused before sending. The reason is already on screen. */
class Refused extends Error {}

// The workspace's BYOK AI connection and consent toggle (admin only). The connection saves as a whole,
// since a provider change needs a new key. Consent saves immediately.
export function AdminAiTab() {
  const { t } = useTranslation();
  const config = useAiProviderConfig();
  const settings = useAdminAiSettings();
  const capability = useAiCapability();
  const ent = useEntitlements(); // whether this install is self-hosted
  const update = useUpdateAiProviderConfig();
  const del = useDeleteAiProviderConfig();
  const updateSettings = useUpdateAdminAiSettings();

  // Write-only, so it starts blank and blank keeps the stored key. Separate from the connection form
  // because any typed key is an unsaved change.
  const [apiKey, setApiKey] = useState("");
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const hasConfig = config.data != null;
  const saved = config.data;
  // The stored config. A background refetch updates the form only while it has no unsaved edits.
  const initial = useMemo<Connection>(
    () => (saved ? { provider: saved.provider, model: saved.model, baseUrl: saved.baseUrl ?? "" } : EMPTY),
    [saved],
  );

  // A hosted deployment never offers `openai-compatible`. Self-hosted reads the operator's flag from `/ai/capability`.
  const showCustomEndpoint = ent.data?.selfHosted === true;
  const customEndpointEnabled = capability.data?.customEndpointAllowed === true;

  const save = (v: Connection) => {
    setFormError(null);
    const compatible = v.provider === "openai-compatible";
    if (!v.model.trim()) { setFormError(t("adminAi.modelRequired")); throw new Refused(); }
    if (compatible && !v.baseUrl.trim()) { setFormError(t("adminAi.baseUrlRequired")); throw new Refused(); }
    return new Promise<void>((resolve, reject) => {
      update.mutate(
        { provider: v.provider, model: v.model.trim(), ...(apiKey ? { apiKey } : {}), ...(compatible ? { baseUrl: v.baseUrl.trim() } : {}) },
        {
          onSuccess: () => { notify.success(t("toast.saved")); setApiKey(""); resolve(); },
          // Translate the refusal from its code so the server's English text is not shown.
          onError: (err) => { setFormError(problemMessage(err, t)); reject(err); },
        },
      );
    });
  };
  const connection = useDirtyForm<Connection>({ initial, onSave: save });
  const { provider, model, baseUrl } = connection.values;
  const isCompatible = provider === "openai-compatible";
  // A typed key counts as unsaved. `error` stays null because the refusal is shown under the fields.
  const form: Pick<DirtyForm<unknown>, "dirty" | "saving" | "error" | "save" | "reset" | "isDirty"> = {
    dirty: connection.dirty || apiKey !== "",
    saving: connection.saving || update.isPending,
    error: null,
    save: connection.save,
    reset: () => { connection.reset(); setApiKey(""); setFormError(null); },
    isDirty: () => connection.isDirty() || apiKey !== "",
  };

  // Mirrors the server's `destinationChanged`: a stored key never carries over to a new provider or base
  // URL.
  const requestBaseUrl = isCompatible ? baseUrl.trim() || null : null;
  const destinationChanged =
    hasConfig && (config.data!.provider !== provider || (config.data!.baseUrl ?? null) !== requestBaseUrl);

  const onRemove = () => {
    del.mutate(undefined, {
      onSuccess: () => {
        notify.success(t("toast.saved"));
        // Drop any edits. The refetched (now empty) config then resets the form to its empty state.
        connection.reset(); setApiKey(""); setFormError(null);
      },
      onError: problemToast(t),
    });
    setConfirmingRemove(false);
  };

  const onToggle = (enabled: boolean) =>
    updateSettings.mutate(enabled, { onError: problemToast(t) });

  // Status line naming which condition is unmet, from the same useAiCapability members use. A failed
  // read shows no line.
  const status = (() => {
    if (capability.isError) return null;
    const cap = capability.data;
    if (!cap) return null;
    if (!cap.entitled) return { text: t("adminAi.statusPlanBlocked"), tone: "warn" as const };
    if (!cap.configured && hasConfig) return { text: t("adminAi.statusDeploymentBlocked"), tone: "warn" as const };
    if (cap.configured && !cap.tenantEnabled) return { text: t("adminAi.statusToggleBlocked"), tone: "warn" as const };
    if (cap.available) return { text: t("adminAi.statusAvailable"), tone: "ok" as const };
    return null;
  })();

  // A failed config read is not "unconfigured": showing the form could overwrite the stored config.
  if (config.isError) {
    return (
      <SettingsPane width="page" testId="admin-ai" title={t("adminAi.title")} description={t("adminAi.body")}>
        <LoadFailed testId="admin-ai-failed" variant="page" onRetry={() => { void config.refetch(); }} />
      </SettingsPane>
    );
  }

  return (
    <SettingsPane width="page" testId="admin-ai" title={t("adminAi.title")} description={t("adminAi.body")}>

      {status && (
        <p
          className={`mb-6 mt-0 rounded-md border px-3 py-2 text-sm ${status.tone === "ok" ? "border-[var(--accent)] text-foreground" : "border-[var(--warning,var(--border))] text-fg-dim"}`}
          data-testid="ai-status"
        >
          {status.text}
        </p>
      )}

      <SettingsSection heading={t("adminAi.connectionTitle")}>
        <SettingsField label={t("adminAi.providerLabel")}>
          {(field) => (
            <Select
              {...field}
              value={provider}
              onChange={(v) => connection.setField("provider", v as AiProvider)}
              testId="ai-provider"
              size="sm"
              options={[
                { value: "anthropic", label: t("adminAi.providerAnthropic") },
                { value: "openai", label: t("adminAi.providerOpenai") },
                { value: "gemini", label: t("adminAi.providerGemini") },
                // Hidden when hosted. Self-hosted shows it disabled with a reason until the operator allows it.
                ...(showCustomEndpoint
                  ? [{
                      value: "openai-compatible",
                      label: t("adminAi.providerOpenaiCompatible"),
                      disabled: !customEndpointEnabled,
                      ...(customEndpointEnabled ? {} : { hint: t("adminAi.customEndpointDisabledHint") }),
                    }]
                  : []),
              ]}
            />
          )}
        </SettingsField>
        {showCustomEndpoint && !customEndpointEnabled && (
          <p className="mb-0 mt-1 text-xs text-fg-dim" data-testid="ai-custom-endpoint-disabled-reason">
            {t("adminAi.customEndpointDisabledHint")}
          </p>
        )}

        <SettingsField className="mt-4" label={t("adminAi.modelLabel")}>
          <Input inputSize="sm" value={model} onChange={(e) => connection.setField("model", e.target.value)}
            placeholder={t("adminAi.modelPlaceholder")} data-testid="ai-model" />
        </SettingsField>

        {isCompatible && (
          <SettingsField label={t("adminAi.baseUrlLabel")}>
            <Input inputSize="sm" value={baseUrl} onChange={(e) => connection.setField("baseUrl", e.target.value)}
              placeholder={t("adminAi.baseUrlPlaceholder")} data-testid="ai-base-url" />
          </SettingsField>
        )}

        <SettingsField label={t("adminAi.apiKeyLabel")}>
          <Input inputSize="sm" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)}
            placeholder={hasConfig && !destinationChanged ? t("adminAi.apiKeyKeep") : ""} data-testid="ai-api-key" />
        </SettingsField>
        {destinationChanged && (
          <p className="mb-0 mt-1 text-xs text-fg-dim" data-testid="ai-api-key-required-hint">
            {t("adminAi.apiKeyRequiredOnChange")}
          </p>
        )}

        {formError && <p className="mb-0 mt-2 text-sm text-destructive" role="alert" data-testid="ai-form-error">{formError}</p>}
        {/* testId "ai" keeps the Save button's id `ai-save`. */}
        <SettingsSaveBar form={form} testId="ai" />

        {hasConfig && (
          <div className="mt-4">
            <Button variant="dangerGhost" size="sm" disabled={del.isPending} onClick={() => setConfirmingRemove(true)} data-testid="ai-remove">
              {t("adminAi.remove")}
            </Button>
          </div>
        )}
      </SettingsSection>

      <SettingsSection heading={t("adminAi.enableTitle")}>
        <SwitchRow
          rowTestId="ai-enabled-row"
          testId="ai-enabled-toggle"
          checked={!!settings.data?.aiEnabled}
          // Disabled after a failed read, so no guessed value is shown.
          disabled={settings.isLoading || settings.isError || updateSettings.isPending}
          onChange={onToggle}
          label={t("adminAi.enableToggleLabel")}
          description={settings.data?.aiEnabled ? t("adminAi.enableOnHint") : t("adminAi.enableOffHint")}
        />
      </SettingsSection>

      <ConfirmDialog
        open={confirmingRemove}
        title={t("adminAi.removeTitle")}
        message={t("adminAi.removeConfirm")}
        confirmLabel={t("adminAi.remove")}
        confirmTestId="ai-remove-confirm"
        onClose={() => setConfirmingRemove(false)}
        onConfirm={onRemove}
      />
    </SettingsPane>
  );
}
