import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { ListRow, ListBox } from "../ui/list-rows";
import { ScrollBox } from "../ui/ScrollBox";
import { useTranslation } from "react-i18next";
import { useSession } from "../session/SessionProvider";
import { useMail } from "../data/mail-delivery";
import { inviteOutcomeKey } from "../data/mail-claims";
import { Button } from "../ui/Button";
import { NoticeBand } from "../ui/NoticeBand";
import { ConfirmDialog, SecretDialog } from "../ui/dialogs";
import { Input } from "../ui/Input";
import { memberLabel } from "../ui/principal-label";
import { roleChangeRefusalKey } from "./role-change-refusal";
import { Select } from "../ui/Select";
import { Avatar } from "../ui/Avatar";
import {
  listMembers, listInvites, createInvite, revokeInvite, reissueInvite, changeRole, removeMember, eraseMemberAnalytics, enablePassword, removePassword, resetFactors,
  suspendMember, reactivateMember, getOrphanableDraftCount,
  ApiError, type Member, type Invite,
} from "../data/membersApi";
import { Users, KeyRound, Eraser, UserMinus, Ban, Undo2, ShieldOff, ChevronRight, IdCard, Loader2, ShieldPlus, Link2 } from "lucide-react";
import { withRoleTips } from "./role-option-tips";
import { useRoles, useRoleAssignments, useAssignRole, useAssignTenantTier, useUnassignRole, useTenantGroupNames, useTenantRoleDefaults, useMemberIdentitiesEnabled, useBillingUsage, useEntitlements, useBillingStatus, useGroupSources } from "../data/queries";
import { MemberIdentityLinksSection } from "./MemberIdentityLinksSection";
import { InviteDialog, type InviteSent } from "./InviteDialog";
import { computePendingInviteSeatDemand, inviteAvailability } from "./invite-seat-shortfall";
import { InviteButton, InviteSeatsFull } from "./InviteEntry";
import { InviteLinkDialog, useInviteLinkState } from "./InviteLinkDialog";
import { InviteLinkRequests } from "./InviteLinkRequests";
import { OrphanDraftsSection } from "./AdminOrphanDraftsTab";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "../components/ui/dialog";
import { RoleTip } from "../ui/RoleTip";
import { DOCS_ORIGIN } from "../app/product-name";
import { notify } from "../ui/toast";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { notifyRevokeOutcome, notifyRevokeError } from "./revoke-feedback";
import { buildTenantRoleRows, buildGroupRoleRows, buildUnifiedRows, filterMembers, roleOptions, currentRoleValue, groupRoleValue, revocableGroupGrants, groupConferredRoles, resolveRoleChoice } from "./tenant-role-rows";
import { GroupRolesMark } from "./GroupRolesMark";
import { RowLead, ROW_LEAD_PX } from "../ui/RowLead";
import { roleDisplayName, tenantTierCaps, TENANT_TIER_CAPS } from "./role-nouns";
import { GranteeRoleForm } from "./GranteeRoleForm";
import { OverflowMenu } from "../ui/OverflowMenu";
import { MemberStatusIcons, InviteUndeliverableMark, memberMenuValues, passwordAction, type MemberMenuValue } from "./member-status";
import { groupsOffered } from "./group-sources";
import { SettingsPane } from "./SettingsShell";

// Admin console members and invites. Every endpoint is admin-only and the server enforces it.
/** Where an operator sets the address invitation links are built from. */
const PUBLIC_ADDRESS_GUIDE = `${DOCS_ORIGIN}/reference/environment-variables/#runtime`;

/** The list's views: one table filtered by kind, and the pending invitations. */
const SEGMENTS = ["all", "members", "groups", "invites"] as const;
type Segment = (typeof SEGMENTS)[number];

