import { useEffect, useRef, useState } from "react";
import { Navigate, Outlet, Route, useLocation, useNavigate, useOutletContext, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { BarChart3, FileInput, FileText, Flag, Settings2, Trash2, Upload, Users } from "lucide-react";
import { AppShell } from "../app/AppShell";
import { LoginScreen } from "../app/LoginScreen";
import { useActiveSpace } from "../app/ActiveSpace";
import { useSession } from "../session/SessionProvider";
import { useResolvedSpace, useResolvedSpaceState, useRenameSpace, useDeleteSpace, useUploadSpaceIcon, useRemoveSpaceIcon, usePageCreationPolicy, useSetPageCreationPolicy, useSpaceDeleteMode, useSetSpaceDeleteMode } from "../data/queries";
import { Button } from "../ui/Button";
import { ShareDialog } from "../ui/ShareDialog";
import { Input } from "../ui/Input";
import { SpaceIcon } from "../ui/SpaceIcon";
import { Select } from "../ui/Select";
import { ConfirmDialog } from "../ui/dialogs";
import { LoadFailed } from "../ui/LoadFailed";
import { notify } from "../ui/toast";
import { SettingsShell, SettingsDenied, SettingsPane, type SettingsTab } from "./SettingsShell";
import { reachableSpaceTabs, landingSpaceTab, SPACE_TAB_KEYS, type SpaceTabKey } from "./space-tabs";
import { SpaceMembersTab } from "./SpaceMembersTab";
import { SpacePagesTab } from "./SpacePagesTab";
import { SpaceImportTab } from "./SpaceImportTab";
import { SpaceTrashTab } from "./SpaceTrashTab";
import { SpaceModerationTab } from "./SpaceModerationTab";
import { SpaceAnalyticsTab } from "./SpaceAnalyticsTab";
import { SpacePublicField } from "./SpacePublicField";
import { SpaceAccessLadder, SpaceWidestRung } from "./SpaceAccessLadder";
import { SpaceExportSection } from "./SpaceExportSection";
import { SettingsRoutes } from "./settings-routes";
import { FullPageLoader } from "../ui/FullPageLoader";
import { SettingsSection } from "../ui/SettingsSection";
import { SettingsField } from "../ui/SettingsField";
import { SettingsSaveBar, useDirtyForm } from "../ui/SettingsSaveBar";
import { ACTION_ICONS } from "../components/ui/action-icons";

interface SpaceCtx { spaceId: string; name: string; accentKey: string | null; iconImageUrl: string | null }

const ICON_MAX_BYTES = 512 * 1024;
const ICON_TYPES = /^image\/(png|jpeg|webp)$/;

function useSpaceTabs(spaceId: string): SettingsTab[] {
  const { t } = useTranslation();
  // Members and moderation reuse the admin rail's icons (Users, Flag).
  const tabs: SettingsTab[] = [
    { key: "general", icon: Settings2, label: t("spaceSettings.general"), to: `/spaces/${spaceId}/settings/general` },
    { key: "members", icon: Users, label: t("spaceSettings.members"), to: `/spaces/${spaceId}/settings/members` },
    { key: "pages", icon: FileText, label: t("spaceSettings.pages"), to: `/spaces/${spaceId}/settings/pages` },
    // Shown to managers like the other tabs. The import route itself requires space `edit` on the server.
    { key: "import", icon: FileInput, label: t("spaceSettings.import"), to: `/spaces/${spaceId}/settings/import` },
    { key: "analytics", icon: BarChart3, label: t("spaceSettings.analytics"), to: `/spaces/${spaceId}/settings/analytics` },
    { key: "trash", icon: Trash2, label: t("spaceSettings.trash"), to: `/spaces/${spaceId}/settings/trash` },
    { key: "moderation", icon: Flag, label: t("spaceSettings.moderation"), to: `/spaces/${spaceId}/settings/moderation` },
  ];
  // Same order as SPACE_TAB_KEYS, which the landing resolver also uses.
  const rank = (key: string) => SPACE_TAB_KEYS.indexOf(key as SpaceTabKey);
  return tabs.sort((a, b) => rank(a.key) - rank(b.key));
}

// Managers land on general. Others land on the first tab they can open (via the shared resolver).
function SpaceSettingsIndex() {
  const { spaceId } = useParams<{ spaceId: string }>();
  const space = useResolvedSpace(spaceId) ?? undefined;
  // Still loading: default to general. The layout denies non-managers before this renders.
  return <Navigate to={space == null ? "general" : landingSpaceTab(space) ?? "general"} replace />;
}

function SpaceSettingsLayout() {
  const { t } = useTranslation();
  const { spaceId } = useParams<{ spaceId: string }>();
  const { status, logout } = useSession();
  const { setActiveSpaceId } = useActiveSpace();
  // The state-carrying variant, so a failed resolve is not mistaken for loading or "not found".
  const spaceState = useResolvedSpaceState(spaceId);
  const resolvedSpace = spaceState.data;
  const allTabs = useSpaceTabs(spaceId ?? "");
  const location = useLocation();
  const backTo = spaceId ? `/spaces/${spaceId}` : "/";

  // Make this the active space so BrandingApplier previews its accent while it is edited.
  useEffect(() => { if (spaceId) setActiveSpaceId(spaceId); }, [spaceId, setActiveSpaceId]);

  if (status === "loading") return <AppShell><FullPageLoader /></AppShell>;
  if (status === "anon") return <LoginScreen />;
  // Before the `undefined` check: `data` stays undefined on failure too, which would spin forever.
  if (spaceState.isError) {
    return (
      <AppShell onLogout={logout}>
        <LoadFailed testId="space-settings-failed" variant="page" onRetry={() => { void spaceState.refetch(); }} />
      </AppShell>
    );
  }
  if (resolvedSpace === undefined) return <AppShell onLogout={logout}><FullPageLoader /></AppShell>;

  // A space the user cannot view resolves to null, like a missing one, so it shows "not found".
  // Viewable with no reachable tab shows "forbidden". The server re-checks every action.
  const space = resolvedSpace;
  if (!space) return <AppShell onLogout={logout}><SettingsDenied kind="notFound" backTo={backTo} /></AppShell>;
  // Moderators and access managers may reach their own tab without being managers.
  const open = reachableSpaceTabs(space);
  if (open.length === 0) return <AppShell onLogout={logout}><SettingsDenied kind="forbidden" backTo={backTo} /></AppShell>;

  // Also deny a hidden tab reached by URL, so its controls are not rendered.
  const asked = allTabs.find((tb) => location.pathname.endsWith(`/${tb.key}`))?.key as SpaceTabKey | undefined;
  if (asked && !open.includes(asked)) return <AppShell onLogout={logout}><SettingsDenied kind="forbidden" backTo={backTo} /></AppShell>;

  const ctx: SpaceCtx = { spaceId: space.id, name: space.name, accentKey: space.accentKey ?? null, iconImageUrl: space.iconImageUrl ?? null };
  return (
    <AppShell onLogout={logout}>
      <SettingsShell title={t("spaceSettings.title", { name: space.name })} tabs={allTabs.filter((tb) => open.includes(tb.key as SpaceTabKey))} backTo={backTo}>
        <Outlet context={ctx} />
      </SettingsShell>
    </AppShell>
  );
}

function SpaceGeneralTab() {
  const { t } = useTranslation();
  const { spaceId, name, iconImageUrl } = useOutletContext<SpaceCtx>();
  const navigate = useNavigate();
  const rename = useRenameSpace();
  const del = useDeleteSpace();
  const uploadIcon = useUploadSpaceIcon(spaceId);
  const removeIcon = useRemoveSpaceIcon(spaceId);
  const fileRef = useRef<HTMLInputElement>(null);
  const [confirming, setConfirming] = useState(false);
  const [sharing, setSharing] = useState(false);
  const pageCreation = usePageCreationPolicy(spaceId);
  const spaceDeleteMode = useSpaceDeleteMode(spaceId);
  const setSpaceDeleteMode = useSetSpaceDeleteMode();
  const setPageCreation = useSetPageCreationPolicy(spaceId);

  // Same as the tenant logo: base64 upload, and the server re-validates type and size.
  const onPickIcon = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-picking the same file
    if (!file) return;
    if (!ICON_TYPES.test(file.type)) { notify.error(t("tenantBranding.logoType")); return; }
    if (file.size > ICON_MAX_BYTES) { notify.error(t("tenantBranding.logoSize")); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result);
      const b64 = res.slice(res.indexOf(",") + 1); // strip the data: URL prefix
      uploadIcon.mutate(b64, {
        onSuccess: () => notify.success(t("toast.saved")),
        onError: () => notify.error(t("toast.actionFailed")),
      });
    };
    reader.readAsDataURL(file);
  };

  // The name saves through the save bar, while the switches and selects below save on change.
  const nameForm = useDirtyForm({
    initial: { name },
    onSave: async ({ name: typed }) => {
      const next = typed.trim();
      if (!next) throw new Error("name required");
      if (next === name) return;
      try {
        await rename.mutateAsync({ spaceId, name: next });
        notify.success(t("toast.saved"));
      } catch (e) {
        notify.error(t("toast.actionFailed"));
        throw e;
      }
    },
  });
  const nameInvalid = nameForm.dirty && !nameForm.values.name.trim();

  return (
    <SettingsPane width="page" testId="space-general" title={t("spaceSettings.general")}>

      <SettingsSection heading={t("spaceSettings.identityTitle")} testId="space-identity">
        <SettingsField label={t("spaceSettings.nameLabel")} error={nameInvalid ? t("spaceSettings.nameRequired") : undefined}>
          <Input value={nameForm.values.name} onChange={(e) => nameForm.setField("name", e.target.value)} data-testid="space-name-input" />
        </SettingsField>
        <SettingsSaveBar form={nameForm} testId="space-name" />

        {/* Space icon: an uploaded image, else the auto initials chip (no text glyph). */}
        <SettingsField label={t("spaceSettings.iconLabel")} hint={t("spaceSettings.iconHint")}>
          {(field) => (
            <div className="flex items-center gap-2">
              {/* Live preview of the sidebar icon. */}
              <SpaceIcon id={spaceId} name={name} image={iconImageUrl} size={28} data-testid="space-icon-preview" />
              <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" hidden data-testid="space-icon-image-input" onChange={onPickIcon} />
              <Button {...field} variant="default" size="sm" disabled={uploadIcon.isPending} onClick={() => fileRef.current?.click()} data-testid="space-icon-image-upload"><Upload size={14} aria-hidden="true" />{t("spaceSettings.iconImageUpload")}</Button>
              {iconImageUrl && (
                <Button variant="dangerGhost" size="sm" disabled={removeIcon.isPending} data-testid="space-icon-image-remove"
                  onClick={() => removeIcon.mutate(undefined, { onSuccess: () => notify.success(t("toast.saved")), onError: () => notify.error(t("toast.actionFailed")) })}><Trash2 size={14} aria-hidden="true" />{t("spaceSettings.iconImageRemove")}</Button>
              )}
            </div>
          )}
        </SettingsField>
      </SettingsSection>

      <SettingsSection heading={t("spaceSettings.pagesPolicyTitle")} testId="space-pages-policy">
        {/* Who may create pages here. Enforced server-side in createPage for every entry point. */}
        <SettingsField label={t("spaceSettings.pageCreationTitle")} hint={t("spaceSettings.pageCreationBody")} testId="page-creation-policy">
          {(field) => (
            <div>
              <Select
                {...field}
                size="sm"
                value={pageCreation.data?.pageCreationPolicy ?? "editors"}
                // A permission policy control stays disabled until its current value is known.
                disabled={pageCreation.isLoading || pageCreation.isError || setPageCreation.isPending}
                testId="page-creation-policy-select"
                options={[
                  { value: "editors", label: t("spaceSettings.pageCreationEditors") },
                  { value: "managers", label: t("spaceSettings.pageCreationManagers") },
                ]}
                onChange={(v) => setPageCreation.mutate(v, {
                  onSuccess: () => notify.success(t("toast.saved")),
                  onError: () => notify.error(t("toast.actionFailed")),
                })}
              />
              {pageCreation.isError && (
                <p className="mb-0 mt-1.5 text-xs text-fg-dim" data-testid="page-creation-policy-failed">
                  {t("common.loadFailed")}{" "}
                  <button type="button" className="cursor-pointer text-[var(--accent)]" onClick={() => { void pageCreation.refetch(); }} data-testid="page-creation-policy-retry">{t("common.loadRetry")}</button>
                </p>
              )}
            </div>
          )}
        </SettingsField>

        {/* Deletion pathway override (null inherits the tenant default). Who may delete is unchanged. */}
        <SettingsField label={t("spaceSettings.deleteModeTitle")} hint={t("spaceSettings.deleteModeBody")} testId="space-delete-mode">
          {(field) => (
            <div>
              <Select
                {...field}
                size="sm"
                value={spaceDeleteMode.data?.deleteMode ?? "inherit"}
                disabled={spaceDeleteMode.isLoading || spaceDeleteMode.isError || setSpaceDeleteMode.isPending}
                testId="space-delete-mode-select"
                options={[
                  { value: "inherit", label: t("spaceSettings.deleteModeInherit", { mode: t(`deleteMode.${spaceDeleteMode.data?.tenantDefault ?? "trash_only"}`) }) },
                  { value: "trash_only", label: t("deleteMode.trash_only") },
                  { value: "both", label: t("deleteMode.both") },
                  { value: "direct_only", label: t("deleteMode.direct_only") },
                ]}
                onChange={(v) => setSpaceDeleteMode.mutate({ spaceId, deleteMode: v === "inherit" ? null : v }, {
                  onSuccess: () => notify.success(t("toast.saved")),
                  onError: () => notify.error(t("toast.actionFailed")),
                })}
              />
              {spaceDeleteMode.isError && (
                <p className="mb-0 mt-1.5 text-xs text-fg-dim" data-testid="space-delete-mode-failed">
                  {t("common.loadFailed")}{" "}
                  <button type="button" className="cursor-pointer text-[var(--accent)]" onClick={() => { void spaceDeleteMode.refetch(); }} data-testid="space-delete-mode-retry">{t("common.loadRetry")}</button>
                </p>
              )}
            </div>
          )}
        </SettingsField>
      </SettingsSection>

      <SettingsSection heading={t("spaceSettings.sharingTitle")} testId="space-sharing">
        {/* Access levels from narrowest to widest: workspace, then link, then public web. */}
        <SpaceWidestRung spaceId={spaceId} />
        <SpaceAccessLadder spaceId={spaceId} />
        {/* Space-scoped share link: a view-only link to the whole space. */}
        <SettingsField label={t("spaceSettings.shareLabel")} hint={t("spaceSettings.shareHint")}>
          {(field) => (
            <div>
              <Button {...field} variant="default" size="sm" onClick={() => setSharing(true)} data-testid="space-share"><ACTION_ICONS.share size={14} aria-hidden /> {t("spaceSettings.shareSpace")}</Button>
            </div>
          )}
        </SettingsField>

        {/* Always rendered. It explains when the workspace setting overrides it. */}
        <SpacePublicField spaceId={spaceId} />
      </SettingsSection>

      <SpaceExportSection spaceId={spaceId} />

      <SettingsSection tone="danger" heading={t("spaceSettings.dangerZone")} description={t("spaceSettings.deleteHint")} testId="space-danger">
        <Button variant="danger" onClick={() => setConfirming(true)} data-testid="space-delete"><ACTION_ICONS.delete size={14} aria-hidden /> {t("spaceSettings.deleteSpace")}</Button>
      </SettingsSection>

      <ShareDialog spaceId={sharing ? spaceId : null} onClose={() => setSharing(false)} />

      <ConfirmDialog
        open={confirming}
        title={t("spaceSettings.deleteConfirmTitle")}
        message={t("spaceSettings.deleteConfirm", { name })}
        confirmLabel={t("spaceSettings.deleteSpace")}
        tone="danger"
        // Irreversible, so the name must be typed to confirm.
        typedConfirmText={name}
        confirmTestId="space-delete-confirm"
        onClose={() => setConfirming(false)}
        onConfirm={() => {
          del.mutate(spaceId, {
            onSuccess: () => { notify.success(t("toast.spaceDeleted")); navigate("/"); },
            onError: () => notify.error(t("toast.actionFailed")),
          });
          setConfirming(false);
        }}
      />
    </SettingsPane>
  );
}

// Own routes (relative to /spaces/:spaceId/settings/*), so this module can be lazy-loaded.
export function SpaceSettingsRoot() {
  return (
    <SettingsRoutes layout={<SpaceSettingsLayout />} index={<SpaceSettingsIndex />}>
      <Route path="general" element={<SpaceGeneralTab />} />
      <Route path="members" element={<SpaceMembersTab />} />
      <Route path="pages" element={<SpacePagesTab />} />
      <Route path="import" element={<SpaceImportTab />} />
      <Route path="analytics" element={<SpaceAnalyticsTab />} />
      <Route path="trash" element={<SpaceTrashTab />} />
      <Route path="moderation" element={<SpaceModerationTab />} />
    </SettingsRoutes>
  );
}
