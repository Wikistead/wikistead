import { ChevronDown, ChevronUp } from "lucide-react";
import { useEffect, useState } from "react";
import { ListBox } from "../ui/list-rows";
import { useTranslation } from "react-i18next";
import { ListState } from "../ui/ListState";
import { useOrphanDrafts, useClaimOrphanDraft, useReassignOrphanDraft, type OrphanDraftDTO } from "../data/queries";
import { listMembers } from "../data/membersApi";
import { useSession } from "../session/SessionProvider";
import { Button } from "../ui/Button";
import { MemberSearchInput, type MemberCandidate } from "../ui/MemberSearchInput";
import { memberLabel } from "../ui/principal-label";
import { SettingsSection } from "../ui/SettingsSection";
import { notify } from "../ui/toast";
import { SettingsPane } from "./SettingsShell";
import { problemToast } from "../data/problem-message";

// Orphan drafts (tenant#admin only): private drafts whose creator is gone and no active member can view.
// Claim grants the admin temporary access, and reassign hands it to a member and revokes that. The server
// enforces all of it. Non-admins get 404.

/** Who can take a draft over: active members matching the query, at most eight (the picker's size). */
function useOwnerCandidates(query: string, enabled: boolean): MemberCandidate[] {
  const { token } = useSession();
  const [candidates, setCandidates] = useState<MemberCandidate[]>([]);
  useEffect(() => {
    if (!enabled || !query.trim()) { setCandidates([]); return; }
    let live = true;
    // Debounced like the roster filter.
    const id = window.setTimeout(() => {
      listMembers(token, { q: query })
        .then((r) => {
          if (!live) return;
          setCandidates(r.members
            // Suspended members cannot open the draft, so they are not offered.
            .filter((m) => m.deactivatedAt == null)
            .slice(0, 8)
            .map((m) => ({ sub: m.sub, displayName: m.displayName || m.email })));
        })
        .catch(() => { if (live) setCandidates([]); });
    }, 250);
    return () => { live = false; window.clearTimeout(id); };
  }, [token, query, enabled]);
  return candidates;
}

/**
 * The server list plus drafts claimed in this visit. The server lists unreassigned claims as `claimed`;
 * the local hold covers the gap until refetch.
 */
function useOrphanHandoff(enabled = true) {
  const orphans = useOrphanDrafts(enabled);
  const [held, setHeld] = useState<OrphanDraftDTO[]>([]);
  const listed = orphans.data ?? [];
  const drafts = [...listed, ...held.filter((h) => !listed.some((o) => o.id === h.id))];
  return {
    orphans,
    drafts,
    claimedIds: new Set([...held.map((h) => h.id), ...listed.filter((o) => o.claimed).map((o) => o.id)]),
    hold: (d: OrphanDraftDTO) => setHeld((cur) => (cur.some((h) => h.id === d.id) ? cur : [...cur, d])),
    release: (id: string) => setHeld((cur) => cur.filter((h) => h.id !== id)),
  };
}
type Handoff = ReturnType<typeof useOrphanHandoff>;

