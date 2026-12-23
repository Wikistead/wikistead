import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useWorkspacePublicSurface, useSpacePublic, useSetSpacePublic } from "../data/queries";
import { useSession } from "../session/SessionProvider";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Switch } from "../ui/Switch";
import { notify } from "../ui/toast";
import { notifyProblem } from "../data/problem-message";
import { PANEL } from "../ui/panel";
import { SettingsField } from "../ui/SettingsField";
import { ACTION_ICONS } from "../components/ui/action-icons";

// The space's "public on the web" switch. Always rendered, and held with a reason when the workspace-wide
// public surface is off, or with a retry after a failed read.
export function SpacePublicField({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation();
  const { isAdmin, canonicalOrigin } = useSession();
  const surface = useWorkspacePublicSurface();
  const surfaceOff = surface.data === false;
  // With the switch off a public space can still be withdrawn. Only turning it on is held.
  const surfaceHeld = surface.isLoading || surface.isError;
  // A failed read must not render as an unchecked, interactive switch.
  const { data: isPublic, isLoading: isPublicLoading, isError: isPublicError, refetch: refetchIsPublic } = useSpacePublic(spaceId);
  const setPublic = useSetSpacePublic(spaceId);
  const publicUrl = `${canonicalOrigin ?? window.location.origin}/pub/space/${spaceId}`;
  const applyPublic = (v: boolean) => setPublic.mutate(v, {
    onSuccess: () => notify.success(t("toast.saved")),
    onError: (err) => {
      const status = (err as { status?: number }).status;
      // A 403 means the workspace switch is off. The message depends on whether the user can turn it on.
      if (status === 403) notify.error(t(isAdmin ? "spaceSettings.publicErrorSurface" : "spaceSettings.publicErrorSurfaceAskAdmin"));
      else notifyProblem(err, t);
    },
  });
  const copyPublicUrl = async () => {
    try { await navigator.clipboard.writeText(publicUrl); notify.success(t("toast.copied")); }
    catch { notify.error(t("toast.actionFailed")); }
  };

  return (
    <SettingsField label={t("spaceSettings.publicLabel")} fullWidth>
      {(field) => (
        <div className={PANEL} data-testid="space-public-section">
          <div className="flex items-start gap-2">
            <Switch
              id={field.id}
              className="mt-0.5"
              testId="space-public-toggle"
              checked={!!isPublic}
              disabled={setPublic.isPending || isPublicLoading || isPublicError || surfaceHeld || (surfaceOff && !isPublic)}
              onChange={applyPublic}
            />
            <label htmlFor={field.id} className="min-w-0 flex-1">
              <span className="block text-sm text-foreground">{t("spaceSettings.publicTitle")}</span>
              <span className="block text-xs text-fg-dim">
                {isPublic ? t("spaceSettings.publicOnHint") : t("spaceSettings.publicHint")}
              </span>
              {isPublic && <span className="block text-xs text-fg-dim">{t("spaceSettings.publicRestrictNote")}</span>}
            </label>
          </div>
          {surfaceOff && (
            <p className="mb-0 mt-2 text-xs text-fg-dim" data-testid="space-public-surface-off">
              {t("spaceSettings.publicSurfaceOff")}{" "}
              {isAdmin ? (
                <Link to="/admin/public" className="text-[var(--link)] underline" data-testid="space-public-surface-link">
                  {t("spaceSettings.publicSurfaceOpenAdmin")}
                </Link>
              ) : (
                <span data-testid="space-public-ask-admin">{t("spaceSettings.publicSurfaceAskAdmin")}</span>
              )}
            </p>
          )}
          {surface.isError && (
            <p className="mb-0 mt-2 text-xs text-fg-dim" data-testid="space-public-surface-failed">
              {t("spaceSettings.publicSurfaceCheckFailed")}{" "}
              <button type="button" className="cursor-pointer text-[var(--accent)]" onClick={() => { void surface.refetch(); }} data-testid="space-public-surface-retry">{t("common.loadRetry")}</button>
            </p>
          )}
          {isPublicError && (
            <p className="mb-0 mt-1.5 text-xs text-fg-dim" data-testid="space-public-failed">
              {t("common.loadFailed")}{" "}
              <button type="button" className="cursor-pointer text-[var(--accent)]" onClick={() => { void refetchIsPublic(); }} data-testid="space-public-retry">{t("common.loadRetry")}</button>
            </p>
          )}
          {isPublic && (
            <div className="mt-2 flex items-center gap-2" data-testid="space-public-url-row">
              <Input inputSize="sm" readOnly className="min-w-0 flex-1 font-mono text-xs" value={publicUrl} data-testid="space-public-url" aria-label={t("spaceSettings.publicUrlLabel")} onFocus={(e) => e.currentTarget.select()} />
              <Button variant="default" size="sm" data-testid="space-public-url-copy" onClick={copyPublicUrl}><ACTION_ICONS.copy size={14} aria-hidden /> {t("permissions.copyUrl")}</Button>
            </div>
          )}
        </div>
      )}
    </SettingsField>
  );
}