export function MembersPage() {
  const { t } = useTranslation();
  const mail = useMail();
  // Never fall back to the raw subject id. `memberLabel` supplies the shared "unknown member" wording.
  const unknownMember = t("spaceMembers.unknownMember");
  const nameOf = (m: { sub: string; displayName?: string | null; email?: string | null }): string =>
    memberLabel(m.sub, m.displayName || m.email, unknownMember);
  const { token, sub: me, tenantId } = useSession();
  const [members, setMembers] = useState<Member[]>([]);
  // The member whose identity links are expanded in place (at most one at a time).
  const [expandedIdentities, setExpandedIdentities] = useState<string | null>(null);
  const memberIdentitiesEnabled = useMemberIdentitiesEnabled().data === true;
  // Client-side seat estimate only. `seats` is null without billing, meaning "never short". A failed fetch
  // stays in `usage.isError` so the invite dialog offers a retry instead of assuming unbilled.
  const usage = useBillingUsage();
  const seats = usage.data?.seats ?? null;
  // The shared add-flow (user or group, then who, then which role), as on the space screen. It and the
  // row's role control converge on the same state: one role per principal.
  const [granteeType, setGranteeType] = useState<"user" | "group">("user");
  const [userQuery, setUserQuery] = useState("");
  const [pickedUser, setPickedUser] = useState<{ grantee: string; label: string } | null>(null);
  const [groupName, setGroupName] = useState("");
  const [groupRole, setGroupRole] = useState("");
  const [invites, setInvites] = useState<Invite[]>([]);
  // Informational "if every pending invite joins, M more seats are needed". The per-batch shortfall
  // lives in InviteDialog, next to the addresses.
  const pendingSeatDemand = computePendingInviteSeatDemand(seats, invites.length);
  // A plan whose seats are all taken and cannot be bought gets an explanation instead of the invite form.
  const ent = useEntitlements();
  const billingStatus = useBillingStatus();
  const availability = inviteAvailability(seats, ent.data?.maxSeats);
  const [forbidden, setForbidden] = useState(false);
  // The roster's load failure. Invite failures are shown in the invite dialog.
  const [error, setError] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const linkState = useInviteLinkState(token, !forbidden);
  const [grantOpen, setGrantOpen] = useState(false);
  const [segment, setSegment] = useState<Segment>("all");
  // One secret dialog for invite and password-setup links. `mint` marks a row-opened invite: no link is
  // issued until asked, since minting would invalidate the one the recipient has.
  const [lastLink, setLastLink] = useState<
    { kind: "invite" | "password"; url?: string; emailed?: boolean; mint?: { id: string; email: string } } | null
  >(null);
  // Reopening right after a close races Radix's DismissableLayer: the old instance's async
  // outside-pointerdown wipes the new state. A key bumped on each fresh open remounts it.
  const lastLinkSessionRef = useRef(0);
  const openLastLink = useCallback((value: NonNullable<typeof lastLink>) => {
    lastLinkSessionRef.current += 1;
    setLastLink(value);
  }, []);
  // Every irreversible action (removal, DSAR erasure, invite revoke) goes through one ConfirmDialog.
  const [confirming, setConfirming] = useState<{ key?: string; title: string; message: string; warning?: string; confirmLabel: string; tone?: "danger" | "primary"; run: () => void } | null>(null);
  // Built-in roles live in members.role, custom roles in role_assignment rows. The row dispatches to
  // whichever the chosen role belongs to.
  const roles = useRoles();
  const assignments = useRoleAssignments("tenant", tenantId);
  const assignRole = useAssignRole();
  // Tier grants take a capability (no role id) and apply to groups only.
  const assignTier = useAssignTenantTier();
  const unassignRole = useUnassignRole();
  const [filter, setFilter] = useState("");
  // `member`'s capabilities depend on a tenant setting, so its tooltip stays empty until the defaults load.
  const tierDefaults = useTenantRoleDefaults();
  const tierCaps = tenantTierCaps(tierDefaults.data?.member);

  // The filter is a server query, since the list is paged. Debounced so each keystroke is not a request.
  const [query, setQuery] = useState("");
  useEffect(() => {
    const id = window.setTimeout(() => setQuery(filter), 250);
    return () => window.clearTimeout(id);
  }, [filter]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // First load only, so the initial render does not look like an empty tenant. Cleared once in
  // `refresh()` and never set again: refetches must not blank the table.
  const [initialLoading, setInitialLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const [m, i] = await Promise.all([listMembers(token, { q: query }), listInvites(token)]);
      setMembers(m.members);
      setNextCursor(m.nextCursor);
      setInvites(i);
      setForbidden(false);
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) setForbidden(true);
      else setError(t("members.loadFailed"));
    } finally {
      setInitialLoading(false);
    }
  }, [token, query]);

  useEffect(() => { void refresh(); }, [refresh]);
  // A fast first load never shows the skeleton at all.
  const showMembersSkeleton = useDelayedFlag(initialLoading);

  // Fetches the next page when the user scrolls to the end of the box.
  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const more = await listMembers(token, { cursor: nextCursor, q: query });
      setMembers((prev) => [...prev, ...more.members]);
      setNextCursor(more.nextCursor);
    } catch { /* the box keeps what it has, and the error surfaces on the next refresh */ }
    finally { setLoadingMore(false); }
  }, [token, query, nextCursor, loadingMore]);

  // A single invite opens its link in the secret dialog so the admin can hand it over. Several get a
  // toast with the count.
  const onInvitesSent = async (sent: InviteSent[], { closing }: { closing: boolean }) => {
    if (closing) setInviteOpen(false);
    // Links built on a configured address for another host may lead nowhere. Persistent, since it is
    // about the deployment.
    const mismatch = sent.find((x) => x.addressMismatch)?.addressMismatch;
    if (mismatch) notify.persistent("invite-address-mismatch", t("members.inviteAddressMismatch"), t("members.inviteAddressMismatchDetail", mismatch));
    if (closing && sent.length === 1) {
      const only = sent[0]!;
      openLastLink({ kind: "invite", url: only.inviteUrl ?? undefined, emailed: only.emailed });
    } else {
      notify.success(t("members.invitesSent", { count: sent.length }));
      if (sent.some((s) => !s.emailed)) notify.info(t(mail.pick("members.invitesSendFailed", "members.invitesNotEmailed")));
    }
    await refresh();
  };

  // Which invite-link reissue button, if any, is in flight.
  const [mintPending, setMintPending] = useState<"link" | "mail" | null>(null);

  const guarded = (fn: () => Promise<void>) => async () => {
    setError(null);
    try { await fn(); await refresh(); }
    catch (e) {
      // The server's error code picks the message. A toast, because an inline paragraph above the
      // list would be out of view while the user operates a row.
      notify.error(t(roleChangeRefusalKey(e)));
    }
  };

  const groupNames = useTenantGroupNames();
  const roleRows = new Map(
    buildTenantRoleRows(members, assignments.data ?? [], roles.data?.custom ?? []).map((r) => [r.sub, r]),
  );
  // The server already applied the query.
  const shownMembers = members;
  // People and groups share one list: a group holding a tenant role is a principal like any other.
  const groupRows = buildGroupRoleRows(assignments.data ?? [], t("spaceMembers.unknownGroup"), t("spaceMembers.group"), t("spaceMembers.groupNotSeen"));
  // Without a group source a typed group name matches nobody, so group options are hidden.
  const groupSources = useGroupSources();
  const showGroups = groupsOffered(groupSources.data, groupSources.isError, groupRows.length > 0);
  const shownGroups = filter.trim() ? groupRows.filter((g) => g.label.toLowerCase().includes(filter.trim().toLowerCase())) : groupRows;
  const tenantCustomRoles = (roles.data?.custom ?? []).filter((r) => r.scope === "tenant");
  const unified = buildUnifiedRows(
    segment === "groups" ? [] : shownMembers,
    segment === "members" ? [] : shownGroups,
    new Set(), groupConferredRoles(assignments.data ?? [], tenantCustomRoles), unknownMember,
  );
  const needle = filter.trim().toLowerCase();
  const shownInvites = needle ? invites.filter((i) => (i.email ?? "").toLowerCase().includes(needle)) : invites;
  const tenantCustom = tenantCustomRoles;
  const knownGroups = groupNames.data ?? [];
  // The add form's user search uses the roster this screen already holds.
  const userCandidates = userQuery.trim() && !pickedUser
    ? filterMembers(members, userQuery).slice(0, 8).map((m) => ({ sub: m.sub, displayName: m.displayName || m.email }))
    : [];

  // Shared by the row's Select and the add form so the convergence rules cannot diverge between them.
  const applyUserRole = (sub: string, value: string) => {
    const row = roleRows.get(sub);
    const choice = resolveRoleChoice(value, tenantCustom);
    if (choice.kind === "tier") {
      // A tier replaces the whole role, so drop any custom role first. Otherwise the control would snap
      // back on the next read. `guarded` reports errors, including the last-admin refusal.
      void guarded(async () => {
        // error-path: the async body runs inside guarded(), whose catch words the refusal (roleChangeRefusalKey)
        for (const c of row?.custom ?? []) await unassignRole.mutateAsync(c.assignmentId);
        await changeRole(token, sub, choice.role);
      })();
    } else if (choice.kind === "custom") {
      // Assigning replaces: the server writes the new role before removing the old ones.
      assignRole.mutate({ roleId: choice.roleId, resourceType: "tenant", resourceId: tenantId, principal: `user:${sub}` }, {
        onSuccess: () => notify.success(t("toast.saved")),
        onError: () => notify.error(t("toast.actionFailed")),
      });
    }
  };

  if (forbidden) {
    return <SettingsPane width="page" title={t("members.title")} description={t("members.adminOnly")} />;
  }

  return (
    <SettingsPane width="page" title={t("members.title")}>
      {error && (
        <NoticeBand kind="danger" title={t("members.errorTitle")} testId="members-error" role="alert" className="mb-2">
          {error}
        </NoticeBand>
      )}

      {/* Pending link join requests, and link joins refused for lack of a seat (the link never buys one). */}
      <InviteLinkRequests token={token} pending={linkState.data?.pendingRequests ?? 0} onChanged={linkState.reload} />
      {linkState.data?.link && linkState.data.link.seatRefusals > 0 && (
        <NoticeBand kind="info" testId="invite-link-seat-refusals-page" className="mb-2" title={t("inviteLink.seatRefusalsTitle")}>
          <p className="m-0">{t("inviteLink.seatRefusalsPage")}</p>
          <button type="button" className="mt-1 text-[var(--accent)]" data-testid="invite-link-seat-refusals-open" onClick={() => setLinkOpen(true)}>{t("inviteLink.open")}</button>
        </NoticeBand>
      )}

      {availability.kind === "full" && (
        <InviteSeatsFull cap={availability.cap} plan={ent.data?.requiredPlans?.maxSeats}
          heldAtFloor={ent.data?.seatsPurchasable === true} billingCustomer={billingStatus.data?.billingCustomer} />
      )}

      {/* Toolbar over one list: find, filter by kind, and the primary actions on the right. */}
      <div className="mb-3 flex flex-wrap items-center gap-2 lg:flex-nowrap" data-testid="members-toolbar">
        <div role="group" aria-label={t("members.segmentLabel")} className="flex w-full flex-none rounded-md border border-border p-0.5 sm:inline-flex sm:w-auto" data-testid="members-segments">
          {SEGMENTS.filter((key) => key !== "groups" || showGroups).map((key) => {
            const count = key === "invites" ? invites.length : key === "groups" ? groupRows.length : null;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={segment === key}
                data-testid={`members-segment-${key}`}
                onClick={() => setSegment(key)}
                className={`inline-flex h-[26px] flex-1 items-center justify-center gap-1.5 rounded-[5px] px-2.5 text-sm transition-colors sm:flex-none ${
                  segment === key ? "bg-panel-2 font-medium text-foreground" : "text-fg-dim hover:text-foreground"
                }`}
              >
                {t(`members.segment.${key}`)}
                {count != null && count > 0 && <span className="text-xs tabular-nums text-fg-dim">{count}</span>}
              </button>
            );
          })}
        </div>
        <Input inputSize="sm" className="w-full min-w-0 sm:w-auto sm:min-w-[9rem] sm:flex-1" value={filter} onChange={(e) => setFilter(e.target.value)}
          placeholder={t(segment === "invites" ? "members.filterInvitesPlaceholder" : "members.filterPlaceholder")}
          aria-label={t("members.filterLabel")} data-testid="members-filter" />
        <div className="flex w-full flex-none items-center gap-2 sm:ml-auto sm:w-auto">
          {/* Segments are 26px + 2px padding + 1px border per side = 32px, matching the sm Input and
              Buttons (h-8). On a phone each toolbar row spans the full width. */}
          <Button variant="default" size="sm" className="flex-1 sm:flex-none" data-testid="tenant-grant-open" onClick={() => setGrantOpen(true)}>
            <ShieldPlus size={14} aria-hidden />
            {t("members.grantTitle")}
          </Button>
          <Button variant="default" size="sm" className="flex-1 sm:flex-none" data-testid="workspace-invite-link-open" onClick={() => setLinkOpen(true)}>
            <Link2 size={14} aria-hidden />
            {t("inviteLink.open")}
            {(linkState.data?.pendingRequests ?? 0) > 0 && (
              <span className="ml-1 rounded-full bg-primary px-1.5 text-xs text-primary-foreground" data-testid="invite-link-requests-badge"
                aria-label={t("inviteLink.requestsTitle", { n: linkState.data?.pendingRequests ?? 0 })}>
                {linkState.data?.pendingRequests}
              </span>
            )}
          </Button>
          <InviteButton full={availability.kind === "full"} onOpen={() => setInviteOpen(true)} />
        </div>
      </div>

      <Dialog open={grantOpen} onOpenChange={setGrantOpen}>
        <DialogContent data-testid="tenant-grant-dialog" className="sm:max-w-[640px]">
          <DialogHeader>
            <DialogTitle>{t("members.grantTitle")}</DialogTitle>
            <DialogDescription>{t("members.grantBody")}</DialogDescription>
          </DialogHeader>
      <GranteeRoleForm
        testId="tenant-grant"
        types={showGroups ? ["user", "group"] : ["user"]}
        type={showGroups ? granteeType : "user"}
        onTypeChange={setGranteeType}
        query={userQuery}
        onQueryChange={setUserQuery}
        picked={pickedUser}
        onPick={(c) => { setPickedUser(c ? { grantee: `user:${c.sub}`, label: memberLabel(c.sub, c.displayName, unknownMember) } : null); if (c) setUserQuery(""); }}
        candidates={userCandidates}
        groupName={groupName}
        onGroupNameChange={setGroupName}
        knownGroups={knownGroups}
        // The empty first entry is the placeholder: a Select with no matching option renders as a
        // bare chevron with no width.
        roleOptions={[
          { value: "", label: t("adminRoles.rolePlaceholder") },
          ...withRoleTips(roleOptions(roles.data?.custom ?? [], tierCaps, t), "tenant"),
        ]}
        role={groupRole}
        onRoleChange={setGroupRole}
        pending={assignRole.isPending || assignTier.isPending}
        onAdd={() => {
          const choice = resolveRoleChoice(groupRole, tenantCustom);
          if (choice.kind === "none") return;
          if (granteeType === "user") {
            if (!pickedUser) return;
            applyUserRole(pickedUser.grantee.slice("user:".length), groupRole);
            setPickedUser(null); setUserQuery(""); setGroupRole(""); setGrantOpen(false);
            return;
          }
          if (!groupName.trim()) return;
          const done = {
            onSuccess: () => { notify.success(t("toast.saved")); setGroupName(""); setGroupRole(""); setGrantOpen(false); },
            onError: () => notify.error(t("toast.actionFailed")),
          };
          if (choice.kind === "tier") assignTier.mutate({ capability: choice.role, groupName: groupName.trim() }, done);
          else assignRole.mutate({ roleId: choice.roleId, resourceType: "tenant", resourceId: tenantId, groupName: groupName.trim() }, done);
        }}
      />

        </DialogContent>
      </Dialog>

      {/* A fixed-height box that scrolls and fetches the next page at the bottom. */}
      {segment !== "invites" && (
      <ScrollBox data-testid="members-scroller" onReachEnd={() => void loadMore()}>
      {initialLoading ? (
        showMembersSkeleton && <div className="p-2"><PanelRowsSkeleton rows={5} testid="members-skeleton" /></div>
      ) : (
      <>
      <table aria-label={t("members.listTitle")} style={{ width: "100%", borderCollapse: "collapse", marginBottom: 32 }}>
        <thead>
          <tr style={{ textAlign: "left", borderBottom: "1px solid var(--border, #333)" }}>
            <th style={{ padding: "8px 4px" }}>{t("members.member")}</th><th>{t("members.role")}</th><th></th>
          </tr>
        </thead>
        <tbody>
          {unified.map((row) => row.kind === "group" ? (
            <tr key={row.key} style={{ borderBottom: "1px solid var(--border, #222)" }} data-testid="member-row-group">
              <td style={{ padding: "8px 4px" }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  {/* A 16px icon in a 24px box, so group and member names start at the same x. */}
                  <RowLead>
                    <Users size={16} aria-hidden data-testid="row-kind-group" />
                  </RowLead>
                  <span data-testid="group-name">{row.label}</span>
                </span>
              </td>
              <td data-testid="member-roles">
                <Select
                  size="sm"
                  value={groupRoleValue(row.group)}
                  ariaLabel={t("members.roleFor", { sub: row.label })}
                  testId="member-role-select"
                  options={[
                    // The placeholder is disabled: choosing it must not revoke anything. Revoking lives
                    // in the row's ⋯ menu with the other destructive actions.
                    { value: "", label: t("adminRoles.rolePlaceholder"), disabled: true },
                    ...withRoleTips(roleOptions(roles.data?.custom ?? [], tierCaps, t), "tenant"),
                  ]}
                  onChange={(value) => {
                    const choice = resolveRoleChoice(value, tenantCustom);
                    const saved = { onSuccess: () => notify.success(t("toast.saved")), onError: () => notify.error(t("toast.actionFailed")) };
                    if (choice.kind === "none") return; // unreachable: the placeholder is disabled above
                    // Either way the server replaces the principal's other manual tenant assignments.
                    if (choice.kind === "tier") assignTier.mutate({ capability: choice.role, principal: row.key }, saved);
                    else assignRole.mutate({ roleId: choice.roleId, resourceType: "tenant", resourceId: tenantId, principal: row.key }, saved);
                  }}
                />
              </td>
              <td style={{ textAlign: "right" }}>
                {/* Same ⋯ menu as a member row, so destructive actions live in one place. */}
                {revocableGroupGrants(row.group).length > 0 && (
                  <OverflowMenu
                    testId="group-actions"
                    label={t("members.rowActions", { name: row.label })}
                    items={[{ value: "unassign", label: t("members.groupUnassign"), danger: true, testId: "group-unassign" }]}
                    onSelect={() => setConfirming({
                      title: t("members.groupUnassignTitle"),
                      message: t("members.groupUnassignConfirm", { group: row.label }),
                      confirmLabel: t("members.groupUnassign"),
                      run: () => {
                        // revocableGroupGrants skips machine-held rows such as those from directory sync.
                        for (const h of revocableGroupGrants(row.group)) {
                          unassignRole.mutate(h.assignmentId, { onSuccess: (data) => notifyRevokeOutcome(t, data), onError: (err) => notifyRevokeError(t, err) });
                        }
                      },
                    })}
                  />
                )}
              </td>
            </tr>
          ) : (
            (() => {
              const m = members.find((x) => x.sub === row.sub)!;
              // Suspended members stay listed (they hold a seat). Only the name is dimmed, so the status
              // marks keep 3:1 contrast.
              const dimmed = m.deactivatedAt != null;
              return (
            <Fragment key={m.sub}>
            <tr data-testid={dimmed ? "member-row-deactivated" : undefined}
              style={{ borderBottom: "1px solid var(--border, #222)" }}>
              <td style={{ padding: "8px 4px" }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <Avatar name={nameOf(m)} src={m.pictureUrl} seed={m.sub} size={ROW_LEAD_PX} />
                  <span data-testid="member-name" style={{ opacity: dimmed ? 0.7 : undefined }}>
                    {nameOf(m)}{m.sub === me && t("members.you")}
                  </span>
                  {/* Origin, added password and suspended marks. Each explains itself on hover. */}
                  <MemberStatusIcons member={m} />
                  {/* The identity-links toggle is in the row's ⋯ menu. This only marks the expanded row. */}
                  {expandedIdentities === m.sub && (
                    <ChevronRight size={13} className="rotate-90 text-fg-dim" aria-hidden />
                  )}
                </span>
              </td>
              {/* One control whose value is the member's role. Roles do not stack, so changing it
                  replaces the role. */}
              <td data-testid="member-roles">
                {/* Group-conferred roles sit beside the Select, never in it. */}
                <span className="inline-flex items-center">
                <Select
                  size="sm"
                  value={currentRoleValue(roleRows.get(m.sub) ?? { sub: m.sub, builtin: m.role, custom: [], addable: [] })}
                  // Read aloud, so it uses the display name. The subject id is never read.
                  ariaLabel={t("members.roleFor", { sub: nameOf(m) })}
                  testId="member-role-select"
                  options={withRoleTips(roleOptions(roles.data?.custom ?? [], tierCaps, t), "tenant")}
                  onChange={(value) => applyUserRole(m.sub, value)}
                />
                <GroupRolesMark roles={row.groupRoles ?? []} tierCaps={tierCaps} />
                </span>
              </td>
              <td style={{ textAlign: "right" }}>
                {/* Enabling a password adds a sign-in method to this account, while an invite would create a
                    second person. */}
                <OverflowMenu
                  testId="member-actions"
                  label={t("members.rowActions", { name: nameOf(m) })}
                  // memberMenuValues hides items the server would refuse. The server still enforces them.
                  items={[
                    {
                      value: "password",
                      // Sets up a password, or issues a fresh link for someone who already has one.
                      label: passwordAction(m) === "reissue" ? t("members.reissuePassword") : t("members.enablePassword"),
                      icon: <KeyRound size={14} />,
                      testId: passwordAction(m) === "reissue" ? "member-reissue-password" : "member-enable-password",
                    },
                    { value: "passwordRemove", label: t("members.removePassword"), icon: <KeyRound size={14} />, testId: "member-remove-password", danger: true },
                    // Not `danger`: it gives a locked-out member their account back.
                    { value: "factorReset", label: t("members.resetFactors"), icon: <ShieldOff size={14} />, testId: "member-reset-factors" },
                    { value: "suspend", label: t("members.suspend"), icon: <Ban size={14} />, testId: "member-suspend", danger: true },
                    { value: "reactivate", label: t("members.reactivate"), icon: <Undo2 size={14} />, testId: "member-reactivate" },
                    { value: "erase", label: t("members.eraseAnalytics"), icon: <Eraser size={14} />, testId: "member-erase-analytics", danger: true },
                    { value: "remove", label: t("members.remove"), icon: <UserMinus size={14} />, testId: "member-remove", danger: true },
                  ].filter((i) => memberMenuValues(m).includes(i.value as MemberMenuValue))
                    // Gated on memberIdentitiesEnabled. The per-member memberMenuValues do not apply.
                    .concat(memberIdentitiesEnabled ? [{
                      value: "identities",
                      label: expandedIdentities === m.sub ? t("members.identitiesHide") : t("members.identitiesShow"),
                      icon: <IdCard size={14} />,
                      testId: "member-identities-toggle",
                    }] : [])}
                  onSelect={(v) => {
                    if (v === "identities") {
                      setExpandedIdentities((cur) => (cur === m.sub ? null : m.sub));
                      return;
                    }
                    if (v === "password") {
                      // Not through `guarded`, which words every error as a role-change refusal. The
                      // server's refusal is deliberately uniform. Only a missing deployment address,
                      // which is not about the member, gets its own message.
                      void (async () => {
                        try {
                          const res = await enablePassword(token, m.sub);
                          openLastLink({ kind: "password", url: res.setupUrl });
                          notify.success(t(passwordAction(m) === "reissue" ? "members.reissuePasswordDone" : "members.enablePasswordDone"));
                        } catch (e) {
                          if (e instanceof ApiError && e.status === 400 && e.code === "deployment_has_no_address") {
                            notify.error(t("members.noAddressForPasswordLink"));
                          } else {
                            notify.error(e instanceof ApiError && e.status === 400
                              ? t("members.passwordSetupUnavailable")
                              : t("toast.actionFailed"));
                          }
                        }
                      })();
                      return;
                    }
                    if (v === "passwordRemove") {
                      // Confirmed first. The two known refusals get their own messages.
                      setConfirming({
                        title: t("members.removePasswordTitle"),
                        message: t("members.removePasswordConfirm", { name: nameOf(m) }),
                        confirmLabel: t("members.removePassword"),
                        run: () => void (async () => {
                          try {
                            await removePassword(token, m.sub);
                            await refresh();
                            notify.success(t("members.removePasswordDone"));
                          } catch (e) {
                            const code = e instanceof ApiError ? e.code : undefined;
                            notify.error(code === "last_way_in" ? t("members.removePasswordLastWayIn")
                              : code === "sso_exemption_required" ? t("members.removePasswordSsoFloor")
                              : t("toast.actionFailed"));
                          }
                        })(),
                      });
                      return;
                    }
                    if (v === "factorReset") {
                      // The confirmation says the member will have to enrol again.
                      setConfirming({
                        title: t("members.resetFactorsTitle"),
                        message: t("members.resetFactorsConfirm", { name: nameOf(m) }),
                        confirmLabel: t("members.resetFactors"),
                        run: () => void (async () => {
                          try {
                            await resetFactors(token, m.sub);
                            await refresh();
                            notify.success(t("members.resetFactorsDone"));
                          } catch (e) {
                            // Resetting your own factors is refused, so say so instead of a generic failure.
                            notify.error(e instanceof ApiError && e.code === "reset_self"
                              ? t("members.resetFactorsSelf")
                              : t("toast.actionFailed"));
                          }
                        })(),
                      });
                      return;
                    }
                    if (v === "suspend" || v === "reactivate") {
                      // Suspension clears group memberships, and only a directory sync restores them.
                      const isSuspend = v === "suspend";
                      setConfirming({
                        title: t(isSuspend ? "members.suspendTitle" : "members.reactivateTitle"),
                        message: t(isSuspend ? "members.suspendConfirm" : "members.reactivateConfirm",
                          { name: nameOf(m) }),
                        confirmLabel: t(isSuspend ? "members.suspend" : "members.reactivate"),
                        tone: isSuspend ? "danger" : "primary",
                        run: () => void guarded(async () => {
                          await (isSuspend ? suspendMember(token, m.sub) : reactivateMember(token, m.sub));
                        })(),
                      });
                      return;
                    }
                    if (v === "erase") {
                      setConfirming({ title: t("members.eraseAnalyticsTitle"), message: t("members.eraseAnalyticsConfirm", { name: nameOf(m) }), confirmLabel: t("members.eraseAnalytics"), run: () => void guarded(() => eraseMemberAnalytics(token, m.sub))() });
                      return;
                    }
                    // Removal can orphan drafts, so the confirmation shows the count, fetched only here
                    // (reads are logged). `key` keeps a late answer off a newer confirmation.
                    const key = `remove:${m.sub}:${Date.now()}`;
                    setConfirming({
                      title: t("members.removeTitle"),
                      key,
                      message: t("members.removeConfirm", { name: nameOf(m) }),
                      warning: t("members.removeDraftsNote"),
                      confirmLabel: t("members.remove"),
                      run: () => void guarded(() => removeMember(token, m.sub))(),
                    });
                    void getOrphanableDraftCount(token, m.sub)
                      .then((n) => {
                        setConfirming((c) => (c?.key === key
                          ? { ...c, warning: n > 0 ? t("members.removeOrphanableDrafts", { count: n }) : undefined }
                          : c));
                      })
                      .catch(() => {});
                  }}
                />
              </td>
            </tr>
              {expandedIdentities === m.sub && (
                <tr data-testid="member-identities-row" style={{ borderBottom: "1px solid var(--border, #222)" }}>
                  <td colSpan={3} style={{ padding: "8px 4px" }}>
                    <MemberIdentityLinksSection sub={m.sub} name={nameOf(m)} />
                  </td>
                </tr>
              )}
              </Fragment>
              );
            })()
          ))}
        </tbody>
      </table>
      {/* Shown only after the first load, and not when a query feeding `unified` failed. */}
      {unified.length === 0 && !error && !assignments.isError && !roles.isError && (
        <p className="px-2 py-2 text-sm text-fg-dim" data-testid="members-empty">{t(segment === "groups" ? "members.groupsEmpty" : "members.empty")}</p>
      )}
      </>
      )}
      {nextCursor && (
        <button type="button" data-testid="members-more" onClick={() => void loadMore()} disabled={loadingMore}
          className="m-2 rounded-md border border-border px-2 py-1 text-xs text-fg-dim">
          {t("spacePages.more")}
        </button>
      )}
      </ScrollBox>

      )}

      <InviteLinkDialog open={linkOpen} onClose={() => setLinkOpen(false)} token={token} state={linkState} />

      <InviteDialog
        open={inviteOpen}
        onClose={() => setInviteOpen(false)}
        roleOptions={withRoleTips(roleOptions(roles.data?.custom ?? [], tierCaps, t), "tenant")}
        tenantCustomRoles={tenantCustom}
        token={token}
        seats={seats}
        seatsUnknown={usage.isError}
        onRetrySeats={() => { void usage.refetch(); }}
        pendingInvitesCount={invites.length}
        onSent={onInvitesSent}
      />

      {/* A modal, because links come from several places on the screen. Password-setup links get
          their own title, and the emailed note applies only to invites. */}
      <SecretDialog
        key={lastLinkSessionRef.current}
        open={lastLink !== null}
        onClose={() => setLastLink(null)}
        testId={lastLink?.kind === "password" ? "password-setup-link" : "invite-link"}
        title={lastLink?.kind === "password" ? t("members.passwordLinkTitle") : t("members.inviteLinkOpen")}
        secret={lastLink?.url ?? ""}
        note={lastLink?.kind === "password"
          ? t("members.passwordLinkNote")
          // An invite has no url when the deployment has no address to build one from
          // (WKS_PUBLIC_BASE_URL unset, no verified custom domain).
          : lastLink && "emailed" in lastLink
            ? (lastLink.url ? t(inviteOutcomeKey(lastLink.emailed === true)) : (
              // Link the operator guide so no environment variable has to be named.
              <>
                {t("members.noAddressForLink")}{" "}
                <a href={PUBLIC_ADDRESS_GUIDE} target="_blank" rel="noreferrer" className="underline" data-testid="invite-link-address-guide">
                  {t("members.selfHostingGuide")}
                </a>
              </>
            ))
            : undefined}
        warn={lastLink?.mint ? t("members.inviteLinkWarn") : undefined}
        actions={lastLink?.mint && (
          <>
            {/* `guarded()` tracks no pending state, so each button tracks its own. */}
            <Button variant="primary" size="sm" data-testid="invite-link-mint" disabled={mintPending !== null}
              onClick={() => { setMintPending("link"); void guarded(async () => {
                const r = await reissueInvite(token, lastLink.mint!.id);
                setLastLink((s) => (s ? { ...s, url: r.inviteUrl ?? undefined, emailed: r.emailed } : s));
              })().finally(() => setMintPending(null)); }}>
              {mintPending === "link" && <Loader2 size={14} className="animate-spin" />}
              {t("members.inviteLinkMint")}
            </Button>
            {lastLink.mint.email !== t("members.noEmail") && mail.pick(
              <Button variant="ghost" size="sm" data-testid="invite-link-mint-mail" disabled={mintPending !== null}
                onClick={() => { setMintPending("mail"); void guarded(async () => {
                  const r = await reissueInvite(token, lastLink.mint!.id, { email: true });
                  setLastLink((s) => (s ? { ...s, url: r.inviteUrl ?? undefined, emailed: r.emailed } : s));
                })().finally(() => setMintPending(null)); }}>
                {mintPending === "mail" && <Loader2 size={14} className="animate-spin" />}
                {t(mail.key("members.inviteLinkMintMail"))}
              </Button>, null)}
          </>
        )}
      />

      {segment === "invites" && (
        <>
          {pendingSeatDemand && (
            <NoticeBand kind="info" title={t("members.pendingInvitesSeatNoticeTitle")} testId="pending-invites-seat-notice" className="mb-2">
              {t("members.pendingInvitesSeatNotice", { pending: invites.length, shortfall: pendingSeatDemand.additionalSeats })}
            </NoticeBand>
          )}
          {shownInvites.length === 0 ? (
            <p className="px-2 py-2 text-sm text-fg-dim" data-testid="invites-empty">{t("members.invitesEmpty")}</p>
          ) : (
          <ListBox data-testid="invite-list">
            {shownInvites.map((i) => (
              <ListRow key={i.id} data-testid="invite-row" data-invite={i.id}>
                {/* The address truncates and everything after it is fixed-width, so the buttons line up. */}
                <span className="min-w-0 flex-1 truncate" data-testid="invite-email">{i.email || t("members.noEmail")}</span>
                {i.mailUndeliverable === true && <InviteUndeliverableMark />}
                {/* Too many wrong codes. Reissuing the link reopens it. */}
                {i.codeLocked === true && (
                  <span className="flex-none text-xs text-[var(--state-warning-fg)]" data-testid="invite-code-locked">
                    {t("members.inviteCodeLocked")}
                    <span className="block text-fg-dim">{t("members.inviteCodeLockedHint")}</span>
                  </span>
                )}
                <span className="flex-none text-xs text-fg-dim" data-testid="invite-role-label">
                  <RoleTip origin="role" scope="tenant" roleCapabilities={i.role === "admin" ? TENANT_TIER_CAPS.admin : tierCaps.member ?? null}>
                    {roleDisplayName({ builtin: i.role }, t)}
                  </RoleTip>
                </span>
                {/* Issuing a new link, which invalidates the old one, is a separate press in the dialog. */}
                <Button variant="ghost" size="sm" className="flex-none" data-testid="invite-link-open"
                  onClick={() => openLastLink({ kind: "invite", mint: { id: i.id, email: i.email || t("members.noEmail") } })}>
                  {t("members.inviteLinkOpen")}
                </Button>
                <Button variant="dangerGhost" size="sm" className="flex-none" data-testid="invite-revoke"
                  onClick={() => setConfirming({ title: t("members.revokeTitle"), message: t("members.revokeConfirm", { email: i.email || t("members.noEmail") }), confirmLabel: t("common.revokeAction"), run: () => void guarded(() => revokeInvite(token, i.id))() })}>{t("members.revoke")}</Button>
              </ListRow>
            ))}
          </ListBox>
          )}
        </>
      )}

      {/* The roster is not a SettingsSection, so the divider and gap match SETTINGS_SECTION_GAP by hand. */}
      <OrphanDraftsSection className="mt-8 border-t border-border pt-6" />

      <ConfirmDialog
        open={confirming !== null}
        title={confirming?.title ?? ""}
        message={confirming?.message ?? ""}
        warning={confirming?.warning
          ? <p className="mb-0 mt-2 text-sm text-fg-dim" data-testid="members-confirm-warning">{confirming.warning}</p>
          : undefined}
        confirmTestId="members-confirm"
        confirmLabel={confirming?.confirmLabel ?? ""}
        tone={confirming?.tone ?? "danger"}
        onClose={() => setConfirming(null)}
        onConfirm={() => { confirming?.run(); setConfirming(null); }}
      />
    </SettingsPane>
  );
}
