import { SectionHeader } from "../ui/SectionHeader";
import { Link, useNavigate } from "react-router-dom";
import { ListBox } from "../ui/list-rows";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { useAdminSpaces, useAdminDeleteMode, useSetAdminDeleteMode } from "../data/queries";
import { Button } from "../ui/Button";
import { Select } from "../ui/Select";
import { notify } from "../ui/toast";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { SettingsPane } from "./SettingsShell";
import { problemToast } from "../data/problem-message";

// Admin → Spaces overview: every space with page and direct-grant counts, linking to each space's
// settings. Admin-only on the server.
export function AdminSpacesTab() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const spaces = useAdminSpaces();
  const showSpacesSkeleton = useDelayedFlag(spaces.isLoading);
  // Workspace default delete mode (how deletion works). It does not control who may delete.
  const deleteMode = useAdminDeleteMode();
  const setDeleteMode = useSetAdminDeleteMode();

  return (
    <SettingsPane
      width="page"
      testId="admin-spaces"
      title={t("adminSpaces.title")}
      // Who may create spaces is a role capability (Admin -> Roles), so link there.
      description={
        <>
          {t("adminSpaces.description")}{" "}
          <Link to="/admin/roles" className="text-[var(--link)] underline" data-testid="admin-spaces-roles-link">{t("adminSpaces.rolesLink")}</Link>
        </>
      }
    >

      <div className="mb-6" data-testid="admin-delete-mode">
        <SectionHeader heading={t("adminSpaces.deleteModeTitle")} description={t("adminSpaces.deleteModeBody")} />
        <Select
          size="sm"
          value={deleteMode.data?.deleteMode ?? "trash_only"}
          // Disabled while loading or after a failed read, since the fallback is not the real setting.
          disabled={deleteMode.isLoading || deleteMode.isError || setDeleteMode.isPending}
          ariaLabel={t("adminSpaces.deleteModeTitle")}
          testId="admin-delete-mode-select"
          options={[
            { value: "trash_only", label: t("deleteMode.trash_only") },
            { value: "both", label: t("deleteMode.both") },
            { value: "direct_only", label: t("deleteMode.direct_only") },
          ]}
          onChange={(v) => setDeleteMode.mutate(v, {
            onSuccess: () => notify.success(t("toast.saved")),
            onError: problemToast(t),
          })}
        />
        {deleteMode.isError && (
          <p className="mt-1.5 text-xs text-fg-dim" data-testid="admin-delete-mode-failed">
            {t("common.loadFailed")}{" "}
            <button type="button" className="cursor-pointer text-[var(--accent)]" onClick={() => { void deleteMode.refetch(); }} data-testid="admin-delete-mode-retry">{t("common.loadRetry")}</button>
          </p>
        )}
      </div>
      {spaces.isLoading && showSpacesSkeleton && <PanelRowsSkeleton testid="admin-spaces-skeleton" />}
      {/* A failed fetch is not an empty list. */}
      {spaces.isError && <LoadFailed testId="admin-spaces-failed" onRetry={() => { void spaces.refetch(); }} />}
      {!spaces.isLoading && !spaces.isError && (spaces.data?.length ?? 0) === 0 && <p className="text-sm text-fg-dim">{t("adminSpaces.empty")}</p>}

      {(spaces.data?.length ?? 0) > 0 && (
        <ListBox>
          {/* min-w keeps the fixed columns from crushing the name on phones, and the ListBox scrolls sideways. */}
          <table className="w-full sm:min-w-[420px] border-collapse text-sm [&_td]:border-b [&_td]:border-border [&_td]:p-2 [&_th]:border-b [&_th]:border-border [&_th]:px-2 [&_th]:py-1.5 [&_th]:text-[length:var(--text-xs)] [&_th]:font-semibold [&_th]:uppercase [&_th]:tracking-[0.03em] [&_th]:text-fg-dim">
            <thead>
              <tr>
                <th className="text-left">{t("adminSpaces.name")}</th>
                <th className="w-[72px] text-right max-sm:hidden">{t("adminSpaces.pages")}</th>
                <th className="w-[72px] text-right max-sm:hidden">{t("adminSpaces.sharedWith")}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {spaces.data!.map((s) => (
                <tr key={s.id} data-testid="admin-space-row">
                  <td>
                    {s.name || t("sidebar.untitledSpace")}
                    {/* The two count columns are hidden on a phone. The numbers ride under the name. */}
                    <div className="text-xs text-fg-dim sm:hidden" data-testid="admin-space-counts">{t("adminSpaces.pages")} {s.pageCount} / {t("adminSpaces.sharedWith")} {s.grantCount}</div>
                  </td>
                  <td className="w-[72px] text-right max-sm:hidden">{s.pageCount}</td>
                  <td className="w-[72px] text-right max-sm:hidden">{s.grantCount}</td>
                  <td className="w-[96px] text-right max-sm:w-auto">
                    <Button size="sm" variant="ghost" data-testid="admin-space-settings" onClick={() => navigate(`/spaces/${s.id}/settings`)}>{t("adminSpaces.manage")}</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ListBox>
      )}
    </SettingsPane>
  );
}
