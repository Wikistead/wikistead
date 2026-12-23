import { groupsOffered } from "./group-sources";
import { SectionHeader } from "../ui/SectionHeader";
import { useState } from "react";
import { ListRow, ListBox } from "../ui/list-rows";
import { useOutletContext } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { X, ChevronRight, ChevronDown } from "lucide-react";
import {
  useSpaceAccess, useGrantSpaceAccess, useRevokeSpaceAccess, useMemberCandidates, useTenantGroups,
  useCommentOpen, useSetCommentOpen, useResolvedSpace,
  useAssignableRoles, useRoleAssignments, useAssignRole, useUnassignRole,
  type PageRelation,
  useEntitlements, useGroupSources, useSpaceWorkspaceAdmins,
} from "../data/queries";
import { splitWorkspaceAdmins } from "./workspace-admin-rows";
import { Button, IconButton } from "../ui/Button";
import { FormRow } from "../ui/FormRow";
import { GranteeRoleForm } from "./GranteeRoleForm";
import { canCannotSentence, capRoleName, effectiveCaps, presetLabel } from "./role-nouns";
import { RoleTip, RoleCaps } from "../ui/RoleTip";
import { memberLabel } from "../ui/principal-label";
import { Input } from "../ui/Input";
import { Select, type SelectOption } from "../ui/Select";
import { resolveGrantDispatch, foldGrantsByPrincipal, revokeCapsForRow, COMPOSITE_BUILTINS } from "./grant-dispatch";
import { notifyRevokeOutcome, notifyRevokeError } from "./revoke-feedback";
import { notify } from "../ui/toast";
import { UpgradeAction } from "../ui/UpgradeAction";
import { planLabelKey } from "../ui/upgrade-path";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { Switch } from "../ui/Switch";
import { ConfirmDialog } from "../ui/dialogs";
import { ApiError } from "../data/apiClient";
import { SettingsPane } from "./SettingsShell";
import { Badge } from "../ui/Badge";
import { notifyProblem, problemToast } from "../data/problem-message";
// Mirrors the server's refusal code for demoting a manager without confirmation.
export const MANAGER_REPLACEMENT_CODE = "manager_replacement_requires_confirmation";

interface SpaceCtx { spaceId: string; name: string }
// The four presets: Can view, Can comment, Can edit, Full access. Moderation is not a preset but an
// add-on on Can edit (MODERATION_ADDON_ON), stored as a single `moderate` row. Exported so copy tests
// check help text against the list the picker actually offers.
export const GRANTABLE: PageRelation[] = ["view", "comment", "edit", "manage"];
// `moderate` implies edit in the model, so the add-on is only offered on Can edit. Full access already
// includes it.
export const MODERATION_ADDON_ON: PageRelation = "edit";
// An access manager (not holding the space) may hand out presets below Full access. The server refuses
// admin-class grants from them. Single-verb roles come through the role list.
export const GRANTABLE_FOR = (callerManages: boolean): PageRelation[] =>
  callerManages ? [...GRANTABLE] : ["view", "comment", "edit"];

// The wire value is the capability verb. The label is the role noun from role-nouns.ts, shared with
// the Roles tab and the page permissions dialog.
export { presetLabel };

// Copy that names built-in roles interpolates the same translated roleNames.* strings as the badges.
export function builtInRoleNames(t: (k: string, o?: Record<string, unknown>) => string): { manager: string; moderator: string; editor: string; commenter: string } {
  return { manager: t("roleNames.manager"), moderator: t("roleNames.moderator"), editor: t("roleNames.editor"), commenter: t("roleNames.commenter") };
}

// The line under each audience switch.
export function commentToggleDelta(t: (k: string, o?: Record<string, unknown>) => string, key: string): string {
  return t(key, builtInRoleNames(t));
}

// One-line summary of who can comment. Display only: the server ORs grants, edit access and the
// audience switches.
export function commentAudienceSummary(
  t: (k: string, o?: Record<string, unknown>) => string,
  state: { members: boolean; guests: boolean },
): string {
  const parts = [t("spaceMembers.commentSummaryEditors", builtInRoleNames(t))];
  if (state.members) parts.push(t("spaceMembers.commentSummaryMembers"));
  if (state.guests) parts.push(t("spaceMembers.commentSummaryGuests"));
  return t("spaceMembers.commentSummaryLead") + parts.join(" + ");
}

