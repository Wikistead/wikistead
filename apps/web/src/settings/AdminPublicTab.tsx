import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { usePublicSurface, useSetPublicSurface, useAdminPublicSpaces, useAdminPublicPages, usePublicCopySetting, useSetPublicCopy } from "../data/queries";
import { notify } from "../ui/toast";
import { Switch } from "../ui/Switch";
import { Button } from "../ui/Button";
import { ListBox, ListRow } from "../ui/list-rows";
import { LoadFailed } from "../ui/LoadFailed";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { SettingsSection } from "../ui/SettingsSection";
import { SettingsPane } from "./SettingsShell";
import { PANEL } from "../ui/panel";
import { AdminEmbedsSection } from "./AdminEmbedsSection";
import { problemToast } from "../data/problem-message";

// Web publishing & embeds: the master switch for the anonymous public surface (off by default, and turning it
// off keeps per-page and per-space grants), the public spaces and pages, and the embed allowlist.
export function AdminPublicTab() {
  const { t } = useTranslation();
  const { data: enabled, isLoading, isError, refetch } = usePublicSurface();
  const setSurface = useSetPublicSurface();

  const toggle = (v: boolean) =>
    setSurface.mutate(v, {
      onSuccess: () => notify.success(t("toast.saved")),
      onError: problemToast(t),
    });

  return (
    <SettingsPane width="page" testId="admin-public" title={t("adminPublic.title")} description={t("adminPublic.body")}>

      <SettingsSection heading={t("adminPublic.switchTitle")} testId="admin-public-switch">
        {/* A failed fetch must not render an editable "off" toggle that could overwrite the real state. */}
        {isError ? (
          <LoadFailed testId="admin-public-failed" variant="page" onRetry={() => { void refetch(); }} />
        ) : (
          <label className={`flex items-start gap-2 ${PANEL}`} data-testid="public-surface-row">
            <Switch
              className="mt-0.5"
              testId="public-surface-toggle"
              checked={!!enabled}
              disabled={isLoading || setSurface.isPending}
              onChange={toggle}
            />
            <span className="min-w-0 flex-1">
              <span className="block text-sm text-foreground">{t("adminPublic.toggleTitle")}</span>
              <span className="block text-xs text-fg-dim">{enabled ? t("adminPublic.onHint") : t("adminPublic.offHint")}</span>
            </span>
          </label>
        )}
      </SettingsSection>

      <PublicCopySection />

      {/* `false` only once the read has answered off: a failed or pending read leaves it undefined. */}
      <PublicSpacesSection surfaceOff={enabled === false} />

      <PublicPagesSection surfaceOff={enabled === false} />

      <AdminEmbedsSection />
    </SettingsPane>
  );
}

// Whether visitors may copy public pages into their own workspace. On by default, saved on change.
function PublicCopySection() {
  const { t } = useTranslation();
  const { data: allowed, isLoading, isError, refetch } = usePublicCopySetting();
  const set = useSetPublicCopy();
  return (
    <SettingsSection heading={t("adminPublic.copyTitle")} testId="admin-public-copy">
      {isError ? (
        <LoadFailed testId="admin-public-copy-failed" variant="page" onRetry={() => { void refetch(); }} />
      ) : (
        <label className={`flex items-start gap-2 ${PANEL}`} data-testid="public-copy-row">
          <Switch
            className="mt-0.5"
            testId="public-copy-toggle"
            checked={!!allowed}
            disabled={isLoading || set.isPending}
            onChange={(v) => set.mutate(v, { onSuccess: () => notify.success(t("toast.saved")), onError: problemToast(t) })}
          />
          <span className="min-w-0 flex-1">
            <span className="block text-sm text-foreground">{t("adminPublic.copyToggle")}</span>
            <span className="block text-xs text-fg-dim">{allowed ? t("adminPublic.copyOnHint") : t("adminPublic.copyOffHint")}</span>
          </span>
        </label>
      )}
    </SettingsSection>
  );
}

