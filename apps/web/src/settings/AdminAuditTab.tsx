import { SectionHeader } from "../ui/SectionHeader";
import { useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { useQuery } from "@tanstack/react-query";
import { useAuditLog, useAuditVerify, type AuditRow, type AuditVerdict } from "../data/queries";
import { auditFilterQuery, type AuditFilter } from "../data/audit-filter";
import { apiFetch } from "../data/apiClient";
import { useSession } from "../session/SessionProvider";
import { assetUrl } from "../data/apiClient";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { UpgradeNotice } from "../ui/UpgradeNotice";
import { disclosureKindFromError } from "../ui/upgrade-affordance";
import { notify } from "../ui/toast";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { SettingsPane } from "./SettingsShell";
import { isDeletedSub } from "../ui/principal-label";
import { problemToast } from "../data/problem-message";
import { ACTION_ICONS } from "../components/ui/action-icons";
import { ScrollBox } from "../ui/ScrollBox";

// Admin Audit tab over the hash-chained compliance ledger: newest-first table with keyset paging,
// chain verification (a break shows the resolved seq), and JSONL export. Rows show the actor's
// current name and an action sentence beside the recorded principal and raw code. Workspaces without
// the entitlement see an upgrade notice, and the server enforces access.
// Page size for keyset paging. A page shorter than the limit means the start of the ledger was
// reached. The end notice shows only after the user has paged.
export const AUDIT_PAGE_LIMIT = 50;
export function auditListState<T>(firstPage: T[] | undefined, pages: T[][]): { rows: T[]; canLoadMore: boolean; showEndNotice: boolean } {
  const base = pages.length ? pages : firstPage ? [firstPage] : [];
  const rows = base.flat();
  const last = base[base.length - 1];
  const ended = last != null && last.length < AUDIT_PAGE_LIMIT;
  return { rows, canLoadMore: rows.length > 0 && !ended, showEndNotice: ended && pages.length > 0 };
}

/**
 * The action prefixes the category filter offers (the server filters on `split_part(action, '.', 1)`).
 * Kept complete by audit-action-sentences.test.ts.
 */
export const AUDIT_CATEGORIES = [
  "member", "role", "invite", "page", "space", "tenant", "connection",
  "api_key", "scim_token", "billing", "analytics", "orphan_draft", "authz", "admin", "webhook",
] as const;

/** Action prefixes listed under another category, e.g. `roles.*` under "role" (the server maps both). */
export const AUDIT_PREFIX_CATEGORY: Record<string, (typeof AUDIT_CATEGORIES)[number]> = { roles: "role" };
export function auditCategoryOf(prefix: string): string {
  return AUDIT_PREFIX_CATEGORY[prefix] ?? prefix;
}

/** The human sentence for an action code. An unknown code (a newer server) reads as itself. */
export function auditActionSentence(t: TFunction, code: string): string {
  return t(`auditAction.${code}`, { defaultValue: code });
}

export interface AuditFilterForm { actor: string; category: string; from: string; to: string }
export const EMPTY_AUDIT_FILTER_FORM: AuditFilterForm = { actor: "", category: "", from: "", to: "" };

/**
 * Convert local calendar days to the server's instants with an exclusive `to`: the 2nd to the 4th
 * becomes [local midnight of the 2nd, local midnight of the 5th).
 */
export function auditFilterFromForm(f: AuditFilterForm): AuditFilter {
  const day = (v: string, plusDays = 0) => {
    const d = new Date(`${v}T00:00:00`);
    if (Number.isNaN(d.getTime())) return undefined;
    d.setDate(d.getDate() + plusDays);
    return d.toISOString();
  };
  return {
    ...(f.actor.trim() ? { actor: f.actor.trim() } : {}),
    ...(f.category ? { category: f.category } : {}),
    ...(f.from ? { from: day(f.from) } : {}),
    ...(f.to ? { to: day(f.to, 1) } : {}),
  };
}

export function isAuditFilterActive(f: AuditFilter): boolean {
  return Boolean(f.actor || f.category || f.from || f.to);
}

export function AdminAuditTab() {
  const { t } = useTranslation();
  const { token } = useSession();
  const [pages, setPages] = useState<AuditRow[][]>([]);
  const [verdict, setVerdict] = useState<AuditVerdict | null>(null);
  const [form, setForm] = useState<AuditFilterForm>(EMPTY_AUDIT_FILTER_FORM);
  const [filter, setFilter] = useState<AuditFilter>({});
  const filtered = isAuditFilterActive(filter);
  const fq = auditFilterQuery(filter);
  const firstPage = useAuditLog(null, pages.length === 0, filter);
  const showAuditSkeleton = useDelayedFlag(firstPage.isPending);
  const verify = useAuditVerify();

  const { rows, canLoadMore, showEndNotice } = auditListState(firstPage.data, pages);
  const err = firstPage.error as { code?: string; status?: number } | null;
  const locked = err?.code === "auditLog_not_entitled";
  const filterInvalid = err?.code === "audit_filter_invalid";

  // Each filter change starts a new generation, so a cursor or in-flight "load more" from the old
  // filter cannot page the new one.
  const filterGen = useRef(0);
  const applyFilter = (next: AuditFilter) => {
    filterGen.current += 1;
    setPages([]);
    setFilter(next);
  };
  const stale = firstPage.isPlaceholderData === true;
  const onSubmitFilter = (e: FormEvent) => {
    e.preventDefault();
    applyFilter(auditFilterFromForm(form));
  };
  const onClearFilter = () => {
    setForm(EMPTY_AUDIT_FILTER_FORM);
    applyFilter({});
  };

  const loadMore = async () => {
    if (stale) return;
    const gen = filterGen.current;
    const base = pages.length ? pages : firstPage.data ? [firstPage.data] : [];
    const last = base[base.length - 1];
    const cursor = last?.[last.length - 1]?.seq;
    if (cursor == null) return;
    try {
      const next = await (await fetch(assetUrl(`/audit?limit=${AUDIT_PAGE_LIMIT}&before=${cursor}${fq}`), { headers: { authorization: `Bearer ${token}` } })).json() as AuditRow[];
      if (gen !== filterGen.current) return; // the filter changed while this page was in flight
      setPages([...base, next]);
    } catch {
      notify.error(t("toast.actionFailed"));
    }
  };

  const onVerify = () => verify.mutate(undefined, {
    onSuccess: setVerdict,
    onError: problemToast(t),
  });

  // Unfiltered exports the whole chain. Filtered still verifies the full chain but writes only the
  // matching entries, under a different file name and with a trailer saying so.
  const onExport = async () => {
    try {
      const res = await fetch(assetUrl(`/audit/export${fq ? `?${fq.slice(1)}` : ""}`), { headers: { authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(String(res.status));
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = filtered ? "audit-log-filtered.jsonl" : "audit-log.jsonl";
      a.click();
      URL.revokeObjectURL(a.href);
    } catch {
      notify.error(t("toast.actionFailed"));
    }
  };

  // Don't draw the entitled view before entitlement is known. `locked` comes from an error, so the
  // full view would flash first. A delayed skeleton keeps the frame. Same guard as AdminSamlSection.tsx.
  if (firstPage.isPending) {
    return (
      <SettingsPane width="wide" testId="admin-audit" title={t("adminAudit.title")}>
        {showAuditSkeleton && <PanelRowsSkeleton testid="admin-audit-skeleton" />}
      </SettingsPane>
    );
  }

  if (locked) {
    return (
      <SettingsPane width="wide" testId="admin-audit" title={t("adminAudit.title")}>
        <UpgradeNotice kind={disclosureKindFromError(err)} isAdmin testId="audit-upgrade" lever="auditLog" title={t("adminAudit.lockedTitle")} body={t("adminAudit.lockedBody")} />
      </SettingsPane>
    );
  }

  const categoryOptions = [
    { value: "", label: t("adminAudit.filterCategoryAll") },
    ...AUDIT_CATEGORIES.map((c) => ({ value: c, label: t(`adminAudit.category.${c}`) })),
  ];
  const fieldLabel = "mb-1 block text-xs font-medium text-fg-dim";

  return (
    <SettingsPane width="wide" testId="admin-audit" title={t("adminAudit.title")} description={t("adminAudit.body")}>

      <form className="mb-3 flex flex-wrap items-end gap-2" onSubmit={onSubmitFilter} data-testid="audit-filters">
        <label className="min-w-[12rem] flex-1">
          <span className={fieldLabel}>{t("adminAudit.filterActor")}</span>
          <Input inputSize="sm" value={form.actor} placeholder={t("adminAudit.filterActorPlaceholder")}
            onChange={(e) => setForm({ ...form, actor: e.target.value })} data-testid="audit-filter-actor" />
        </label>
        <div className="min-w-[10rem]">
          <span className={fieldLabel}>{t("adminAudit.filterCategory")}</span>
          <Select size="sm" value={form.category} options={categoryOptions} ariaLabel={t("adminAudit.filterCategory")}
            onChange={(v) => setForm({ ...form, category: v })} testId="audit-filter-category" />
        </div>
        <label>
          <span className={fieldLabel}>{t("adminAudit.filterFrom")}</span>
          <Input inputSize="sm" type="date" value={form.from} max={form.to || undefined}
            onChange={(e) => setForm({ ...form, from: e.target.value })} data-testid="audit-filter-from" />
        </label>
        <label>
          <span className={fieldLabel}>{t("adminAudit.filterTo")}</span>
          <Input inputSize="sm" type="date" value={form.to} min={form.from || undefined}
            onChange={(e) => setForm({ ...form, to: e.target.value })} data-testid="audit-filter-to" />
        </label>
        <Button type="submit" variant="default" size="sm" data-testid="audit-filter-apply">{t("adminAudit.filterApply")}</Button>
        {filtered && (
          <Button type="button" variant="ghost" size="sm" onClick={onClearFilter} data-testid="audit-filter-clear">{t("adminAudit.filterClear")}</Button>
        )}
      </form>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Button variant="default" size="sm" disabled={verify.isPending} onClick={onVerify} data-testid="audit-verify">{t("adminAudit.verify")}</Button>
        <Button variant="default" size="sm" onClick={() => void onExport()} data-testid="audit-export">
          <ACTION_ICONS.download size={14} aria-hidden />
          {filtered ? t("adminAudit.exportFiltered") : t("adminAudit.export")}
        </Button>
        {verdict && (
          <span className={`text-sm ${verdict.valid ? "text-fg-dim" : "text-destructive"}`} data-testid="audit-verdict">
            {verdict.valid
              ? t("adminAudit.verified", { count: verdict.count })
              : t("adminAudit.broken", { seq: verdict.brokenSeq ?? "?", reason: verdict.reason ?? "" })}
          </span>
        )}
      </div>
      {filtered && <p className="-mt-1 mb-3 text-xs text-fg-dim" data-testid="audit-export-filtered-note">{t("adminAudit.exportFilteredNote")}</p>}

      {/* The ledger scrolls inside a bounded box with a sticky header and "load more" at its end,
          so the sections below stay near the top of the page. */}
      <ScrollBox className="rounded-md border border-border" data-testid="audit-scrollbox">
        <table className="w-full border-collapse text-sm [&_td]:border-b [&_td]:border-border [&_td]:px-2 [&_td]:py-1.5 [&_td]:align-top [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:border-b [&_th]:border-border [&_th]:bg-background [&_th]:px-2 [&_th]:py-1.5 [&_th]:text-left [&_th]:text-[length:var(--text-xs)] [&_th]:font-semibold [&_th]:uppercase [&_th]:tracking-[0.03em] [&_th]:text-fg-dim">
          <thead>
            <tr><th>{t("adminAudit.time")}</th><th>{t("adminAudit.actor")}</th><th>{t("adminAudit.action")}</th><th>{t("adminAudit.target")}</th></tr>
          </thead>
          <tbody data-testid="audit-rows">
            {!filterInvalid && rows.map((r) => (
              <tr key={r.seq} data-testid="audit-row">
                <td className="whitespace-nowrap text-fg-dim">{new Date(r.at).toLocaleString()}</td>
                <td data-testid="audit-actor">
                  {r.actorProfile?.name && <div data-testid="audit-actor-name">{r.actorProfile.name}</div>}
                  {/* A tombstone has no profile to resolve, so say what it is */}
                  {!r.actorProfile && isDeletedSub(r.actor) && <div data-testid="audit-actor-deleted">{t("common.deletedUser")}</div>}
                  {r.actorProfile?.email && <div className="text-xs text-fg-dim [overflow-wrap:anywhere]" data-testid="audit-actor-email">{r.actorProfile.email}</div>}
                  {/* the recorded id is the audit record, and the current name is shown beside it */}
                  <div className={`font-mono text-xs [overflow-wrap:anywhere] ${r.actorProfile ? "text-fg-dim" : ""}`} data-testid="audit-actor-raw">{r.actor.replace(/^user:/, "")}</div>
                </td>
                {/* The action sentence, then any details of what changed (some actions, like
                    `tenant.second_factor_required_on`, are ambiguous without them), then the raw code. */}
                <td>
                  <div data-testid="audit-action-sentence">{auditActionSentence(t, r.action)}</div>
                  <div className="font-mono text-xs text-fg-dim" data-testid="audit-action-code">{r.action}</div>
                  {r.changes && (
                    <div className="mt-0.5 font-mono text-xs text-fg-dim" data-testid="audit-changes">
                      {Object.entries(r.changes).map(([field, pair]) => (
                        <div key={field} data-testid="audit-change">
                          {field}: {String(pair.from)} → {String(pair.to)}
                        </div>
                      ))}
                    </div>
                  )}
                </td>
                <td className="font-mono text-xs [overflow-wrap:anywhere]">
                  {isDeletedSub(r.target) && <div className="font-sans text-sm" data-testid="audit-target-deleted">{t("common.deletedUser")}</div>}
                  {r.target}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {/* `err` above only selects the upgrade notice. Every other failure shows here, so a failed read
            never looks empty. A refused filter gets its own message. */}
        {filterInvalid && <p className="px-2 py-2 text-sm text-destructive" data-testid="audit-filter-invalid">{t("adminAudit.filterInvalid")}</p>}
        {!locked && !filterInvalid && firstPage.isError && <LoadFailed testId="admin-audit-failed" onRetry={() => { void firstPage.refetch(); }} />}
        {rows.length === 0 && !firstPage.isLoading && !firstPage.isError && (
          <p className="px-2 py-2 text-sm text-fg-dim" data-testid={filtered ? "audit-empty-filtered" : undefined}>
            {filtered ? t("adminAudit.emptyFiltered") : t("adminAudit.empty")}
          </p>
        )}
        {canLoadMore && !filterInvalid && !stale && (
          <div className="px-2 py-2">
            <Button variant="default" size="sm" onClick={() => void loadMore()} data-testid="audit-load-more">{t("adminAudit.loadMore")}</Button>
          </div>
        )}
        {showEndNotice && <p className="px-2 py-2 text-sm text-fg-dim" data-testid="audit-end">{t("adminAudit.loadedAll")}</p>}
      </ScrollBox>

      <VendorAccessSection />
    </SettingsPane>
  );
}

// Access Transparency: operator emergency access disclosed to the workspace admin. The empty state
// states explicitly that no operator access occurred. Rows show the operator's pseudonym, action and
// reason codes, and time, never an identity or free text. Hidden on plans without the entitlement.
interface TransparencyRow { seq: number; at: string; actor: string; action: string; reason: string; target: string }
function VendorAccessSection() {
  const { t } = useTranslation();
  const { token } = useSession();
  const q = useQuery({
    queryKey: ["transparency"],
    // Page backwards by seq and show everything, so the list never appears to start mid-ledger.
    queryFn: async () => {
      const all: TransparencyRow[] = [];
      let before: number | null = null;
      // loop on the cursor marker. A short page does not end it
      do {
        const q: string = before == null ? "" : `?before=${before}`;
        const r: { entries: TransparencyRow[]; nextBefore: number | null } | null =
          await apiFetch(`/admin/transparency${q}`, token);
        if (!r) break;
        all.push(...(r.entries ?? []));
        before = r.nextBefore;
      } while (before != null);
      return all;
    },
    staleTime: 30_000,
    retry: false,
  });
  const rows = q.data ?? [];
  const showVendorSkeleton = useDelayedFlag(q.isLoading);
  if (q.error) return null; // not entitled or not admin
  return (
    <section className="mt-8" data-testid="vendor-access">
      <SectionHeader heading={t("transparency.title")} description={t("transparency.body")} />
      {/* Placeholder so an in-flight read does not look empty. */}
      {q.isLoading && showVendorSkeleton && <PanelRowsSkeleton rows={3} testid="vendor-access-skeleton" />}
      {rows.length === 0 && !q.isLoading && (
        <p className="text-sm text-fg-dim" data-testid="vendor-access-empty">{t("transparency.empty")}</p>
      )}
      {rows.length > 0 && (
        <table className="w-full border-collapse text-sm [&_td]:border-b [&_td]:border-border [&_td]:px-2 [&_td]:py-1.5 [&_th]:border-b [&_th]:border-border [&_th]:px-2 [&_th]:py-1.5 [&_th]:text-left [&_th]:text-[length:var(--text-xs)] [&_th]:font-semibold [&_th]:uppercase [&_th]:tracking-[0.03em] [&_th]:text-fg-dim">
          <thead>
            <tr><th>{t("adminAudit.time")}</th><th>{t("transparency.operator")}</th><th>{t("adminAudit.action")}</th><th>{t("transparency.reason")}</th></tr>
          </thead>
          <tbody data-testid="vendor-access-rows">
            {rows.map((r) => (
              <tr key={r.seq} data-testid="vendor-access-row">
                <td className="whitespace-nowrap text-fg-dim">{new Date(r.at).toLocaleString()}</td>
                <td className="font-mono text-xs">{r.actor}</td>
                <td>{auditActionSentence(t, r.action)}<div className="font-mono text-xs text-fg-dim">{r.action}</div></td>
                <td>{t(`transparency.reasons.${r.reason}`, r.reason)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