// Space members and permissions. The server re-checks space#manage on every call. A space grant extends to
// every published page in the space.
export function SpaceMembersTab() {
  const { t } = useTranslation();
  const { spaceId } = useOutletContext<SpaceCtx>();
  const access = useSpaceAccess(spaceId);
  const grant = useGrantSpaceAccess(spaceId);
  const revoke = useRevokeSpaceAccess(spaceId);
  const commentOpen = useCommentOpen(spaceId);
  const setCommentOpen = useSetCommentOpen(spaceId);
  const toggleCommentOpen = (key: "guests" | "members", value: boolean) =>
    setCommentOpen.mutate({ [key]: value }, {
      onSuccess: () => notify.success(t("toast.saved")),
      onError: problemToast(t),
    });

  const [mode, setMode] = useState<"user" | "group">("user");
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<{ grantee: string; label: string } | null>(null);
  const [groupName, setGroupName] = useState("");
  const [capability, setCapability] = useState<PageRelation>("view");
  // "builtin:<cap>" or "role:<id>": the prefix selects the grant or role-assignment path.
  const [pick, setPick] = useState<string>("builtin:view");
  // When ticked on Can edit, the single `moderate` row is sent instead of the edit+comment bundle.
  const [moderateAddon, setModerateAddon] = useState(false);
  // Each principal holds one role, so adding a different role replaces the current one. The server
  // enforces this, and the confirm only makes the replacement visible.
  const [pendingAdd, setPendingAdd] = useState<{ run: () => void; who: string; current: string; next: string; manager?: boolean } | null>(null);
  // An access manager reaches this screen without holding the space. The server still enforces grants.
  const callerManages = useResolvedSpace(spaceId)?.capability === "manage";
  const candidates = useMemberCandidates(spaceId, picked ? "" : query);
  const groups = useTenantGroups(spaceId, mode === "group");
  const groupSources = useGroupSources();
  const entitlements = useEntitlements();
  // Group grants are gated on the `customRoles` entitlement, so name the plan that includes it.
  const groupPlanKey = planLabelKey(entitlements.data?.requiredPlans?.customRoles);
  const groupUpgradeText = groupPlanKey ? t("spaceMembers.groupNeedsUpgrade", { plan: t(groupPlanKey) }) : t("spaceMembers.groupNeedsUpgradeUnnamed");

  // Custom roles are defined on the tenant Roles tab and assigned here (resourceType "space").
  const assignable = useAssignableRoles(spaceId);
  const roleAssignments = useRoleAssignments("space", spaceId);
  const assignRole = useAssignRole();
  const unassignRole = useUnassignRole();
  // `mergedRows` is empty while queries are in flight, so loading is tracked explicitly. Workspace admins
  // load and fail with the roster so a failed fetch never reads as "no access".
  const workspaceAdmins = useSpaceWorkspaceAdmins(spaceId);
  const [adminsOpen, setAdminsOpen] = useState(false);
  const membersLoading = access.isLoading || roleAssignments.isLoading || workspaceAdmins.isLoading;
  const showMembersSkeleton = useDelayedFlag(membersLoading);
  const customRoles = assignable.data?.custom ?? [];
  // The server resolves display names for user principals in the assignment list.
  const roleNameBySub = new Map(
    (roleAssignments.data ?? [])
      .filter((a) => a.principal.startsWith("user:"))
      // a map key and no label. The value is the name memberLabel renders
      .map((a) => [a.principal.replace(/^user:/, ""), a.displayName ?? null] as const),
  );
  // Group principals are hashes, and the server resolves the name. A group deleted at the IdP gets the
  // "unknown group" label and stays revocable.
  const rolePrincipalLabel = (a: { principal: string; groupName?: string; groupUnconfirmed?: boolean }): string => {
    if (a.principal.startsWith("group:")) {
      if (!a.groupName) return `${t("spaceMembers.unknownGroup")} (${t("spaceMembers.group")})`;
      const suffix = a.groupUnconfirmed ? `, ${t("spaceMembers.groupNotSeen")}` : "";
      return `${a.groupName} (${t("spaceMembers.group")}${suffix})`;
    }
    const sub = a.principal.replace(/^user:/, "");
    return memberLabel(sub, roleNameBySub.get(sub), t("spaceMembers.unknownMember"));
  };

  // One control over two mechanisms: custom roles go through role assignment, built-ins through the
  // grant path. resolveGrantDispatch decides which, and the server re-checks `manage` either way.
  const addUnified = () => {
    const effectivePick = pick === `builtin:${MODERATION_ADDON_ON}` && moderateAddon && callerManages ? "builtin:moderate" : pick;
    const action = resolveGrantDispatch({ pick: effectivePick, mode, picked, groupName });
    if (action.path === "none") return;
    // Confirm before replacing a different existing role.
    const nextBadge = action.path === "assign"
      ? (customRoles.find((r) => r.id === action.roleId)?.name ?? "")
      : presetLabel(action.path === "grant-composite" ? action.capabilities[0]! : action.capability, t);
    const who = mode === "group" ? groupName : (picked?.label ?? "");
    const existing = mergedRows.find((r) => {
      if (mode === "group") return r.label === `${groupName} (${t("spaceMembers.group")})`;
      if (!picked) return false;
      return r.kind === "grant" ? r.grantee === picked.grantee : r.principal === picked.grantee;
    });
    // Demoting a manager gets its own confirmation. The server refuses it without the `replace` flag.
    const demotesManager = existing?.kind === "grant" && existing.capability === "manage"
      && !(action.path === "grant" && action.capability === "manage");
    if (existing && demotesManager && !existing.managed) {
      setPendingAdd({ run: () => dispatchAdd(action, true), who, current: existing.badge, next: nextBadge, manager: true });
      return;
    }
    if (existing && existing.badge !== nextBadge && !existing.managed) {
      setPendingAdd({ run: () => dispatchAdd(action), who, current: existing.badge, next: nextBadge });
      return;
    }
    dispatchAdd(action);
  };

  // The server may report a manager demotion the list could not show (e.g. via a group principal);
  // open the same confirmation and retry with the flag.
  const onAddError = (err: unknown, retry: () => void, who: string, next: string) => {
    if (err instanceof ApiError && err.code === MANAGER_REPLACEMENT_CODE) {
      setPendingAdd({ run: retry, who, current: capRoleName("manage", t), next, manager: true });
      return;
    }
    // Tell a plan refusal (group grants need an upgrade) apart from the grant ceiling, and name the
    // rule instead of showing a generic error.
    if (err instanceof ApiError && err.code === "upgrade_required") {
      notify.error(groupUpgradeText);
      return;
    }
    if (err instanceof ApiError && err.status === 403) {
      notify.error(t("spaceMembers.ceilingRefused", { who }));
      return;
    }
    notifyProblem(err, t);
  };

  const dispatchAdd = (action: ReturnType<typeof resolveGrantDispatch>, replace = false) => {
    if (action.path === "none") return;
    if (action.path === "assign") {
      const target = action.target.kind === "group" ? { groupName: action.target.groupName } : { principal: action.target.principal };
      const who = action.target.kind === "group" ? action.target.groupName : (picked?.label ?? "");
      const next = customRoles.find((r) => r.id === action.roleId)?.name ?? "";
      assignRole.mutate({ roleId: action.roleId, resourceType: "space", resourceId: spaceId, ...target, replace }, {
        onSuccess: () => { notify.success(t("toast.accessGranted")); setPicked(null); setQuery(""); setGroupName(""); },
        onError: (e) => onAddError(e, () => dispatchAdd(action, true), who, next),
      });
      return;
    }
    if (action.path === "grant-composite") {
      // A composite preset: several capabilities granted in one server transaction.
      const target = action.target.kind === "group" ? { groupName: action.target.groupName } : { grantee: action.target.principal };
      const who = action.target.kind === "group" ? action.target.groupName : (picked?.label ?? "");
      grant.mutate({ ...target, capabilities: action.capabilities, replace }, {
        onSuccess: () => { notify.success(t("toast.accessGranted")); setPicked(null); setQuery(""); setGroupName(""); },
        onError: (e) => onAddError(e, () => dispatchAdd(action, true), who, capRoleName(action.capabilities[0]!, t)),
      });
      return;
    }
    setCapability(action.capability as PageRelation);
    addBuiltIn(action.capability as PageRelation, replace, () => dispatchAdd(action, true));
  };

  // Row dropdowns use the same "builtin:"/"role:" values as the add form.
  const rowValue = (r: { custom: boolean; capability?: PageRelation | "manageAccess"; roleId?: string }): string =>
    r.custom ? `role:${r.roleId}` : `builtin:${r.capability}`;
  const rowRoleOptions = (current: string): SelectOption[] => {
    const currentCap = current.startsWith("builtin:") ? (current.slice(8) as PageRelation) : null;
    // Always include the row's current capability (e.g. `moderate`) even if new grants cannot use it.
    const offered = GRANTABLE_FOR(callerManages);
    const caps = currentCap && !offered.includes(currentCap) ? [currentCap, ...offered] : offered;
    return [
      ...caps.map((c) => ({
        value: `builtin:${c}`,
        label: presetLabel(c, t),
        hint: <RoleCaps origin="grant" scope="space" builtinCapability={c} />,
      })),
      ...customRoles.map((r) => ({
        value: `role:${r.id}`,
        label: r.name,
        hint: <RoleCaps origin="role" scope="space" roleCapabilities={r.capabilities} />,
      })),
    ];
  };

  // Change in place: the new role is granted first and the server then removes the principal's other
  // roles, so there is no window without access.
  const changeRowRole = (row: MergedRow, next: string) => {
    const current = rowValue(row);
    if (next === current) return;
    // Groups are addressed by name. The id is a server-owned hash.
    const who = row.groupName ? { groupName: row.groupName } : null;
    const principal = row.kind === "grant" ? row.grantee : row.principal;
    const nextLabel = next.startsWith("role:")
      ? (customRoles.find((r) => `role:${r.id}` === next)?.name ?? "")
      : presetLabel(next.slice(8) as PageRelation, t);
    const run = (replace = false) => {
      if (next.startsWith("role:")) {
        assignRole.mutate({
          roleId: next.slice(5), resourceType: "space", resourceId: spaceId,
          ...(who ?? { principal }), replace,
        }, {
          onSuccess: () => notify.success(t("toast.accessGranted")),
          onError: (e) => onAddError(e, () => run(true), row.label, nextLabel),
        });
        return;
      }
      // Grant composite presets as their bundle: `edit` alone would make the server remove `comment`.
      const cap = next.slice(8) as PageRelation;
      const bundle = COMPOSITE_BUILTINS[cap];
      grant.mutate({ ...(who ?? { grantee: principal }), ...(bundle ? { capabilities: bundle } : { capability: cap }), replace }, {
        onSuccess: () => notify.success(t("toast.accessGranted")),
        onError: (e) => onAddError(e, () => run(true), row.label, nextLabel),
      });
    };
    // Demoting a manager asks first (the server refuses it without the flag).
    if (row.kind === "grant" && row.capability === "manage" && next !== "builtin:manage") {
      setPendingAdd({ run: () => run(true), who: row.label, current: row.badge, next: nextLabel, manager: true });
      return;
    }
    run();
  };

  const addBuiltIn = (capability: PageRelation, replace = false, retry?: () => void) => {
    const again = retry ?? (() => addBuiltIn(capability, true));
    if (mode === "group") {
      if (!groupName) return;
      grant.mutate({ groupName, capability, replace }, {
        onSuccess: () => notify.success(t("toast.accessGranted")),
        onError: (e) => onAddError(e, again, groupName, capRoleName(capability, t)),
      });
      setGroupName("");
      return;
    }
    if (!picked) return;
    const who = picked.label;
    grant.mutate({ grantee: picked.grantee, capability, replace }, {
      onSuccess: () => notify.success(t("toast.accessGranted")),
      onError: (e) => onAddError(e, again, who, capRoleName(capability, t)),
    });
    setPicked(null);
    setQuery("");
  };

  const grants = access.data ?? [];
  const showGroups = groupsOffered(groupSources.data, groupSources.isError, grants.some((g) => g.grantee.startsWith("group:")));
  // The server resolves each user grantee's display name. Unresolvable ones fall back to memberLabel.
  const label = (g: { grantee: string; groupName?: string; groupUnconfirmed?: boolean; displayName?: string | null }) => {
    // "Not seen yet" means the group has no members yet; "unknown group" means the id cannot be resolved.
    if (g.groupName) {
      const suffix = g.groupUnconfirmed ? `, ${t("spaceMembers.groupNotSeen")}` : "";
      return `${g.groupName} (${t("spaceMembers.group")}${suffix})`;
    }
    // An unresolvable group id (deleted at the IdP) keeps its revoke button.
    if (g.grantee.startsWith("group:")) return `${t("spaceMembers.unknownGroup")} (${t("spaceMembers.group")})`;
    const sub = g.grantee.replace(/^user:/, "");
    return memberLabel(sub, g.displayName, t("spaceMembers.unknownMember"));
  };

  // Grant rows and custom-role assignment rows render as one list sorted by name, then badge. Each
  // row's revoke still goes to its own mechanism.
  type MergedRow =
    | { kind: "grant"; key: string; badge: string; custom: false; label: string; managed?: boolean; locked?: boolean; frozen?: boolean; grantee: string; groupName?: string; capability: PageRelation | "manageAccess"; foldedCaps?: PageRelation[]; principal?: undefined; roleId?: undefined }
    | { kind: "assignment"; key: string; badge: string; custom: true; label: string; managed?: boolean; locked?: boolean; frozen?: boolean; assignmentId: string; principal: string; groupName?: string; roleId: string; grantee?: undefined; capability?: undefined };
  // The assignment list carries only role id and name. Capabilities come from the definitions.
  const roleCapsById = new Map(customRoles.map((r) => [r.id, r.capabilities as readonly string[]]));
  // Principals whose role this caller may not change (the server answers per principal).
  const frozenPrincipals = new Set(grants.filter((g) => g.changeable === false).map((g) => g.grantee));
  // One row per principal. For example, edit + comment fold into one Can edit row whose revoke removes both.
  const visibleGrants = foldGrantsByPrincipal(grants);
  const mergedRows: MergedRow[] = [
    ...visibleGrants.map(({ row: g, foldedCaps }) => ({
      kind: "grant" as const, key: `g:${g.grantee}:${g.capability}`, badge: presetLabel(g.capability, t), custom: false as const,
      // `locked` hides the × (may not revoke) and `frozen` hides the dropdown (may not change role). Either can
      // hold without the other.
      label: label(g), managed: g.managed, locked: g.revocable === false, frozen: g.changeable === false,
      grantee: g.grantee, groupName: g.groupName, capability: g.capability,
      // Every capability folded into this row, so its revoke removes all of them.
      foldedCaps: foldedCaps as PageRelation[],
    })),
    // `roleId` is null only for tenant tier rows, which space listings never return. It is a type guard only.
    ...(roleAssignments.data ?? []).filter((a) => a.roleId !== null).map((a) => ({
      kind: "assignment" as const, key: `a:${a.id}`, badge: a.roleName, custom: true as const,
      // The server reports `changeable` on grants only, so it is applied to assignments by principal.
      label: rolePrincipalLabel(a), assignmentId: a.id, principal: a.principal, groupName: a.groupName, roleId: a.roleId!, managed: a.managed,
      frozen: frozenPrincipals.has(a.principal),
    })),
  ].sort((x, y) => x.label.localeCompare(y.label) || x.badge.localeCompare(y.badge));
  // An admin with a direct row keeps it (with a note). The rest get read-only rows, collapsed when many.
  const adminSplit = splitWorkspaceAdmins(
    workspaceAdmins.data ?? [],
    new Set(mergedRows.map((r) => (r.kind === "grant" ? r.grantee : r.principal))),
  );
  const automaticAdmins = adminSplit.automatic
    .map((a) => ({ ...a, label: label(a) + (a.self ? t("members.you") : "") }))
    .sort((x, y) => x.label.localeCompare(y.label));
  const showAutomaticAdmins = !adminSplit.collapsed || adminsOpen;

  return (
    <SettingsPane width="page" testId="space-members" title={t("spaceMembers.title")} description={t("spaceMembers.body")}>

      {/* Shared with the tenant screen. Only `types` and the role list differ. */}
      <GranteeRoleForm
        testId="space-grant"
        roleTestId="space-grant-capability"
        types={showGroups ? ["user", "group"] : ["user"]}
        type={showGroups ? mode : "user"}
        onTypeChange={(m) => setMode(m)}
        query={query}
        onQueryChange={setQuery}
        picked={picked}
        onPick={(c) => { setPicked(c ? { grantee: `user:${c.sub}`, label: memberLabel(c.sub, c.displayName, t("spaceMembers.unknownMember")) } : null); if (c) setQuery(""); }}
        candidates={candidates.data ?? []}
        groupName={groupName}
        onGroupNameChange={setGroupName}
        knownGroups={groups.data ?? []}
        roleOptions={[
          ...GRANTABLE_FOR(callerManages).map((c) => ({
            value: `builtin:${c}`,
            label: presetLabel(c, t),
            hint: <RoleCaps origin="role" scope="space" builtinCapability={c} />,
          })),
          ...customRoles.map((r) => ({
            value: `role:${r.id}`,
            label: r.name,
            hint: <RoleCaps origin="role" scope="space" roleCapabilities={r.capabilities} />,
          })),
        ]}
        role={pick}
        onRoleChange={(v) => { setPick(v); if (v !== `builtin:${MODERATION_ADDON_ON}`) setModerateAddon(false); }}
        onAdd={addUnified}
        pending={grant.isPending || assignRole.isPending}
      />
      {/* Only managers may grant moderate, so only they see the add-on. */}
      {callerManages && (pick === `builtin:${MODERATION_ADDON_ON}` || pick === "builtin:manage") && (
        <label className="mt-1 flex items-center gap-2 text-sm" data-testid="space-grant-moderate-addon">
          {/* on Full access it is shown as included: manage confers moderate in the model */}
          <input type="checkbox" checked={pick === "builtin:manage" || moderateAddon} disabled={pick === "builtin:manage"}
            onChange={(e) => setModerateAddon(e.target.checked)} data-testid="space-grant-moderate" />
          {t("spaceMembers.moderatorAddon")}
        </label>
      )}
      {/* The same can/cannot sentence as the Roles tab. */}
      {(() => {
        const roleCaps = pick.startsWith("role:") ? customRoles.find((r) => `role:${r.id}` === pick)?.capabilities : undefined;
        const builtin = pick.startsWith("builtin:") ? (pick === `builtin:${MODERATION_ADDON_ON}` && moderateAddon ? "moderate" : pick.slice("builtin:".length)) : undefined;
        if (!roleCaps && !builtin) return null;
        return <p className="mt-1 text-xs text-fg-dim" data-testid="space-grant-can-line">{canCannotSentence(t, { builtinCapability: builtin, roleCapabilities: roleCaps, scope: "space" })}</p>;
      })()}
      {/* A failed search must not look like "no matches". */}
      {mode === "user" && candidates.isError && (
        <p className="mt-1 text-xs text-fg-dim" data-testid="space-grant-candidates-failed">{t("adminAuth.memberSearchFailed")}</p>
      )}
      {/* Warn up front when the plan rules out group grants. An absent flag means unknown: show nothing. */}
      {mode === "group" && entitlements.data?.customRoles === false && (
        <p className="mt-1 text-xs text-fg-dim" data-testid="space-grant-group-upgrade">
          {groupUpgradeText}{" "}<UpgradeAction testId="space-grant-group-upgrade-action" />
        </p>
      )}
      {mode === "group" && groups.isError && (
        <p className="mt-1 text-xs text-fg-dim" data-testid="space-grant-groups-failed">{t("spaceMembers.groupSearchFailed")}</p>
      )}
      {assignable.isError && (
        <p className="mt-1 text-xs text-fg-dim" data-testid="space-grant-roles-failed">
          {t("common.loadFailed")}{" "}
          <button type="button" className="cursor-pointer text-[var(--accent)]" onClick={() => { void assignable.refetch(); }} data-testid="space-grant-roles-retry">{t("common.loadRetry")}</button>
        </p>
      )}

      {/* Bounded scrolling box shared with other long settings lists. */}
      <ListBox className="flex flex-col gap-0" data-testid="space-member-list">
        {membersLoading && showMembersSkeleton && <PanelRowsSkeleton testid="space-members-skeleton" />}
        {mergedRows.map((r) => (
          <ListRow key={r.key} data-testid="space-member-item" data-kind={r.kind} data-principal={r.kind === "grant" ? r.grantee : r.principal}>
            {/* Changed in place, because revoke + re-add would drop access in between.
                No `uppercase`: custom role names keep their author's spelling. */}
            {r.managed || r.locked || r.frozen ? (
              /* Managed, or a row this caller may not change: read-only badge instead of a control
                 the server would refuse. */
              <Badge tone={r.capability === "manage" ? "accent" : "neutral"} className="min-w-[52px]" data-cap={r.capability} {...(r.locked || r.frozen ? { "data-testid": "space-grant-locked" } : {})} {...(r.frozen && !r.locked ? { "data-tip": t("spaceMembers.roleFrozen") } : {})}>{r.badge}</Badge>
            ) : (
              /* No tooltip wrapper: `ui/Select` already shows the RoleCaps panel for the current value. */
              <>
                <Select
                  size="sm"
                  value={rowValue(r)}
                  ariaLabel={t("spaceMembers.capability")}
                  testId="space-member-role-select"
                  options={rowRoleOptions(rowValue(r))}
                  onChange={(next) => changeRowRole(r, next)}
                />
                {/* Toggles between Can edit and moderate. moderate includes Can edit, so no confirm. */}
                {callerManages && r.kind === "grant" && (r.capability === MODERATION_ADDON_ON || r.capability === "moderate") && (
                  <label className="flex flex-none items-center gap-1 text-xs text-fg-dim" data-testid="space-member-moderate-addon">
                    <input type="checkbox" checked={r.capability === "moderate"} data-testid="space-member-moderate"
                      disabled={grant.isPending}
                      onChange={(e) => changeRowRole(r, e.target.checked ? "builtin:moderate" : `builtin:${MODERATION_ADDON_ON}`)} />
                    {t("spaceMembers.moderatorAddonShort")}
                  </label>
                )}
              </>
            )}
            <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
              {r.label}
              {adminSplit.noted.has(r.kind === "grant" ? r.grantee : r.principal) && (
                <span className="block text-xs text-fg-dim" data-testid="space-member-admin-note">{t("spaceMembers.workspaceAdminNote")}</span>
              )}
            </span>
                {/* Read-only rows from the retired group-role mappings, until the conversion migration has
                    run. Remove with the group_role_mappings table. */}
            {r.managed ? (
              <span className="flex-none rounded bg-panel-2 px-1.5 py-px text-[length:var(--text-xs)] uppercase tracking-wide text-fg-dim" data-testid="space-grant-managed" data-tip={t("spaceMembers.managedByMapping")}>{t("spaceMembers.managedBadge")}</span>
            ) : r.locked ? (
              /* The server would refuse this revoke, so the × is hidden instead of disabled. */
              null
            ) : r.kind === "grant" ? (
              /* No confirm: a grant can be re-added in one step. */
              <IconButton aria-label={t("spaceMembers.revoke")} data-testid="space-grant-revoke" variant="danger"
                disabled={revoke.isPending}
                onClick={() => {
                  // Revoke all folded capabilities in one request so a partial failure cannot leave
                  // one behind.
                  const caps = revokeCapsForRow(r) as PageRelation[];
                  revoke.mutate(caps.length > 1 ? { grantee: r.grantee, capabilities: caps } : { grantee: r.grantee, capability: caps[0]! }, {
                    onSuccess: (data) => notifyRevokeOutcome(t, data),
                    onError: (err) => notifyRevokeError(t, err),
                  });
                }}>
                <X size={14} />
              </IconButton>
            ) : (
              /* No confirm: an assignment can be re-added in one step. */
              <IconButton aria-label={t("spaceMembers.revoke")} data-testid="space-role-assign-revoke" variant="danger"
                disabled={unassignRole.isPending}
                onClick={() => unassignRole.mutate(r.assignmentId, {
                  onSuccess: (data) => notifyRevokeOutcome(t, data),
                  onError: (err) => notifyRevokeError(t, err),
                })}>
                <X size={14} />
              </IconButton>
            )}
          </ListRow>
        ))}
        {/* Workspace admins: read-only, their access comes from the admin role. */}
        {!membersLoading && adminSplit.collapsed && (
          <ListRow data-testid="space-member-admins-summary">
            <button type="button" className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-left text-sm"
              aria-expanded={adminsOpen} onClick={() => setAdminsOpen((o) => !o)} data-testid="space-member-admins-toggle">
              {adminsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              {t("spaceMembers.workspaceAdminsSummary", { count: automaticAdmins.length })}
            </button>
          </ListRow>
        )}
        {!membersLoading && showAutomaticAdmins && automaticAdmins.map((a) => (
          <ListRow key={`w:${a.grantee}`} data-testid="space-member-inherited" data-principal={a.grantee} data-tip={t("spaceMembers.workspaceAdminTip")}>
            <Badge tone="accent" className="min-w-[52px]" data-cap="manage">{presetLabel("manage", t)}</Badge>
            <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
              {a.label}
              <span className="block text-xs text-fg-dim">{t("spaceMembers.workspaceAdminNote")}</span>
            </span>
          </ListRow>
        ))}
        {(access.isError || roleAssignments.isError || workspaceAdmins.isError) && (
          <LoadFailed testId="space-members-failed" onRetry={() => { void access.refetch(); void roleAssignments.refetch(); void workspaceAdmins.refetch(); }} />
        )}
        {/* Only once every query has answered without error. */}
        {!membersLoading && !access.isError && !roleAssignments.isError && !workspaceAdmins.isError && mergedRows.length === 0 && (
          <p className="text-sm text-fg-dim" data-testid="space-members-empty">{t("spaceMembers.empty")}</p>
        )}
      </ListBox>

      {/* Role replacement confirm. Not ConfirmDialog's delete defaults: only a manager demotion is
          styled as dangerous. */}
      <ConfirmDialog
        open={pendingAdd !== null}
        title={t("spaceMembers.replaceTitle")}
        message={pendingAdd
          ? t(pendingAdd.manager ? "spaceMembers.managerReplaceConfirm" : "spaceMembers.replaceConfirm",
              { who: pendingAdd.who, current: pendingAdd.current, next: pendingAdd.next })
          : ""}
        confirmLabel={t("spaceMembers.replaceAction")}
        tone={pendingAdd?.manager ? "danger" : "primary"}
        confirmTestId="space-role-replace-confirm"
        onClose={() => setPendingAdd(null)}
        onConfirm={() => { pendingAdd?.run(); setPendingAdd(null); }}
      />

      {/* Comment audience (space#comment_open), off by default. */}
      <div className="mt-8 border-t border-border pt-4" data-testid="comment-open">
        <SectionHeader heading={t("spaceMembers.commentAudienceTitle")} description={t("spaceMembers.commentAudienceBody")} />
        {/* On a failed read the switches are disabled so no guessed "off" is shown. */}
        {commentOpen.isError && (
          <p className="mb-2 text-xs text-fg-dim" data-testid="comment-open-failed">
            {t("common.loadFailed")}{" "}
            <button type="button" className="cursor-pointer text-[var(--accent)]" onClick={() => { void commentOpen.refetch(); }} data-testid="comment-open-retry">{t("common.loadRetry")}</button>
          </p>
        )}
        {([
          { key: "guests" as const, label: t("spaceMembers.commentGuests"), testId: "comment-open-guests", onKey: "spaceMembers.commentGuestsOn", offKey: "spaceMembers.commentGuestsOff" },
          { key: "members" as const, label: t("spaceMembers.commentMembers"), testId: "comment-open-members", onKey: "spaceMembers.commentMembersOn", offKey: "spaceMembers.commentMembersOff" },
        ]).map(({ key, label: lbl, testId, onKey, offKey }) => {
          const on = !!commentOpen.data?.[key];
          return (
            <label key={key} className="mb-2 flex items-start gap-2 text-sm">
              {/* data-on is kept for existing tests. */}
              <Switch checked={on} testId={testId} data-on={on}
                disabled={commentOpen.isLoading || commentOpen.isError || setCommentOpen.isPending}
                onChange={(v) => toggleCommentOpen(key, v)} />
              <span>
                {lbl}
                <span className="block text-xs text-fg-dim" data-testid={`${testId}-delta`}>{commentToggleDelta(t, on ? onKey : offKey)}</span>
              </span>
            </label>
          );
        })}
        <p className="mb-0 mt-3 text-sm" data-testid="comment-effective-summary">
          {commentAudienceSummary(t, {
            members: !!commentOpen.data?.members,
            guests: !!commentOpen.data?.guests,
          })}
        </p>
      </div>
    </SettingsPane>
  );
}
