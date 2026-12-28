import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link2, RefreshCw, Power, Loader2 } from "lucide-react";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { ChipInput } from "../ui/ChipInput";
import { SwitchRow } from "../ui/Switch";
import { CopyButton } from "../ui/CopyButton";
import { NoticeBand } from "../ui/NoticeBand";
import { ConfirmDialog } from "../ui/dialogs";
import { LoadFailed } from "../ui/LoadFailed";
import { notify } from "../ui/toast";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "../components/ui/dialog";
import {
  getInviteLink, createInviteLink, updateInviteLink, disableInviteLink, ApiError,
  type InviteLinkInfo, type InviteLinkSettingsInput, type InviteLinkState,
} from "../data/membersApi";
import { LoadingRows } from "../ui/Skeleton";

// The workspace invite link: reusable, lets anyone with a verified address join as a member. Shows why a
// link stopped working, who joined, and seat refusals. Regenerating or disabling kills the current link.

/** The link's state, loaded once by the members page and shared with the dialog (not a query: the
 *  members page renders without a QueryClient in its tests). */
export interface InviteLinkLoad {
  data: InviteLinkState | undefined;
  isError: boolean;
  reload: () => void;
  /** Apply a mutation's answer at once, then reload for the parts it does not carry (the joins list). */
  apply: (next: Partial<InviteLinkState>) => void;
}

export function useInviteLinkState(token: string | null | undefined, enabled = true): InviteLinkLoad {
  const [data, setData] = useState<InviteLinkState | undefined>(undefined);
  const [isError, setIsError] = useState(false);
  const [generation, setGeneration] = useState(0);
  const latest = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    const mine = ++latest.current;
    getInviteLink(token ?? "")
      .then((d) => { if (latest.current === mine) { setData(d); setIsError(false); } })
      .catch(() => { if (latest.current === mine) setIsError(true); });
  }, [token, enabled, generation]);
  const reload = useCallback(() => setGeneration((g) => g + 1), []);
  const apply = useCallback((next: Partial<InviteLinkState>) => {
    setData((d) => (d ? { ...d, ...next } : d));
    setGeneration((g) => g + 1);
  }, []);
  return { data, isError, reload, apply };
}

type ExpiryChoice = "never" | `${number}`;

/** The form state for the settings, as strings (the inputs' own shape). */
interface Draft { expiry: ExpiryChoice; maxUses: string; domains: string[]; requireApproval?: boolean }

function draftFrom(link: InviteLinkInfo | null, defaultDays: number): Draft {
  if (!link) return { expiry: `${defaultDays}`, maxUses: "", domains: [], requireApproval: false };
  return {
    expiry: link.expiresAt ? `${defaultDays}` : "never", maxUses: link.maxUses == null ? "" : String(link.maxUses),
    domains: link.allowedDomains, requireApproval: link.requireApproval,
  };
}

/** Validate the draft into the request body. `error` names the field that is wrong. */
export function settingsFromDraft(d: Draft, cap: number, opts: { includeExpiry: boolean }):
  { ok: true; body: InviteLinkSettingsInput } | { ok: false; error: "maxUses" } {
  const trimmed = d.maxUses.trim();
  let maxUses: number | null = null;
  if (trimmed) {
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n < 1 || n > cap) return { ok: false, error: "maxUses" };
    maxUses = n;
  }
  const body: InviteLinkSettingsInput = { maxUses, allowedDomains: d.domains.map((x) => x.trim().replace(/^@/, "").toLowerCase()).filter(Boolean) };
  if (d.requireApproval !== undefined) body.requireApproval = d.requireApproval;
  if (opts.includeExpiry) body.expiresInDays = d.expiry === "never" ? null : Number(d.expiry);
  return { ok: true, body };
}

