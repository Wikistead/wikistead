import { useTranslation } from "react-i18next";
import { useSpaceWorkspaceAccess, useSetSpaceWorkspaceAccess, useSpacePublic, useShareLinks, type WorkspaceAccessLevel } from "../data/queries";
import { notify } from "../ui/toast";
import { notifyProblem } from "../data/problem-message";
import { RadioGroup } from "../ui/RadioGroup";
import { Select } from "../ui/Select";
import { SettingsField } from "../ui/SettingsField";
import { LoadFailed } from "../ui/LoadFailed";
import { PANEL } from "../ui/panel";
import { capRoleName } from "./role-nouns";
import { RoleCaps } from "../ui/RoleTip";

// Workspace-wide access: only invited people, or every workspace member at one preset. Admin-class
// levels are not allowed for workspace members. New spaces start invite-only, and personal spaces stay so.
export const WORKSPACE_LEVELS: readonly WorkspaceAccessLevel[] = ["view", "comment", "edit"];

export type WidestRung = "web" | "link" | "workspace" | "invited";
/** The widest access level a space is open at: web, link, workspace, or invited only. */
export function widestRung(s: { isPublic: boolean; linkCount: number; workspaceLevel: WorkspaceAccessLevel | null }): WidestRung {
  return s.isPublic ? "web" : s.linkCount > 0 ? "link" : s.workspaceLevel ? "workspace" : "invited";
}
/** Counts unexpired links. Expired links stay listed (so they can be revoked) but grant no access. */
export function liveLinkCount(links: readonly { expiresAt: string | null }[], now = Date.now()): number {
  return links.filter((l) => l.expiresAt === null || new Date(l.expiresAt).getTime() > now).length;
}
const WIDEST_LABEL: Record<WidestRung, string> = {
  web: "shareAccess.accessWeb", link: "shareAccess.accessLink", workspace: "generalAccess.workspace", invited: "generalAccess.invited",
};

/**
 * One line stating how widely the space is open. Hidden until every read succeeds, so a failed read
 * never understates access. Each control below reports its own failure.
 */
export function SpaceWidestRung({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation();
  const access = useSpaceWorkspaceAccess(spaceId);
  const pub = useSpacePublic(spaceId);
  const links = useShareLinks({ type: "space", id: spaceId });
  if (access.isError || pub.isError || links.isError || !access.data || pub.data === undefined || !links.data) return null;
  const rung = widestRung({ isPublic: pub.data, linkCount: liveLinkCount(links.data), workspaceLevel: access.data.level });
  return (
    <p className="m-0 mb-3 text-sm text-fg-dim" data-testid="space-widest-rung" data-rung={rung}>
      {t("spaceSettings.ladderWidest", { rung: t(WIDEST_LABEL[rung]) })}
    </p>
  );
}

export function SpaceAccessLadder({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation();
  const access = useSpaceWorkspaceAccess(spaceId);
  const setAccess = useSetSpaceWorkspaceAccess(spaceId);
  const level = access.data?.level ?? null;
  const personal = access.data?.personal === true;
  const apply = (next: WorkspaceAccessLevel | null) => setAccess.mutate(next, {
    onSuccess: () => notify.success(t("toast.saved")),
    onError: (err) => notifyProblem(err, t),
  });
  // Disabled until the current value is known.
  const held = !access.data || setAccess.isPending || personal;

  return (
    <SettingsField label={t("spaceSettings.ladderLabel")} fullWidth testId="space-access-ladder">
      {() => (
        <div className={PANEL}>
          {access.isError ? (
            <LoadFailed testId="space-access-ladder-failed" onRetry={() => { void access.refetch(); }} />
          ) : (
            <>
              <RadioGroup
                variant="card"
                ariaLabel={t("spaceSettings.ladderLabel")}
                testId="space-access-rung"
                value={level ? "workspace" : "invited"}
                disabled={held}
                onChange={(v) => apply(v === "workspace" ? (level ?? "view") : null)}
                options={[
                  { value: "invited", label: t("generalAccess.invited"), description: t("spaceSettings.ladderInvitedHint") },
                  {
                    value: "workspace",
                    label: access.data?.memberCount === undefined
                      ? t("generalAccess.workspace")
                      : (<span className="flex items-center gap-2">{t("generalAccess.workspace")}<span className="text-xs font-normal text-fg-dim" data-testid="space-access-workspace-count">{t("spaceSettings.ladderWorkspaceCount", { count: access.data.memberCount })}</span></span>),
                    description: t("spaceSettings.ladderWorkspaceHint"),
                  },
                ]}
              />
              {level && (
                <div className="mt-2 flex items-center gap-2 text-sm">
                  <span className="text-fg-dim">{t("spaceSettings.ladderWorkspaceLevel")}</span>
                  <Select
                    size="sm"
                    value={level}
                    disabled={held}
                    ariaLabel={t("spaceSettings.ladderWorkspaceLevel")}
                    testId="space-access-workspace-level"
                    options={WORKSPACE_LEVELS.map((l) => ({ value: l, label: capRoleName(l, t), hint: <RoleCaps origin="role" scope="space" builtinCapability={l} /> }))}
                    onChange={(v) => apply(v as WorkspaceAccessLevel)}
                  />
                </div>
              )}
              {personal && <p className="mb-0 mt-2 text-xs text-fg-dim" data-testid="space-access-personal">{t("spaceSettings.ladderPersonal")}</p>}
            </>
          )}
        </div>
      )}
    </SettingsField>
  );
}
