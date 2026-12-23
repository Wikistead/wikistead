import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { NoticeBand } from "../ui/NoticeBand";
import { Button } from "../ui/Button";
import { notify } from "../ui/toast";
import { ApiError, WORKSPACE_FROZEN_EVENT } from "../data/apiClient";
import { useWorkspaceRemovalNotice, useRestoreWorkspaceRemoval } from "../data/queries";
import { useSession } from "../session/SessionProvider";
import { ACTION_ICONS } from "../components/ui/action-icons";

/** Fixed toast id, so repeated refusals update one toast. */
const TOAST_ID = "workspace-removal-frozen";

/** The restore's refusals, as the i18n key that says what happened. Exported for tests. */
// Billing cannot refuse a restore, so there is no billing refusal to name.
export function restoreFailureKey(e: unknown): "workspaceRemoval.restoreExpired" | "workspaceRemoval.restoreFailed" {
  const status = e instanceof ApiError ? e.status : undefined;
  if (status === 410) return "workspaceRemoval.restoreExpired";
  return "workspaceRemoval.restoreFailed";
}

/** The success toast: a restore whose paid plan could not be kept says so. Exported for tests. */
export function restoredKey(state: unknown): "workspaceRemoval.restored" | "workspaceRemoval.restoredPlanEnded" {
  const ended = typeof state === "object" && state !== null && "paidPlanEnded" in state && !!state.paidPlanEnded;
  return ended ? "workspaceRemoval.restoredPlanEnded" : "workspaceRemoval.restored";
}

// While a workspace is scheduled for removal, every member sees this banner with the purge date, and
// administrators also get a restore button. It has `role="status"` and cannot be dismissed.
//
// On a refused write (423 `workspace_removal_pending`, via WORKSPACE_FROZEN_EVENT) the notice is
// refetched and one toast explains why the change was not saved.
export function WorkspaceRemovalBanner() {
  const { t, i18n } = useTranslation();
  const { isAdmin } = useSession();
  const qc = useQueryClient();
  const { data: notice } = useWorkspaceRemovalNotice();
  const restore = useRestoreWorkspaceRemoval();

  useEffect(() => {
    const onFrozen = () => {
      void qc.invalidateQueries({ queryKey: ["tenant", "removal-notice"] });
      notify.error(t("workspaceRemoval.frozenToast"), { id: TOAST_ID });
    };
    window.addEventListener(WORKSPACE_FROZEN_EVENT, onFrozen);
    return () => window.removeEventListener(WORKSPACE_FROZEN_EVENT, onFrozen);
  }, [qc, t]);

  if (!notice?.scheduled) return null;
  const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: "long" }).format(new Date(notice.purgeAfter));
  const doRestore = () => restore.mutate(undefined, {
    onSuccess: (state) => notify.success(t(restoredKey(state))),
    onError: (e) => notify.error(t(restoreFailureKey(e))),
  });
  return (
    <NoticeBand kind="danger" title={t("workspaceRemoval.bannerTitle")} role="status" testId="workspace-removal-banner" className="m-2">
      <p className="m-0" data-testid="workspace-removal-banner-body">{t("workspaceRemoval.bannerBody", { date })}</p>
      {isAdmin ? (
        <Button variant="default" size="sm" className="mt-2" onClick={doRestore} disabled={restore.isPending} data-testid="workspace-removal-restore">
          <ACTION_ICONS.restore size={14} aria-hidden /> {t("workspaceRemoval.restore")}
        </Button>
      ) : (
        <p className="m-0 mt-1" data-testid="workspace-removal-banner-member">{t("workspaceRemoval.bannerMember")}</p>
      )}
    </NoticeBand>
  );
}