export function InviteLinkDialog({ open, onClose, token, state }: {
  open: boolean; onClose: () => void; token: string | null | undefined; state: InviteLinkLoad;
}) {
  const { t, i18n } = useTranslation();
  const fieldId = useId();
  const { reload } = state;
  // Reload on open, since another admin may have changed the link.
  useEffect(() => { if (open) reload(); }, [open, reload]);
  const data = state.data;
  const link = data?.link ?? null;
  const defaultDays = data?.choices.defaultExpiryDays ?? 30;
  const [draft, setDraft] = useState<Draft>(() => draftFrom(null, defaultDays));
  // Expiry is changed only when the admin touches it: re-saving the other fields must not push the date back.
  const [expiryTouched, setExpiryTouched] = useState(false);
  const [fieldError, setFieldError] = useState<"maxUses" | "domain" | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<"regenerate" | "disable" | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !data) return;
    setDraft(draftFrom(data.link, data.choices.defaultExpiryDays));
    setExpiryTouched(false);
    setFieldError(null);
    setServerError(null);
  }, [open, data?.link?.id]);

  const date = (iso: string) => new Date(iso).toLocaleDateString(i18n.language, { year: "numeric", month: "short", day: "numeric" });
  const refresh = (next: Partial<InviteLinkState>) => state.apply(next);
  const failed = (e: unknown) => {
    const code = e instanceof ApiError ? e.code : undefined;
    if (code === "invalid_domain" || code === "too_many_domains") { setFieldError("domain"); return; }
    if (code === "invalid_max_uses") { setFieldError("maxUses"); return; }
    if (code === "no_way_in") { setServerError(t("inviteLink.noWayIn")); return; }
    if (code === "scim_managed") { setServerError(t("inviteLink.scimManaged")); return; }
    notify.error(t("toast.actionFailed"));
  };

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setFieldError(null);
    setServerError(null);
    try { await fn(); } catch (e) { failed(e); }
    setBusy(false);
  };

  const create = (regenerate: boolean) => run(async () => {
    const parsed = settingsFromDraft(draft, data?.choices.maxUsesCap ?? 10_000, { includeExpiry: !regenerate || expiryTouched });
    if (!parsed.ok) { setFieldError(parsed.error); return; }
    const res = await createInviteLink(token ?? "", regenerate ? {} : parsed.body);
    refresh({ link: res.link });
    notify.success(t(res.regenerated ? "inviteLink.regenerated" : "inviteLink.created"));
  });
  const save = () => run(async () => {
    const parsed = settingsFromDraft(draft, data?.choices.maxUsesCap ?? 10_000, { includeExpiry: expiryTouched });
    if (!parsed.ok) { setFieldError(parsed.error); return; }
    const res = await updateInviteLink(token ?? "", parsed.body);
    refresh({ link: res.link });
    setExpiryTouched(false);
    notify.success(t("inviteLink.saved"));
  });
  const disable = () => run(async () => {
    await disableInviteLink(token ?? "");
    refresh({ link: null });
    notify.success(t("inviteLink.disabled"));
  });

  const expiryOptions = [
    ...(data?.choices.expiryDays ?? [1, 7, 30, 90]).map((n) => ({ value: `${n}`, label: t(`inviteLink.expiryOption${n}`) })),
    { value: "never", label: t("inviteLink.expiryNever") },
  ];
  const noWayIn = data && !data.doors.password && data.doors.connections === 0;

  let body: React.ReactNode;
  if (state.isError) {
    body = <LoadFailed testId="invite-link-load-failed" variant="inline" onRetry={reload} />;
  } else if (!data) {
    body = <LoadingRows />;
  } else {
    body = (
      <div className="flex flex-col gap-4">
        {serverError && <NoticeBand kind="danger" title={t("members.errorTitle")} testId="invite-link-error" role="alert">{serverError}</NoticeBand>}
        {/* SCIM decides membership, so links are off while it is on. */}
        {data.scimManaged && <NoticeBand kind="info" title={t("inviteLink.scimManagedTitle")} testId="invite-link-scim-managed">{t("inviteLink.scimManaged")}</NoticeBand>}
        {noWayIn && !data.scimManaged && <NoticeBand kind="info" title={t("inviteLink.noWayInTitle")} testId="invite-link-no-way-in">{t("inviteLink.noWayIn")}</NoticeBand>}

        {link ? (
          <div className="flex flex-col gap-2" data-testid="invite-link-live">
            <label htmlFor={`${fieldId}-url`} className="text-sm font-medium">{t("inviteLink.urlLabel")}</label>
            {link.url ? (
              <div className="flex items-center gap-2">
                <Input id={`${fieldId}-url`} readOnly value={link.url} data-testid="invite-link-url" onFocus={(e) => e.currentTarget.select()} />
                <CopyButton value={link.url} testId="invite-link-copy" label={t("inviteLink.copy")} copiedMessage={t("inviteLink.copied")} />
              </div>
            ) : (
              <NoticeBand kind="info" title={t("inviteLink.noAddressTitle")} testId="invite-link-no-address">{t("inviteLink.noAddress")}</NoticeBand>
            )}
            <p className="m-0 text-xs text-fg-dim" data-testid="invite-link-status">
              {link.expiresAt ? t("inviteLink.expiresOn", { date: date(link.expiresAt) }) : t("inviteLink.neverExpires")}
              {" · "}
              {link.maxUses != null ? t("inviteLink.usageOf", { n: link.useCount, max: link.maxUses }) : t("inviteLink.usage", { n: link.useCount })}
            </p>
            {link.state === "expired" && <NoticeBand kind="info" title={t("inviteLink.expiredTitle")} testId="invite-link-expired">{t("inviteLink.expired")}</NoticeBand>}
            {link.state === "used_up" && <NoticeBand kind="info" title={t("inviteLink.usedUpTitle")} testId="invite-link-used-up">{t("inviteLink.usedUp")}</NoticeBand>}
            {link.seatRefusals > 0 && (
              <NoticeBand kind="info" testId="invite-link-seat-refusals" title={t("inviteLink.seatRefusalsTitle")}>
                {t("inviteLink.seatRefusals", { n: link.seatRefusals, date: link.lastSeatRefusalAt ? date(link.lastSeatRefusalAt) : "" })}
              </NoticeBand>
            )}
          </div>
        ) : (
          <p className="m-0 text-sm text-fg-dim" data-testid="invite-link-none">{t("inviteLink.none")}</p>
        )}

        <fieldset className="m-0 flex flex-col gap-3 border-0 p-0" data-testid="invite-link-settings">
          <legend className="mb-1 text-sm font-semibold">{t("inviteLink.settingsTitle")}</legend>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${fieldId}-expiry`} className="text-sm font-medium">{t("inviteLink.expiry")}</label>
            <Select id={`${fieldId}-expiry`} testId="invite-link-expiry" value={draft.expiry} options={expiryOptions}
              aria-describedby={`${fieldId}-expiry-hint`}
              onChange={(v) => { setDraft({ ...draft, expiry: v as ExpiryChoice }); setExpiryTouched(true); }} />
            <p id={`${fieldId}-expiry-hint`} className="m-0 text-xs text-fg-dim">{t(link ? "inviteLink.expiryHintExisting" : "inviteLink.expiryHint")}</p>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${fieldId}-max`} className="text-sm font-medium">{t("inviteLink.maxUses")}</label>
            <Input id={`${fieldId}-max`} inputMode="numeric" value={draft.maxUses} data-testid="invite-link-max-uses"
              aria-describedby={`${fieldId}-max-hint`} aria-invalid={fieldError === "maxUses"}
              onChange={(e) => setDraft({ ...draft, maxUses: e.target.value })} />
            <p id={`${fieldId}-max-hint`} className="m-0 text-xs text-fg-dim">
              {fieldError === "maxUses" ? t("inviteLink.invalidMaxUses", { max: data.choices.maxUsesCap }) : t("inviteLink.maxUsesHint")}
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${fieldId}-domains`} className="text-sm font-medium">{t("inviteLink.domains")}</label>
            <ChipInput id={`${fieldId}-domains`} value={draft.domains} testId="invite-link-domains"
              aria-describedby={`${fieldId}-domains-hint`} aria-invalid={fieldError === "domain" ? true : undefined}
              placeholder={t("inviteLink.domainsPlaceholder")}
              listLabel={t("inviteLink.domainsList")}
              chipRemoveLabel={(d) => t("inviteLink.domainRemove", { domain: d })}
              onChange={(next) => setDraft({ ...draft, domains: next })} />
            <p id={`${fieldId}-domains-hint`} className="m-0 text-xs text-fg-dim">
              {fieldError === "domain" ? t("inviteLink.invalidDomain", { max: data.choices.maxDomains }) : t("inviteLink.domainsHint")}
            </p>
          </div>
          <SwitchRow testId="invite-link-require-approval" rowTestId="invite-link-require-approval-row"
            checked={draft.requireApproval === true}
            onChange={(v) => setDraft({ ...draft, requireApproval: v })}
            label={t("inviteLink.requireApproval")}
            description={t("inviteLink.requireApprovalHint")} />
        </fieldset>

        <div className="flex flex-wrap items-center justify-end gap-2">
          {link ? (
            <>
              <Button variant="default" size="sm" data-testid="invite-link-disable" disabled={busy} onClick={() => setConfirm("disable")}>
                <Power size={14} aria-hidden />{t("inviteLink.disable")}
              </Button>
              <Button variant="default" size="sm" data-testid="invite-link-regenerate" disabled={busy || data.scimManaged} onClick={() => setConfirm("regenerate")}>
                <RefreshCw size={14} aria-hidden />{t("inviteLink.regenerate")}
              </Button>
              <Button variant="primary" size="sm" data-testid="invite-link-save" disabled={busy} onClick={() => void save()}>
                {busy && <Loader2 size={14} className="animate-spin" />}{t("inviteLink.save")}
              </Button>
            </>
          ) : (
            <Button variant="primary" size="sm" data-testid="invite-link-create" disabled={busy || !!noWayIn || data.scimManaged} onClick={() => void create(false)}>
              {busy ? <Loader2 size={14} className="animate-spin" /> : <Link2 size={14} aria-hidden />}{t("inviteLink.create")}
            </Button>
          )}
        </div>

        <section className="flex flex-col gap-1" data-testid="invite-link-joins">
          <h3 className="m-0 text-sm font-semibold">{t("inviteLink.joinsTitle")}</h3>
          {data.joins.length === 0 ? (
            <p className="m-0 text-sm text-fg-dim">{t("inviteLink.joinsEmpty")}</p>
          ) : (
            <ul className="m-0 max-h-48 list-none overflow-y-auto p-0">
              {data.joins.map((j) => (
                <li key={`${j.sub}-${j.joinedAt}`} className="flex items-baseline justify-between gap-2 py-1 text-sm" data-testid="invite-link-join">
                  <span className="min-w-0 truncate">
                    {j.name || j.email || t("spaceMembers.unknownMember")}
                    {j.name && j.email && <span className="ml-1 text-fg-dim">{j.email}</span>}
                    {!j.viaCurrentLink && <span className="ml-1 text-xs text-fg-dim">({t("inviteLink.joinedPrevious")})</span>}
                    {!j.stillMember && <span className="ml-1 text-xs text-fg-dim">({t("inviteLink.joinedRemoved")})</span>}
                  </span>
                  <span className="flex-none text-xs text-fg-dim">{date(j.joinedAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    );
  }

  return (
    <>
      <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
        <DialogContent data-testid="invite-link-dialog" className="sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle>{t("inviteLink.title")}</DialogTitle>
            <DialogDescription>{t("inviteLink.body")}</DialogDescription>
          </DialogHeader>
          {body}
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirm === "regenerate"}
        title={t("inviteLink.regenerateTitle")}
        message={t("inviteLink.regenerateBody")}
        confirmLabel={t("inviteLink.regenerate")}
        confirmTestId="invite-link-regenerate-confirm"
        tone="danger"
        onClose={() => setConfirm(null)}
        onConfirm={() => { setConfirm(null); void create(true); }}
      />
      <ConfirmDialog
        open={confirm === "disable"}
        title={t("inviteLink.disableTitle")}
        message={t("inviteLink.disableBody")}
        confirmLabel={t("inviteLink.disable")}
        confirmTestId="invite-link-disable-confirm"
        tone="danger"
        onClose={() => setConfirm(null)}
        onConfirm={() => { setConfirm(null); void disable(); }}
      />
    </>
  );
}