function PublicSpacesSection({ surfaceOff }: { surfaceOff: boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const spaces = useAdminPublicSpaces();
  const showSkeleton = useDelayedFlag(spaces.isLoading);
  const list = spaces.data?.spaces ?? [];

  return (
    <SettingsSection heading={t("adminPublic.spacesTitle")} description={t("adminPublic.spacesBody")} testId="admin-public-spaces">
      {/* With the master switch off, listed spaces are not actually reachable. */}
      {surfaceOff && list.length > 0 && (
        <p className="mb-3 mt-0 text-xs text-fg-dim" data-testid="admin-public-spaces-surface-off">{t("adminPublic.spacesSurfaceOff")}</p>
      )}
      {spaces.isLoading && showSkeleton && <PanelRowsSkeleton rows={2} testid="admin-public-spaces-skeleton" />}
      {/* A failed read is not "nothing is public". */}
      {spaces.isError && <LoadFailed testId="admin-public-spaces-failed" onRetry={() => { void spaces.refetch(); }} />}
      {!spaces.isLoading && !spaces.isError && list.length === 0 && (
        <p className="m-0 text-sm text-fg-dim" data-testid="admin-public-spaces-empty">{t("adminPublic.spacesEmpty")}</p>
      )}
      {list.length > 0 && (
        <ListBox data-testid="admin-public-spaces-list">
          {list.map((s) => (
            <ListRow key={s.id} data-testid="admin-public-space-row">
              <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">{s.name || t("sidebar.untitledSpace")}</span>
              <Button size="sm" variant="ghost" data-testid="admin-public-space-settings"
                onClick={() => navigate(`/spaces/${s.id}/settings/general`)}>
                {t("adminPublic.spacesOpen")}
              </Button>
            </ListRow>
          ))}
        </ListBox>
      )}
      {/* The server caps the list, so say when it is truncated. */}
      {spaces.data?.truncated && (
        <p className="mb-0 mt-2 text-xs text-fg-dim" data-testid="admin-public-spaces-truncated">{t("adminPublic.listTruncated", { shown: list.length })}</p>
      )}
    </SettingsSection>
  );
}

function PublicPagesSection({ surfaceOff }: { surfaceOff: boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const pages = useAdminPublicPages();
  const showSkeleton = useDelayedFlag(pages.isLoading);
  const list = pages.data?.pages ?? [];

  return (
    <SettingsSection heading={t("adminPublic.pagesTitle")} description={t("adminPublic.pagesBody")} testId="admin-public-pages">
      {surfaceOff && list.length > 0 && (
        <p className="mb-3 mt-0 text-xs text-fg-dim" data-testid="admin-public-pages-surface-off">{t("adminPublic.pagesSurfaceOff")}</p>
      )}
      {pages.isLoading && showSkeleton && <PanelRowsSkeleton rows={2} testid="admin-public-pages-skeleton" />}
      {/* A failed read is not "no page is public". */}
      {pages.isError && <LoadFailed testId="admin-public-pages-failed" onRetry={() => { void pages.refetch(); }} />}
      {!pages.isLoading && !pages.isError && list.length === 0 && (
        <p className="m-0 text-sm text-fg-dim" data-testid="admin-public-pages-empty">{t("adminPublic.pagesEmpty")}</p>
      )}
      {list.length > 0 && (
        <ListBox data-testid="admin-public-pages-list">
          {list.map((p) => (
            <ListRow key={p.id} data-testid="admin-public-page-row">
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <span className="block text-sm">{p.title || t("common.untitled")}</span>
                <span className="block text-xs text-fg-dim">{p.spaceName || t("sidebar.untitledSpace")}</span>
              </span>
              <Button size="sm" variant="ghost" data-testid="admin-public-page-open" onClick={() => navigate(`/p/${p.id}`)}>
                {t("adminPublic.pagesOpen")}
              </Button>
            </ListRow>
          ))}
        </ListBox>
      )}
      {pages.data?.truncated && (
        <p className="mb-0 mt-2 text-xs text-fg-dim" data-testid="admin-public-pages-truncated">{t("adminPublic.listTruncated", { shown: list.length })}</p>
      )}
    </SettingsSection>
  );
}