function OrphanDraftRow({ draft, handoff }: { draft: OrphanDraftDTO; handoff: Handoff }) {
  const { t } = useTranslation();
  const claim = useClaimOrphanDraft();
  const reassign = useReassignOrphanDraft();
  const unknownMember = t("spaceMembers.unknownMember");
  // The claim is what unlocks the picker.
  const claimed = handoff.claimedIds.has(draft.id);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<{ grantee: string; label: string } | null>(null);
  const candidates = useOwnerCandidates(query, claimed && picked === null);

  return (
    <li className="border-b border-border py-3 last:border-b-0" data-testid="admin-orphan-row">
      <div className="font-medium">{draft.title || t("adminOrphans.untitled")}</div>
      <div className="text-xs text-fg-dim">{t("adminOrphans.createdOn", { date: new Date(draft.createdAt).toLocaleDateString() })}</div>
      {!claimed ? (
        <Button
          size="sm"
          className="mt-2"
          data-testid="admin-orphan-claim"
          disabled={claim.isPending}
          onClick={() =>
            claim.mutate(draft.id, {
              onSuccess: () => { handoff.hold(draft); notify.success(t("adminOrphans.claimed")); },
              onError: problemToast(t),
            })
          }
        >
          {t("adminOrphans.claim")}
        </Button>
      ) : (
        <div className="mt-2 flex max-w-[480px] items-center gap-2">
          <MemberSearchInput
            inputSize="sm"
            query={query}
            onQueryChange={setQuery}
            picked={picked}
            onPick={(c) => {
              setPicked(c ? { grantee: c.sub, label: memberLabel(c.sub, c.displayName, unknownMember) } : null);
              if (c) setQuery("");
            }}
            candidates={candidates}
            placeholder={t("common.memberSearch")}
            ariaLabel={t("adminOrphans.newOwnerLabel")}
            inputTestId="admin-orphan-owner-input"
            listTestId="admin-orphan-owner-candidates"
            itemTestId="admin-orphan-owner-candidate"
            unknownMemberLabel={unknownMember}
          />
          <Button
            size="sm"
            variant="primary"
            data-testid="admin-orphan-reassign"
            disabled={picked === null || reassign.isPending}
            onClick={() => {
              if (!picked) return;
              reassign.mutate(
                { pageId: draft.id, to: picked.grantee },
                {
                  onSuccess: () => { handoff.release(draft.id); notify.success(t("adminOrphans.reassigned", { name: picked.label })); },
                  onError: problemToast(t),
                },
              );
            }}
          >
            {t("adminOrphans.reassign")}
          </Button>
        </div>
      )}
    </li>
  );
}

function OrphanDraftList({ handoff }: { handoff: Handoff }) {
  // The shared bounded list box, so a long list scrolls inside it.
  return (
    <ListBox>
      <ul className="m-0 list-none p-0 px-3">
        {handoff.drafts.map((o) => <OrphanDraftRow key={o.id} draft={o} handoff={handoff} />)}
      </ul>
    </ListBox>
  );
}

/**
 * Listed only on request, so nothing (not even a count) is fetched until the button is pressed, which is
 * audited as `orphan_draft.enumerated`.
 */
export function OrphanDraftsSection({ className }: { className?: string } = {}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const handoff = useOrphanHandoff(open);
  return (
    <SettingsSection
      testId="members-orphans"
      className={className}
      heading={t("adminOrphans.sectionTitle")}
      description={t("adminOrphans.body")}
      action={(
        <Button size="sm" variant="default" data-testid="members-orphans-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {/* A disclosure, with a chevron showing its state. */}
          {open ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
          {t(open ? "adminOrphans.hideList" : "adminOrphans.showList")}
        </Button>
      )}
    >
      {open && (
        <div className="mt-3">
          <ListState
            query={handoff.orphans}
            fallback={[]}
            isEmpty={() => handoff.drafts.length === 0}
            loading={<p className="text-sm text-fg-dim">{t("common.loading")}</p>}
            empty={<p className="text-sm text-fg-dim" data-testid="admin-orphans-empty">{t("adminOrphans.empty")}</p>}
            testId="admin-orphans-failed"
          >
            {() => <OrphanDraftList handoff={handoff} />}
          </ListState>
        </div>
      )}
    </SettingsSection>
  );
}

/** The `/admin/orphan-drafts` route, kept for direct links: the same list, with its empty state. */
export function AdminOrphanDraftsTab() {
  const { t } = useTranslation();
  const handoff = useOrphanHandoff();
  const { orphans } = handoff;

  return (
    <SettingsPane width="page" testId="admin-orphans" title={t("adminOrphans.title")} description={t("adminOrphans.body")}>
      {/* ListState keeps a failed fetch from showing as "no orphaned drafts". */}
      <ListState
        query={orphans}
        fallback={[]}
        isEmpty={() => handoff.drafts.length === 0}
        loading={<p className="text-sm text-fg-dim">{t("common.loading")}</p>}
        empty={<p className="text-sm text-fg-dim" data-testid="admin-orphans-empty">{t("adminOrphans.empty")}</p>}
        testId="admin-orphans-failed"
      >
        {() => <OrphanDraftList handoff={handoff} />}
      </ListState>
    </SettingsPane>
  );
}
