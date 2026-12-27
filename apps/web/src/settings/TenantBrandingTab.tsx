import { useMail } from "../data/mail-delivery";
import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useBranding, useEntitlements, useUpdateTenantBranding, useUpdateTenantTheme, useUploadTenantLogo, useRemoveTenantLogo, useAdminDefaultLang, useSetAdminDefaultLang } from "../data/queries";
import { Button } from "../ui/Button";
import { RadioGroup } from "../ui/RadioGroup";
import { MailLanguageSelect } from "./MailLanguageSelect";
import { notify } from "../ui/toast";
import { AccentPicker } from "./AccentPicker";
import { assetUrl } from "../data/apiClient";
import { UpgradeNotice } from "../ui/UpgradeNotice";
import { LoadFailed } from "../ui/LoadFailed";
import { SettingsSaveBar, useDirtyForm } from "../ui/SettingsSaveBar";
import { SettingsSection } from "../ui/SettingsSection";
import { useSession } from "../session/SessionProvider";
import { SettingsPane } from "./SettingsShell";
import { DEFAULT_THEME, THEME_AXES, THEME_OPTIONS, setThemePreview, type TenantTheme } from "../app/theme";
import { ACTION_ICONS } from "../components/ui/action-icons";

const LOGO_MAX_BYTES = 512 * 1024;
const LOGO_TYPES = /^image\/(png|jpeg|webp)$/;

