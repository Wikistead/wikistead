import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { ChevronRight, Globe, Link2, Lock, Users } from "lucide-react";
import { LoadFailed } from "./LoadFailed";
import {
  usePageAccess, useGrantAccess, useRevokeAccess, usePagePrivate, useSetPrivate, usePagePublic, useSetPublic,
  useWorkspacePublicSurface, usePublished, useTenantGroups, useShareLinks, useRevokeShareLink, usePageMemberCandidates,
  usePageCommentAudience, useSetPageCommentAudience, usePageAssignableRoles, useRoleAssignments, useAssignRole,
  useUnassignRole, useResolvedSpace, useSpaceAccess, usePageRestrictions, useRestrict,
  type PageRelation, type PageMeta, type RoleAssignment, type PageGrant,
} from "../data/queries";
import { foldGrantsByPrincipal } from "../settings/grant-dispatch";
import { notifyRevokeOutcome, notifyRevokeError } from "../settings/revoke-feedback";
import { RoleCaps, RoleTip } from "./RoleTip";
import { capRoleName, presetLabel, roleDisplayName } from "../settings/role-nouns";
import { ConfirmDialog } from "./dialogs";
import { notify } from "./toast";
import { Select } from "./Select";
import { Button } from "./Button";
import { Input } from "./Input";
import { Avatar } from "./Avatar";
import { Switch } from "./Switch";
import { ChoiceMenu, type ChoiceMenuOption } from "./ChoiceMenu";
import { GuestLinkPanel } from "./GuestLinks";
import { DraftLinkNotice, showDraftLinkNotice } from "./DraftLinkNotice";
import { memberLabel } from "./principal-label";
import { useSession } from "../session/SessionProvider";
import { problemToast } from "../data/problem-message";
import { ACTION_ICONS } from "../components/ui/action-icons";
import { LoadingRows } from "./Skeleton";

// A group the server did not name: the raw id followed by the word "group". Prefer the server's
// `groupName` when a payload carries one (the FGA id is a tenant-salted hash).
const groupPrincipalLabel = (principal: string, groupWord: string) =>
  `${principal.replace(/^group:/, "").replace(/#member$/, "")} (${groupWord})`;

// The member-facing parts of the share dialog: invite box, people with access, and general access.
// Rendered only for page managers. The server re-checks `manage` / `share` on each call.

type T = (key: string, opts?: Record<string, unknown>) => string;

/**
 * One person or group in the share dialog. Where the dialog is narrow the controls move under the
 * name, so the name is not cut down to a letter.
 */
function PersonRow({ lead, name, detail, detailTestId, children, ...attrs }: {
  lead: ReactNode;
  name: ReactNode;
  detail: ReactNode;
  detailTestId?: string;
  children?: ReactNode;
  "data-testid": string;
  "data-principal"?: string;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 py-1" {...attrs}>
      {lead}
      <div className="flex min-w-0 flex-[1_1_9rem] flex-col">
        <span className="truncate text-sm text-foreground">{name}</span>
        <span className="truncate text-xs text-fg-dim" data-testid={detailTestId}>{detail}</span>
      </div>
      <div className="ml-auto flex items-center gap-3 empty:hidden">{children}</div>
    </div>
  );
}

