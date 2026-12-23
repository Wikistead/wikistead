import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useProductName } from "../app/product-name";
import { useBranding, useUpdateTenantBranding } from "../data/queries";
import { Input } from "../ui/Input";
import { LoadFailed } from "../ui/LoadFailed";
import { notify } from "../ui/toast";
import { SETTINGS_FIELD_MAX_WIDTH } from "../ui/SettingsField";
import { SettingsSaveBar, useDirtyForm } from "../ui/SettingsSaveBar";
import { SettingsSection } from "../ui/SettingsSection";

// The workspace name lives on the General tab. It saves through the branding update (same API and permission),
// carrying the accent that is already stored.
type NameValues = { name: string };
// The name is saved trimmed, so trailing spaces alone are not an unsaved change.
const sameName = (a: NameValues, b: NameValues) => a.name.trim() === b.name.trim();

export function WorkspaceNameSection() {
  const { t } = useTranslation();
  const productName = useProductName();
  const branding = useBranding();
  const update = useUpdateTenantBranding();
  const accentKey = branding.data?.accentKey ?? null;
  // useDirtyForm follows the stored name only while the field is clean, so a refetch never overwrites typing.
  const storedName = branding.data?.displayName ?? "";
  const initial = useMemo<NameValues>(() => ({ name: storedName }), [storedName]);
  const nameForm = useDirtyForm<NameValues>({
    initial,
    isEqual: sameName,
    onSave: (v) => new Promise<void>((resolve, reject) => {
      const next = v.name.trim();
      update.mutate({ accentKey, displayName: next === "" ? null : next }, {
        onSuccess: () => { notify.success(t("toast.saved")); resolve(); },
        onError: (e) => { notify.error(t("toast.actionFailed")); reject(e); },
      });
    }),
  });

  // A failed read must not seed the field with "", which saving would then write over the real name.
  if (branding.isError) {
    return (
      <SettingsSection heading={t("tenantBranding.displayName")}>
        <LoadFailed testId="workspace-name-failed" onRetry={() => { void branding.refetch(); }} />
      </SettingsSection>
    );
  }
  return (
    <SettingsSection heading={t("tenantBranding.displayName")} testId="workspace-name">
      <div className={SETTINGS_FIELD_MAX_WIDTH}>
        <Input inputSize="sm" value={nameForm.values.name} onChange={(e) => nameForm.setField("name", e.target.value)}
          placeholder={t("tenantBranding.displayNamePlaceholder", { product: productName })} aria-label={t("tenantBranding.displayName")} data-testid="tenant-name-input" />
      </div>
      {/* testId "tenant-name" keeps the Save button's id `tenant-name-save`. */}
      <SettingsSaveBar form={nameForm} testId="tenant-name" />
    </SettingsSection>
  );
}