// Workspace branding. The accent is free on all plans. Only logo and theme are gated, so the upgrade
// notice is scoped to them.
export function TenantBrandingTab() {
  const { t } = useTranslation();
  const mail = useMail();
  const { isAdmin } = useSession();
  const branding = useBranding();
  const ent = useEntitlements();
  const update = useUpdateTenantBranding();
  const uploadLogo = useUploadTenantLogo();
  const removeLogo = useRemoveTenantLogo();
  const defaultLang = useAdminDefaultLang();
  const setDefaultLang = useSetAdminDefaultLang();
  const fileRef = useRef<HTMLInputElement>(null);
  // Locked until the entitlement read answers. The server re-checks on upload.
  const logoLocked = ent.isError ? true : ent.data ? !ent.data.branding : false;
  const failed = () => notify.error(t("toast.actionFailed"));

  // The theme shares the logo's entitlement. Until saved, the selection is a local preview only.
  const themeLocked = logoLocked;
  const updateTheme = useUpdateTenantTheme();
  const storedTheme = branding.data?.theme ?? null;
  const themeInitial = useMemo<TenantTheme>(() => ({ ...DEFAULT_THEME, ...(storedTheme ?? {}) }), [storedTheme]);
  const themeForm = useDirtyForm<TenantTheme>({
    initial: themeInitial,
    onSave: (v) => new Promise<void>((resolve, reject) => {
      updateTheme.mutate(v, {
        onSuccess: () => { notify.success(t("toast.saved")); resolve(); },
        onError: (e) => { failed(); reject(e); },
      });
    }),
  });
  const themePreview = themeForm.dirty ? themeForm.values : null;
  useEffect(() => { setThemePreview(themePreview); }, [themePreview]);
  useEffect(() => () => setThemePreview(null), []);
  const themeIsDefault = THEME_AXES.every((a) => themeForm.values[a] === DEFAULT_THEME[a]);

  const accentKey = branding.data?.accentKey ?? null;
  const chooseAccent = (key: string | null) => {
    update.mutate({ accentKey: key, displayName: branding.data?.displayName ?? null }, { onError: failed });
  };
  const onPickLogo = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-picking the same file
    if (!file) return;
    // Client-side guards for UX; the server re-validates (magic bytes + size).
    if (!LOGO_TYPES.test(file.type)) { notify.error(t("tenantBranding.logoType")); return; }
    if (file.size > LOGO_MAX_BYTES) { notify.error(t("tenantBranding.logoSize")); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result);
      const b64 = res.slice(res.indexOf(",") + 1); // strip the data: URL prefix
      uploadLogo.mutate(b64, { onSuccess: () => notify.success(t("toast.saved")), onError: failed });
    };
    reader.readAsDataURL(file);
  };

  // Wait for a successful read: a failed one would seed empty values that could then be saved.
  if (branding.isError) {
    return (
      <SettingsPane width="page" testId="tenant-branding" title={t("tenantBranding.title")} description={t("tenantBranding.body")}>
        <LoadFailed testId="tenant-branding-failed" variant="page" onRetry={() => { void branding.refetch(); }} />
      </SettingsPane>
    );
  }

  return (
    <SettingsPane width="page" testId="tenant-branding" title={t("tenantBranding.title")} description={t("tenantBranding.body")}>

      {/* Available on every plan. */}
      <SettingsSection heading={t("accent.label")}>
        {/* Top of the accent cascade, so there is nothing to inherit from. */}
        <AccentPicker value={accentKey} onChange={chooseAccent} disabled={update.isPending} inheritLabel={t("tenantBranding.default")} allowInherit={false} />
      </SettingsSection>

      {/* Default for members with no mail language of their own. Unset, mail follows the recipient's app
          language (invitations the inviter's). */}
      <SettingsSection heading={t("tenantBranding.defaultLang")} description={t(mail.key("tenantBranding.defaultLangHint"))}>
        <MailLanguageSelect
          value={defaultLang.data?.defaultLang ?? null}
          onChange={(v) => setDefaultLang.mutate(v, { onError: failed })}
          // Disabled on a failed read so no guessed value is shown.
          disabled={defaultLang.isLoading || defaultLang.isError || setDefaultLang.isPending}
          noneLabel={t("tenantBranding.defaultLang_unset")}
          labelOf={(l) => t(`tenantBranding.defaultLang_${l}`)}
          ariaLabel={t("tenantBranding.defaultLang")}
          testId="tenant-default-lang"
        />
        {defaultLang.isError && (
          <p className="mb-0 mt-1.5 flex items-center gap-1 text-xs text-fg-dim" data-testid="tenant-default-lang-failed">
            {t("common.loadFailed")}
            <Button variant="ghost" size="sm" onClick={() => { void defaultLang.refetch(); }} data-testid="tenant-default-lang-retry">{t("common.loadRetry")}</Button>
          </p>
        )}
      </SettingsSection>

      <SettingsSection heading={t("tenantBranding.theme")} description={t("tenantBranding.themeHint")}>
        <UpgradeNotice
          kind={themeLocked ? "entitlement" : null}
          isAdmin={isAdmin}
          testId="theme-upgrade"
          lever="branding"
          title={t("branding.themeUpgradeTitle")}
          body={t("branding.themeUpgradeBody")}
        />
        <div className="flex flex-col gap-3" data-testid="tenant-theme">
          {THEME_AXES.map((axis) => {
            const label = t(`tenantBranding.theme${axis[0]!.toUpperCase()}${axis.slice(1)}`);
            return (
              <div key={axis} className="flex flex-col gap-1">
                <span className="text-xs text-fg-dim">{label}</span>
                <RadioGroup
                  variant="segmented"
                  value={themeForm.values[axis]}
                  onChange={(v) => themeForm.setField(axis, v as TenantTheme[typeof axis])}
                  disabled={themeLocked || themeForm.saving}
                  ariaLabel={label}
                  testId={`tenant-theme-${axis}`}
                  options={(THEME_OPTIONS[axis] as readonly string[]).map((v) => ({
                    value: v,
                    label: t(`tenantBranding.theme${axis[0]!.toUpperCase()}${axis.slice(1)}_${v}`),
                  }))}
                />
              </div>
            );
          })}
          <div>
            <Button variant="ghost" size="sm" disabled={themeLocked || themeForm.saving || themeIsDefault}
              onClick={() => themeForm.setValues({ ...DEFAULT_THEME })} data-testid="tenant-theme-reset">{t("tenantBranding.themeReset")}</Button>
          </div>
        </div>
        <SettingsSaveBar form={themeForm} testId="tenant-theme" />
      </SettingsSection>

      <SettingsSection heading={t("tenantBranding.logo")} description={t("tenantBranding.logoHint")}>
        <UpgradeNotice
          kind={logoLocked ? "entitlement" : null}
          isAdmin={isAdmin}
          testId="branding-upgrade"
          lever="branding"
          title={t("branding.upgradeTitle")}
          body={t("branding.upgradeBody")}
        />
        <div className="flex items-center gap-3">
          {branding.data?.logoUrl && (
            <img src={assetUrl(branding.data.logoUrl)} alt="logo" data-testid="tenant-logo-preview"
              className="h-7 max-w-40 rounded border border-border object-contain p-0.5" />
          )}
          <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" hidden data-testid="tenant-logo-input" onChange={onPickLogo} />
          <Button variant="default" size="sm" disabled={logoLocked || uploadLogo.isPending} onClick={() => fileRef.current?.click()} data-testid="tenant-logo-upload"><ACTION_ICONS.upload size={14} aria-hidden /> {t("tenantBranding.logoUpload")}</Button>
          {branding.data?.logoUrl && (
            <Button variant="dangerGhost" size="sm" disabled={logoLocked || removeLogo.isPending} data-testid="tenant-logo-remove"
              onClick={() => removeLogo.mutate(undefined, { onSuccess: () => notify.success(t("toast.saved")), onError: failed })}><ACTION_ICONS.delete size={14} aria-hidden /> {t("tenantBranding.logoRemove")}</Button>
          )}
        </div>
        {/* The logo is served without authentication (sign-in screen, workspace switcher). */}
        <p className="mt-2 text-xs text-fg-dim" data-testid="tenant-logo-public">{t("tenantBranding.logoPublic")}</p>
      </SettingsSection>
    </SettingsPane>
  );
}