/** One section of the share dialog: a small heading over its controls. */
export function ShareSection({ id, heading, testId, aside, children, className }: {
  id: string;
  heading: ReactNode;
  testId: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section aria-labelledby={`${id}-heading`} data-testid={testId} data-share-section={id} className={className ?? "mt-5 first:mt-0"}>
      <div className="mb-2 flex items-center gap-2">
        <h3 id={`${id}-heading`} className="m-0 text-xs font-semibold text-fg-dim">{heading}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

/**
 * The inherited roster minus people who already have their own row, so nobody appears twice. Their
 * space roles move to their direct row (`alsoFromSpace`).
 */
export function collapseInherited<T extends { grantee: string }>(
  roster: readonly T[], directPrincipals: readonly string[],
): { inheritedOnly: T[]; alsoFromSpace: Map<string, T[]> } {
  const direct = new Set(directPrincipals);
  const inheritedOnly: T[] = [];
  const alsoFromSpace = new Map<string, T[]>();
  for (const g of roster) {
    if (direct.has(g.grantee)) alsoFromSpace.set(g.grantee, [...(alsoFromSpace.get(g.grantee) ?? []), g]);
    else inheritedOnly.push(g);
  }
  return { inheritedOnly, alsoFromSpace };
}

/**
 * Run mutations in sequence, each only after the previous one succeeded. Changing a permission adds the
 * new grant before removing the old, so a failed add never leaves the person with nothing. Exported for
 * tests.
 */
export type Step = (next: (data?: unknown) => void, fail: (err: unknown) => void) => void;
export function runSteps(steps: readonly Step[], onDone: (last?: unknown) => void, onFail: (err: unknown, index: number) => void) {
  const go = (i: number, last?: unknown) => {
    if (i >= steps.length) { onDone(last); return; }
    steps[i]!((d) => go(i + 1, d), (e) => onFail(e, i));
  };
  go(0);
}

// The five built-ins a page grant can carry, strongest first.
const PAGE_BUILTINS = ["manage", "moderate", "edit", "comment", "view"] as const;
// Menu order: the preset ladder, weakest first. Moderation is offered as "Can edit" plus the add-on,
// since the page menu is a single choice per person.
export const PAGE_MENU_ORDER = ["view", "comment", "edit", "moderate", "manage"] as const;
const builtinRank = (rel: string) => { const i = PAGE_BUILTINS.indexOf(rel as (typeof PAGE_BUILTINS)[number]); return i === -1 ? PAGE_BUILTINS.length : i; };

function usePermissionOptions(pageId: string, open: boolean) {
  const { t } = useTranslation();
  const assignable = usePageAssignableRoles(pageId, open);
  // Every entry is a role name, built-ins included. Hovering an option shows what it grants.
  const options = [
    ...PAGE_MENU_ORDER.map((c) => ({
      value: `builtin:${c}`,
      label: presetLabel(c, t),
      hint: <RoleCaps origin="role" scope="page" builtinCapability={c} />,
    })),
    ...(assignable.data?.custom ?? []).map((r) => ({
      value: `role:${r.id}`,
      label: r.name,
      hint: <RoleCaps origin="role" scope="page" roleCapabilities={r.capabilities} />,
    })),
  ];
  return { options, assignable };
}

type Target = { grantee: string } | { groupName: string };

// What a pick does: a built-in is a page grant (one relation per call, and the editor composite exists
// only at space scope), a custom role is an assignment.
function useAddAccess(pageId: string) {
  const grant = useGrantAccess(pageId);
  const assignRole = useAssignRole();
  const add = (pick: string, target: Target): Step => (next, fail) => {
    if (pick.startsWith("role:")) {
      // The assignment route expects `principal` and rejects the grant's `grantee` with 400.
      const who = "grantee" in target ? { principal: target.grantee } : { groupName: target.groupName };
      assignRole.mutate({ roleId: pick.slice("role:".length), resourceType: "page", resourceId: pageId, ...who }, { onSuccess: next, onError: fail });
    } else {
      grant.mutate({ ...target, relation: pick.slice("builtin:".length) as PageRelation }, { onSuccess: next, onError: fail });
    }
  };
  return { add, pending: grant.isPending || assignRole.isPending };
}

// ── 1: invite ─────────────────────────────────────────────────────────────────
type Picked = { kind: "user"; grantee: string; label: string } | { kind: "group"; groupName: string; label: string };

export function PageInviteSection({ pageId, page, open }: { pageId: string; page: PageMeta; open: boolean }) {
  const { t } = useTranslation();
  const { options, assignable } = usePermissionOptions(pageId, open);
  const { add, pending } = useAddAccess(pageId);
  const { data: groups, isError: groupsError } = useTenantGroups(page.spaceId ?? "", open && !!page.spaceId);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Picked | null>(null);
  // The picker value is prefixed with its mechanism, so a custom role named `edit` is never mistaken
  // for the capability.
  const [pick, setPick] = useState<string>("builtin:view");
  // Member typeahead (page#manage-gated endpoint). One box for people and groups: groups are the space's
  // group names matched locally, people come from the server search.
  const candidates = usePageMemberCandidates(open && !picked ? pageId : null, query);
  const q = query.trim().toLowerCase();
  const groupHits = !picked && q ? (groups ?? []).filter((g) => g.toLowerCase().includes(q)).slice(0, 8) : [];
  const userHits = !picked && q ? candidates.data ?? [] : [];

  const invite = () => {
    // The target is a chosen candidate, never the raw text in the box.
    if (!picked) return;
    const target: Target = picked.kind === "group" ? { groupName: picked.groupName } : { grantee: picked.grantee };
    runSteps([add(pick, target)],
      () => { notify.success(t("toast.accessGranted")); setQuery(""); setPicked(null); },
      () => notify.error(t("toast.actionFailed")));
  };

  return (
    <ShareSection id="share-invite" heading={t("shareAccess.inviteTitle")} testId="share-section-invite">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1">
          <Input
            className="w-full"
            inputSize="sm"
            data-testid="grant-sub"
            value={picked ? picked.label : query}
            placeholder={t("shareAccess.invitePlaceholder")}
            aria-label={t("shareAccess.invitePlaceholder")}
            onChange={(e) => { setPicked(null); setQuery(e.target.value); }}
          />
          {(groupHits.length > 0 || userHits.length > 0) && (
            <ul className="absolute left-0 right-0 top-[calc(100%+2px)] z-20 m-0 max-h-60 list-none overflow-y-auto rounded-md border border-border bg-panel p-1 shadow-md" data-testid="grant-candidates">
              {userHits.map((c) => {
                const label = memberLabel(c.sub, c.displayName, t("spaceMembers.unknownMember"));
                return (
                  <li key={`u:${c.sub}`}>
                    <button type="button" data-testid="grant-candidate"
                      className="flex w-full cursor-pointer items-center gap-2 rounded-sm border-none bg-transparent px-2 py-1.5 text-left text-sm text-foreground hover:bg-panel-2"
                      onClick={() => setPicked({ kind: "user", grantee: `user:${c.sub}`, label })}>
                      <Avatar name={label} seed={c.sub} size={20} />
                      <span className="min-w-0 truncate">{label}</span>
                    </button>
                  </li>
                );
              })}
              {groupHits.map((g) => (
                <li key={`g:${g}`}>
                  <button type="button" data-testid="grant-group-candidate"
                    className="flex w-full cursor-pointer items-center gap-2 rounded-sm border-none bg-transparent px-2 py-1.5 text-left text-sm text-foreground hover:bg-panel-2"
                    onClick={() => setPicked({ kind: "group", groupName: g, label: g })}>
                    <GroupMark size={20} />
                    <span className="min-w-0 truncate">{g}</span>
                    <span className="ml-auto text-xs text-fg-dim">{t("shareAccess.groupTag")}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <Select value={pick} onChange={setPick} ariaLabel={t("permissions.relation")} testId="grant-relation" size="sm" options={options} />
        <Button variant="primary" size="sm" data-testid="grant-add" disabled={pending || !picked} onClick={invite}><ACTION_ICONS.invite size={14} aria-hidden /> {t("shareAccess.invite")}</Button>
      </div>
      {/* These lookups feed the invite box, so a failed one must not look like "nothing to offer". */}
      {groupsError && <p className="mt-1 text-xs text-fg-dim" data-testid="grant-groups-failed">{t("spaceMembers.groupSearchFailed")}</p>}
      {candidates.isError && <p className="mt-1 text-xs text-fg-dim" data-testid="grant-candidates-failed">{t("adminAuth.memberSearchFailed")}</p>}
      {assignable.isError && (
        <p className="mt-1 text-xs text-fg-dim" data-testid="grant-roles-failed">
          {t("common.loadFailed")}{" "}
          <button type="button" className="cursor-pointer text-[var(--accent)]" onClick={() => { void assignable.refetch(); }} data-testid="grant-roles-retry">{t("common.loadRetry")}</button>
        </p>
      )}
    </ShareSection>
  );
}

function GroupMark({ size = 28 }: { size?: number }) {
  return (
    <span className="flex shrink-0 items-center justify-center rounded-[24%] bg-panel-2 text-fg-dim" style={{ width: size, height: size }} aria-hidden>
      <Users size={Math.round(size * 0.5)} />
    </span>
  );
}

// ── 2: the people who have access ─────────────────────────────────────────────
type Entry = { kind: "grant"; grant: PageGrant } | { kind: "role"; assignment: RoleAssignment };
const entryPick = (e: Entry) => e.kind === "grant" ? `builtin:${e.grant.relation}` : e.assignment.roleId ? `role:${e.assignment.roleId}` : `assignment:${e.assignment.id}`;

/** One row per principal over the page's direct grants and role assignments. Exported for tests. */
export function directRows(grants: readonly PageGrant[], assignments: readonly RoleAssignment[]) {
  const rows = new Map<string, { principal: string; groupName?: string; displayName?: string | null; entries: Entry[] }>();
  const at = (principal: string) => {
    let r = rows.get(principal);
    if (!r) { r = { principal, entries: [] }; rows.set(principal, r); }
    return r;
  };
  for (const g of grants) {
    const r = at(g.grantee);
    r.groupName ??= g.groupName;
    r.displayName ??= g.displayName;
    r.entries.push({ kind: "grant", grant: g });
  }
  for (const a of assignments) {
    const r = at(a.principal);
    r.groupName ??= a.groupName;
    r.displayName ??= a.displayName;
    r.entries.push({ kind: "role", assignment: a });
  }
  // The row's permission is its strongest built-in grant, else its first role (one row per principal).
  return [...rows.values()].map((r) => {
    const sorted = [...r.entries].sort((a, b) =>
      (a.kind === "grant" ? builtinRank(a.grant.relation) : PAGE_BUILTINS.length) - (b.kind === "grant" ? builtinRank(b.grant.relation) : PAGE_BUILTINS.length));
    return { ...r, entries: sorted, value: entryPick(sorted[0]!) };
  });
}

export function PagePeopleSection({ pageId, page, open, onNavigate, onOpenRestrictions }: {
  pageId: string;
  page: PageMeta;
  open: boolean;
  /** Called when a link here leaves the dialog (the space's member settings). */
  onNavigate?: () => void;
  onOpenRestrictions?: () => void;
}) {
  const { t } = useTranslation();
  const { sub } = useSession() as { sub?: string | null };
  const self = sub ? `user:${sub}` : null;
  const access = usePageAccess(pageId, open);
  const pageAssignments = useRoleAssignments("page", pageId, open);
  const { options, assignable } = usePermissionOptions(pageId, open);
  // The assignment carries only the custom role's id. Its capabilities come from the definitions
  // already loaded for this page.
  const roleCapsById = new Map((assignable.data?.custom ?? []).map((r) => [r.id, r.capabilities as readonly string[]]));
  const { add } = useAddAccess(pageId);
  const revoke = useRevokeAccess(pageId);
  const unassignRole = useUnassignRole();
  const { data: restrictions, isError: restrictionsError } = usePageRestrictions(pageId, open);
  const restrict = useRestrict(pageId);
  const { data: ownPrivate, isLoading: isPrivateLoading, isError: isPrivateError } = usePagePrivate(pageId, open);
  // A page above can close this one to the space too.
  const isPrivate = page.privateInherited ? true : ownPrivate;
  // Inherited access. The space roster is manage-gated, so only space managers fetch it.
  const space = useResolvedSpace(page.spaceId, open && !!page.spaceId);
  const canReadRoster = space?.capability === "manage" || space?.canManageAccess === true;
  const spaceAccess = useSpaceAccess(page.spaceId ?? "", open && canReadRoster && isPrivate === false);

  const rows = directRows(access.data ?? [], pageAssignments.data ?? []);
  const { inheritedOnly, alsoFromSpace } = collapseInherited(
    !isPrivate && canReadRoster ? spaceAccess.data ?? [] : [],
    rows.map((r) => r.principal),
  );
  // People removed from this page are counted in the note below and are not listed as inheriting access.
  const removed = new Set((restrictions ?? []).map((r) => r.principal));
  const inheritedRows = foldGrantsByPrincipal(inheritedOnly).filter(({ row }) => !removed.has(row.grantee));

  const nameOf = (r: { principal: string; groupName?: string; displayName?: string | null }) =>
    r.groupName ?? (r.principal.startsWith("group:") ? groupPrincipalLabel(r.principal, t("permissions.group")) : memberLabel(r.principal, r.displayName, t("spaceMembers.unknownMember")));
  const you = (principal: string) => principal === self ? <span className="text-fg-dim"> {t("shareAccess.you")}</span> : null;
  const lead = (r: { principal: string }, name: string) => r.principal.startsWith("group:") ? <GroupMark /> : <Avatar name={name} seed={r.principal} size={28} />;

  const removeStep = (e: Entry): Step => (next, fail) => {
    if (e.kind === "grant") revoke.mutate({ grantee: e.grant.grantee, relation: e.grant.relation }, { onSuccess: next, onError: fail });
    else unassignRole.mutate(e.assignment.id, { onSuccess: next, onError: fail });
  };
  const removeAll = (entries: readonly Entry[]) => runSteps(entries.map(removeStep),
    (last) => notifyRevokeOutcome(t, last as Parameters<typeof notifyRevokeOutcome>[1]),
    (err) => notifyRevokeError(t, err));
  const change = (row: (typeof rows)[number], next: string) => {
    const target: Target | null = row.principal.startsWith("group:") ? (row.groupName ? { groupName: row.groupName } : null) : { grantee: row.principal };
    if (!target) return;
    const held = row.entries.some((e) => entryPick(e) === next);
    runSteps([...(held ? [] : [add(next, target)]), ...row.entries.filter((e) => entryPick(e) !== next).map(removeStep)],
      () => notify.success(t("toast.saved")),
      (err, i) => (i === 0 && !held ? notify.error(t("toast.actionFailed")) : notifyRevokeError(t, err)));
  };

  const spaceName = space?.name;
  return (
    <ShareSection id="share-people" heading={t("shareAccess.peopleTitle")} testId="share-section-people">
      <div className="flex flex-col gap-1" data-testid="grant-list">
        {rows.map((r) => {
          const name = nameOf(r);
          const fromSpace = alsoFromSpace.get(r.principal);
          const base: ChoiceMenuOption[] = options.map(({ value, label }) => ({ value, label }));
          const rowOptions: ChoiceMenuOption[] = base.some((o) => o.value === r.value) ? base : [...base, {
            value: r.value,
            label: r.entries[0]!.kind === "role" ? roleLabel(r.entries[0]!.assignment, t) : r.value,
          }];
          const current = rowOptions.find((o) => o.value === r.value)?.label ?? "";
          const isSelf = r.principal === self;
          const top = r.entries[0]!;
          const isRole = top.kind === "role";
          const isGroupWithoutName = r.principal.startsWith("group:") && !r.groupName;
          return (
            <PersonRow key={r.principal} data-testid="grant-item" data-principal={r.principal}
              lead={lead(r, name)} name={<>{name}{you(r.principal)}</>} detailTestId="grant-source"
              detail={fromSpace
                ? t("shareAccess.sourcePageAndSpace", { role: fromSpace.map((g) => presetLabel(g.capability, t)).join(", ") })
                : t("shareAccess.sourcePage")}>
              {/* You cannot remove or demote yourself here, so a slip cannot lock you out. */}
              {/* Colour shows the origin (accent for a role, neutral for a grant), and hover shows what the
                  permission grants. */}
              <RoleTip as="control" origin={isRole ? "role" : "grant"} scope="page" testId="grant-origin"
                builtinCapability={isRole ? undefined : top.kind === "grant" ? top.grant.relation : undefined}
                roleCapabilities={isRole && top.kind === "role" && top.assignment.roleId ? roleCapsById.get(top.assignment.roleId) : undefined}>
              {isSelf
                ? <span className="whitespace-nowrap px-2 text-sm text-fg-dim" data-testid="grant-permission-self">{current}</span>
                : (
                  <ChoiceMenu
                    look="ghost"
                    value={r.value}
                    // An unnamed group cannot be re-granted (the grant route takes the name), so its menu
                    // offers only its current role and Remove.
                    options={isGroupWithoutName ? [{ value: r.value, label: current }] : rowOptions}
                    onChange={(v) => change(r, v)}
                    actions={[{ value: "remove", label: t("shareAccess.remove"), danger: true, testId: "grant-remove" }]}
                    onAction={() => removeAll(r.entries)}
                    ariaLabel={t("shareAccess.permissionFor", { name })}
                    testId="grant-permission"
                  />
                )}
              </RoleTip>
            </PersonRow>
          );
        })}
        {/* A failed or unsettled fetch never renders as "nobody has access here". */}
        {(access.isLoading || pageAssignments.isLoading)
          ? <LoadingRows testid="permissions-loading" />
          : (access.isError || pageAssignments.isError)
            ? <LoadFailed testId="permissions-failed" onRetry={() => { void access.refetch(); void pageAssignments.refetch(); }} />
            : null}

        {/* Inherited access, read-only (changed in the space's member settings). Waits for the private
            flag, since a private page inherits nothing. */}
        {!isPrivateLoading && !isPrivateError && (
          <div className="flex flex-col gap-1" data-testid="inherited-access">
            <PersonRow data-testid="inherited-summary" lead={<GroupMark />} detailTestId="inherited-state"
              name={spaceName ? t("shareAccess.inheritedMembersOf", { space: spaceName }) : t("shareAccess.inheritedMembers")}
              detail={isPrivate ? t("shareAccess.notInherited") : t("shareAccess.fromSpace")}>
              {canReadRoster && page.spaceId && (
                <Link to={`/spaces/${page.spaceId}/settings/members`} onClick={() => onNavigate?.()} data-testid="inherited-settings-link"
                  className="whitespace-nowrap px-2 text-xs text-[var(--accent)] no-underline hover:underline">
                  {t("shareAccess.spaceSettingsLink")}
                </Link>
              )}
            </PersonRow>
            {!isPrivate && canReadRoster && (
              spaceAccess.isLoading
                ? <LoadingRows testid="inherited-loading" />
                : spaceAccess.isError
                  ? <LoadFailed testId="inherited-failed" onRetry={() => { void spaceAccess.refetch(); }} />
                  : inheritedRows.map(({ row: g }) => {
                    const name = nameOf({ principal: g.grantee, groupName: g.groupName, displayName: g.displayName });
                    return (
                      <PersonRow key={g.grantee} data-testid="inherited-item" lead={lead({ principal: g.grantee }, name)}
                        name={<>{name}{you(g.grantee)}</>} detail={t("shareAccess.fromSpace")}>
                        <span className="whitespace-nowrap px-2 text-sm text-fg-dim" data-testid="inherited-role" data-tip={t("shareAccess.inheritedRoleTip")}>{capRoleName(g.capability, t)}</span>
                        {/* Per-person removal. People only: groups cannot be removed from a page, and you
                            cannot remove yourself. */}

                        {g.grantee.startsWith("user:") && g.grantee !== self && (
                          <Button variant="ghost" size="sm" data-testid="inherited-remove-from-page" disabled={restrict.isPending}
                            aria-label={`${t("permissions.restrictAdd")}: ${name}`}
                            onClick={() => restrict.mutate({ principal: g.grantee }, { onSuccess: () => notify.success(t("toast.saved")), onError: problemToast(t) })}>
                            {t("permissions.restrictAdd")}
                          </Button>
                        )}
                      </PersonRow>
                    );
                  })
            )}
            {!isPrivate && !canReadRoster && (
              <p className="m-0 pl-10 text-xs text-fg-dim" data-testid="inherited-roster-hint">{t("shareAccess.inheritedRosterHint")}</p>
            )}
          </div>
        )}
        {/* The deny list lives in the page's ⋯ menu instead of the share dialog, but who is kept
            out is part of "who can open this", so the count is said here. */}
        {restrictionsError && (
          <p className="m-0 mt-1 text-xs text-fg-dim" data-testid="people-restricted-failed">{t("shareAccess.restrictedCheckFailed")}</p>
        )}
        {(restrictions?.length ?? 0) > 0 && (
          <p className="m-0 mt-1 text-xs text-fg-dim" data-testid="people-restricted-note">
            {t("shareAccess.restrictedNote", { count: restrictions!.length })}
            {onOpenRestrictions && (
              <>{" "}<button type="button" className="cursor-pointer text-[var(--accent)]" onClick={onOpenRestrictions} data-testid="people-restricted-open">{t("shareAccess.restrictedOpen")}</button></>
            )}
          </p>
        )}
      </div>
    </ShareSection>
  );
}

const roleLabel = (a: RoleAssignment, t: T) => a.builtin ? roleDisplayName({ builtin: a.builtin }, t) : a.roleName;

// ── 3: general access ─────────────────────────────────────────────────────────
// One choice for "who can open this", four rungs of one ladder, each mapped onto existing calls:
//   invited  = the allow list (private)                         → setPrivate(true), after a confirm
//   space    = not private, not public, no guest link
//   link     = space members + anyone holding a guest link     → the share-link create / revoke calls
//   web      = the anonymous grant (public)                      → setPublic(true)
export type GeneralAccess = "invited" | "space" | "link" | "web";

/** The rung the reads describe. A live link on a private page (legacy) still reads as "invited". A page
 *  that is private only because of one above it can have links of its own. */
export function generalAccessOf(s: { isPrivate: boolean; isPublic: boolean; linkCount: number; privateInherited?: boolean }): GeneralAccess {
  return s.isPublic ? "web" : s.isPrivate ? "invited" : s.linkCount > 0 ? "link" : s.privateInherited ? "invited" : "space";
}

export function GeneralAccessSection({ pageId, page, open, origin, onOpenFreeze, onNavigate }: {
  pageId: string;
  page: PageMeta;
  open: boolean;
  origin: string;
  onOpenFreeze?: () => void;
  /** Called before a link leaves the dialog for another screen (the admin console's public tab). */
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const { data: isPrivate, isLoading: isPrivateLoading, isError: isPrivateError, refetch: refetchIsPrivate } = usePagePrivate(pageId, open);
  const setPrivate = useSetPrivate(pageId);
  const space = useResolvedSpace(page.spaceId, open && !!page.spaceId);
  const resource = { type: "page", id: pageId } as const;
  const links = useShareLinks(resource, open);
  const revokeLink = useRevokeShareLink();
  const linkCount = links.data?.length ?? 0;
  // The tenant switch, from the member-readable GET /public-surface so non-admin managers can read it.
  // Unknown while loading or on failure, and neither counts as "off". When off, "web" is still listed but
  // disabled with the reason.
  const { isAdmin } = useSession();
  const surface = useWorkspacePublicSurface(open);
  const surfaceOn = surface.data === true;
  const surfaceUnknown = surface.isError;
  const surfaceOff = surface.data === false;
  const { data: publicState, isLoading: publicStateLoading, isError: publicStateError, refetch: refetchPublicState } = usePagePublic(pageId, open);
  const isPublic = !!publicState?.public;
  const publicViaSpace = !!publicState?.effectivePublic && !isPublic;
  const { data: published, isError: publishedError } = usePublished(pageId);
  const isPublished = !!published?.publishedAt; // only a published page can be made public
  const setPublic = useSetPublic(pageId);
  const publicError = (err: unknown) => {
    // the server returns a specific reason (400 draft / 403 parent switch / 409 private).
    const status = (err as { status?: number })?.status;
    notify.error(t(status === 400 ? "permissions.publicErrorDraft"
      : status === 403 ? "permissions.publicErrorSurface"
      : status === 409 ? "permissions.publicErrorPrivate"
      : "toast.actionFailed"));
  };
  const publicUrl = `${origin}/pub/${pageId}`;
  const copyPublicUrl = async () => {
    try { await navigator.clipboard.writeText(publicUrl); notify.success(t("toast.copied")); }
    catch { notify.error(t("toast.actionFailed")); }
  };

  // "Anyone with the link" chosen before a link exists: the link settings show first, since permission
  // and expiry are fixed at creation.
  const [linkChosen, setLinkChosen] = useState(false);
  const inherited = page.privateInherited === true;
  const serverValue = generalAccessOf({ isPrivate: !!isPrivate, isPublic, linkCount, privateInherited: inherited });
  const value: GeneralAccess = linkChosen && !isPrivate && !isPublic ? "link" : serverValue;
  // The value is only claimed once every read it depends on has answered.
  const stateUnknown = isPrivateLoading || isPrivateError || publicStateLoading || publicStateError || surface.isLoading || links.isLoading || links.isError;
  const publicLocked = surfaceUnknown && isPublic; // public, but not this viewer's to change
  const pending = setPrivate.isPending || setPublic.isPending || revokeLink.isPending;
  const [confirmPrivate, setConfirmPrivate] = useState(false);
  const [confirmLinksOff, setConfirmLinksOff] = useState(false);

  const privateStep = (v: boolean): Step => (next, fail) => setPrivate.mutate(v, { onSuccess: next, onError: fail });
  const publicStep = (v: boolean): Step => (next, fail) => setPublic.mutate(v, { onSuccess: next, onError: fail });
  const saved = () => notify.success(t("toast.saved"));
  const failed = () => notify.error(t("toast.actionFailed"));

  // Turning link sharing off kills every live link for good, so only the confirm runs this.
  const turnLinksOff = () => {
    setConfirmLinksOff(false);
    const revokes: Step[] = (links.data ?? []).map((l) => (next, fail) => revokeLink.mutate({ id: l.id, resource }, { onSuccess: next, onError: fail }));
    runSteps([...(value === "web" ? [publicStep(false)] : []), ...revokes],
      () => { setLinkChosen(false); saved(); }, (err, i) => (value === "web" && i === 0 ? publicError(err) : failed()));
  };

  const choose = (next: string) => {
    if (next === value) return;
    if (next === "invited") { setConfirmPrivate(true); return; } // revokes the guest links
    if (next === "space") {
      if (value === "invited") { runSteps([privateStep(false)], () => { setLinkChosen(false); saved(); }, failed); return; }
      if (linkCount > 0) { setConfirmLinksOff(true); return; } // a revoked link is dead for good
      if (value === "link") { setLinkChosen(false); return; } // chosen but never created: nothing to undo
      runSteps([publicStep(false)], () => { setLinkChosen(false); saved(); }, publicError); // web, no links
      return;
    }
    if (next === "link") {
      const lift = value === "invited" && isPrivate ? [privateStep(false)] : value === "web" ? [publicStep(false)] : [];
      runSteps(lift, () => { setLinkChosen(true); if (lift.length) saved(); }, (err) => (value === "web" ? publicError(err) : failed()));
      return;
    }
    // next === "web". From private this is two calls in order: the server refuses a private page going
    // public (409). If the second fails, the page is left open to space members, and the toast says so.
    if (value === "invited") {
      runSteps([privateStep(false), publicStep(true)], () => { setLinkChosen(false); saved(); },
        (err, i) => (i === 0 ? failed() : notify.error(t("shareAccess.privateLiftedPublicFailed"))));
      return;
    }
    runSteps([publicStep(true)], () => { setLinkChosen(false); saved(); }, publicError);
  };

  const webDescription = inherited ? t("shareAccess.closedAbove")
    : surfaceOff ? t("shareAccess.generalWebSurfaceOff")
    : surfaceUnknown ? t("shareAccess.generalWebUnknown")
    : publishedError ? t("permissions.publicPublishCheckFailed")
    : !isPublished ? t("shareAccess.generalPublicDraft")
    : t("shareAccess.accessWebHint");
  const options: ChoiceMenuOption[] = [
    { value: "invited", label: t("shareAccess.accessInvited"), description: t("shareAccess.accessInvitedHint"), icon: <Lock size={16} aria-hidden /> },
  // The second rung is named after the space: it reaches whoever the space reaches.
    { value: "space", label: t("shareAccess.accessSpace", { space: space?.name ?? t("shareAccess.thisSpace") }), description: t(inherited ? "shareAccess.closedAbove" : "shareAccess.accessSpaceHint"), icon: <Users size={16} aria-hidden />, disabled: inherited },
    { value: "link", label: t("shareAccess.accessLink"), description: t("shareAccess.accessLinkHint"), icon: <Link2 size={16} aria-hidden /> },
    // A draft cannot be public (server 400), so the choice is disabled with the reason. It is also
    // disabled while the tenant switch is off or unknown.
    { value: "web", label: t("shareAccess.accessWeb"), description: webDescription, icon: <Globe size={16} aria-hidden />, disabled: inherited || !isPublished || !surfaceOn },
  ];
  const current = options.find((o) => o.value === value);
  const showLinks = !stateUnknown && (value === "link" || linkCount > 0);

  return (
    <ShareSection id="share-general" heading={t("shareAccess.generalTitle")} testId="share-section-general">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-panel-2 text-fg-dim" aria-hidden>
          {current?.icon ?? <Users size={16} />}
        </span>
        <div className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
          <ChoiceMenu
            look="ghost"
            align="start"
            className="-ml-2"
            value={value}
            options={options}
            onChange={choose}
            ariaLabel={t("shareAccess.generalTitle")}
            testId="general-access"
            disabled={stateUnknown || pending || publicLocked}
          />
          <p className="m-0 text-xs text-fg-dim" data-testid="general-access-hint">
            {isPrivateError ? t("permissions.privateCheckFailed")
              : publicStateError ? t("permissions.publicCheckFailed")
              : links.isError ? t("shareAccess.linksCheckFailed")
              : stateUnknown ? t("common.loading")
              : current?.description}
          </p>
          {(isPrivateError || publicStateError || links.isError) && (
            <button type="button" className="mt-0.5 block cursor-pointer text-xs text-[var(--accent)]" data-testid="general-access-retry"
              onClick={() => { if (isPrivateError) void refetchIsPrivate(); if (publicStateError) void refetchPublicState(); if (links.isError) void links.refetch(); }}>{t("common.loadRetry")}</button>
          )}
        </div>
      </div>
      {!stateUnknown && inherited && (
        <p className="mb-0 mt-2 text-xs text-fg-dim" data-testid="general-access-closed-above">{t("shareAccess.closedAbove")}</p>
      )}
      {/* The tenant switch could not be read (an admin-only route): say so instead of implying it is off. */}
      {!stateUnknown && surfaceUnknown && (
        <p className="mb-0 mt-2 text-xs text-fg-dim" data-testid="general-access-surface-unknown">
          {isPublic ? t("shareAccess.surfaceUnknownPublic") : t("shareAccess.surfaceUnknown")}
        </p>
      )}
      {/* An admin can turn the workspace switch on, so point at the tab. Anyone else asks one. */}
      {!stateUnknown && surfaceOff && (
        <p className="mb-0 mt-2 text-xs text-fg-dim" data-testid="general-access-surface-off">
          {isAdmin ? (
            <>
              {t("shareAccess.surfaceOff")}{" "}
              <Link to="/admin/public" onClick={() => onNavigate?.()} className="text-[var(--link)] underline" data-testid="general-access-surface-link">
                {t("shareAccess.surfaceOpenAdmin")}
              </Link>
            </>
          ) : t("shareAccess.surfaceOffAskAdmin")}
        </p>
      )}
      {isPublic && (
        <div className="mt-3 flex items-center gap-2" data-testid="public-url-row">
          <Input inputSize="sm" readOnly className="min-w-0 flex-1 font-mono text-xs" value={publicUrl} data-testid="public-url" aria-label={t("permissions.publicUrlLabel")} onFocus={(e) => e.currentTarget.select()} />
          <Button variant="default" size="sm" data-testid="public-url-copy" onClick={copyPublicUrl}><ACTION_ICONS.copy size={14} aria-hidden /> {t("permissions.copyUrl")}</Button>
        </div>
      )}
      {/* Reachable publicly via a public space even though this page is not. */}
      {publicViaSpace && <p className="mb-0 mt-2 text-xs text-fg-dim" data-testid="public-via-space">{t("shareAccess.publicViaSpace")}</p>}
      {/* The guest link's permission and expiry, right under the choice. Shown whenever a link is live,
          whatever the choice says, so a link is never alive and out of sight. */}
      {showLinks && (
        <div className="mt-3 rounded-md border border-border p-3" data-share-subsection="share-links">
          {value === "invited" && <p className="m-0 mb-2 text-xs text-fg-dim" data-testid="links-on-private">{t("shareAccess.linksOnPrivate")}</p>}
          {showDraftLinkNotice(published, publishedError) && <DraftLinkNotice />}
          <GuestLinkPanel resource={resource} origin={origin} open={open} />
        </div>
      )}
      {/* A frozen page still shares the same way. Say so here, where people look first. */}
      {page.frozen && (
        <p className="mb-0 mt-2 text-xs text-fg-dim" data-testid="general-access-frozen">
          {page.frozen === "full" ? t("shareAccess.frozenFull") : t("shareAccess.frozenGuests")}
          {onOpenFreeze && (
            <>{" "}<button type="button" className="cursor-pointer text-[var(--accent)]" onClick={onOpenFreeze} data-testid="general-access-frozen-open">{t("shareAccess.frozenOpen")}</button></>
          )}
        </p>
      )}
      {/* Privatising revokes the page's share links for good, so confirm. Never state an unread count. */}
      <ConfirmDialog
        stacked
        open={confirmPrivate}
        title={t("permissions.privateConfirmTitle")}
        message={links.isError ? t("permissions.privateConfirmBodyUnknown") : t("permissions.privateConfirmBody", { count: linkCount })}
        confirmLabel={t("permissions.privateConfirmAction")}
        confirmTestId="private-confirm"
        onClose={() => setConfirmPrivate(false)}
        onConfirm={() => {
          setConfirmPrivate(false);
          runSteps([privateStep(true)], () => { setLinkChosen(false); saved(); }, failed);
        }}
      />
      {/* Turning link sharing off revokes every link, and a revoked link is dead for good. */}
      <ConfirmDialog
        stacked
        open={confirmLinksOff}
        title={t("shareAccess.linksOffTitle")}
        message={t("shareAccess.linksOffBody", { count: linkCount })}
        confirmLabel={t("shareAccess.linksOffAction")}
        confirmTestId="links-off-confirm"
        onClose={() => setConfirmLinksOff(false)}
        onConfirm={turnLinksOff}
      />
    </ShareSection>
  );
}

// ── comment settings ──────────────────────────────────────────────────────────
// Per-page comment audience, additive only: a page can open what the space keeps closed, never narrow
// it. Collapsed, because it is rare.
export function PageCommentSettings({ pageId, open, expanded, onExpandedChange }: {
  pageId: string;
  open: boolean;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
}) {
  const { t } = useTranslation();
  const commentAudience = usePageCommentAudience(pageId, open);
  const setCommentAudience = useSetPageCommentAudience(pageId);
  return (
    <section className="mt-5 border-t border-border pt-3" data-testid="share-section-comments" data-share-section="share-comments" aria-labelledby="share-comments-heading">
      <Button variant="ghost" size="sm" className="-ml-2" data-testid="share-comments-toggle"
        aria-expanded={expanded} aria-controls="share-comments-panel" id="share-comments-heading"
        onClick={() => onExpandedChange(!expanded)}>
        <ChevronRight size={14} aria-hidden className={`transition-transform duration-150 ${expanded ? "rotate-90" : ""}`} />
        {t("permissions.commentAudienceTitle")}
      </Button>
      {expanded && (
        <div id="share-comments-panel" className="mt-2" data-testid="page-comment-audience">
          <p className="m-0 mb-2 text-xs text-fg-dim">{t("permissions.commentAudienceBody")}</p>
          {/* A failed read must not leave these enabled at a guessed "off". */}
          {commentAudience.isError && (
            <p className="mb-2 text-xs text-fg-dim" data-testid="page-comment-audience-failed">
              {t("common.loadFailed")}{" "}
              <button type="button" className="cursor-pointer text-[var(--accent)]" onClick={() => { void commentAudience.refetch(); }} data-testid="page-comment-audience-retry">{t("common.loadRetry")}</button>
            </p>
          )}
          {([
            { key: "guests" as const, label: t("permissions.commentGuests"), testId: "page-comment-guests" },
            { key: "members" as const, label: t("permissions.commentMembers"), testId: "page-comment-members" },
          ]).map(({ key, label: lbl, testId }) => {
            const on = !!commentAudience.data?.[key];
            return (
              <label key={key} className="mb-2 flex items-center gap-2 text-sm">
                <Switch checked={on} testId={testId} data-on={on}
                  disabled={commentAudience.isLoading || commentAudience.isError || setCommentAudience.isPending}
                  onChange={(v) => setCommentAudience.mutate({ [key]: v }, {
                    onSuccess: () => notify.success(t("toast.saved")),
                    onError: () => notify.error(t("toast.actionFailed")),
                  })} />
                <span>{lbl}</span>
              </label>
            );
          })}
        </div>
      )}
    </section>
  );
}
