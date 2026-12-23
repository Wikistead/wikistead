import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, Copy, Trash2 } from "lucide-react";
import { ListState } from "./ListState";
import { useShareLinks, useCreateShareLink, useRevokeShareLink, useEntitlements, type ShareLink } from "../data/queries";
import { notify } from "./toast";
// notifyProblem reports why an action failed.
import { notifyProblem } from "../data/problem-message";
import { Select } from "./Select";
import { Button, IconButton } from "./Button";
import { Input } from "./Input";
// Revoking kills the shared URL for everyone holding it, hence ConfirmDialog.
import { ConfirmDialog } from "./dialogs";

const EXPIRY_OPTIONS: { key: string; seconds: number | null }[] = [
  { key: "shareDialog.never", seconds: null },
  { key: "shareDialog.oneHour", seconds: 3600 },
  { key: "shareDialog.oneDay", seconds: 86400 },
  { key: "shareDialog.sevenDays", seconds: 604800 },
];

/** The furthest a link may be set to live. The server holds the same bound. */
export const CUSTOM_EXPIRY_MAX_DAYS = 365;
const CUSTOM = "custom";

/** A `datetime-local` value (`2030-01-02T09:30`, the browser's local time) formatted for the input's min/max. */
function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * The instant a custom expiry names, or the error key explaining why it cannot be used. The server
 * rejects the same cases (share_expiry_*). This only saves a round trip.
 */
export function customExpiry(local: string, now = Date.now()): { iso: string } | { error: string } {
  const ms = local ? new Date(local).getTime() : Number.NaN;
  if (!Number.isFinite(ms)) return { error: "errors.shareExpiryInvalid" };
  if (ms <= now) return { error: "errors.shareExpiryPast" };
  if (ms > now + CUSTOM_EXPIRY_MAX_DAYS * 86_400_000) return { error: "errors.shareExpiryTooFar" };
  return { iso: new Date(ms).toISOString() };
}

/** "Can view · never expires": the two facts that distinguish guest links. */
export function linkSummary(l: Pick<ShareLink, "capability" | "expiresAt">, t: (k: string, o?: Record<string, unknown>) => string) {
  return {
    capability: l.capability === "edit" ? t("shareDialog.edit") : t("shareDialog.view"),
    expiry: l.expiresAt ? t("shareDialog.expires", { when: new Date(l.expiresAt).toLocaleString() }) : t("shareDialog.neverExpires"),
  };
}

// Anonymous guest links for a page or space: a form for a new link, then each live link with copy and
// revoke. The URL carries only an unguessable link id, exchanged for a short-lived token. Permission
// and expiry are fixed at creation, so changing them means a new link.
export function GuestLinkPanel({ resource, origin, open = true, testId = "guest-link-panel" }: {
  resource: { type: "page" | "space"; id: string };
  origin: string;
  open?: boolean;
  testId?: string;
}) {
  const { t } = useTranslation();
  const links = useShareLinks(resource, open);
  const create = useCreateShareLink();
  const revoke = useRevokeShareLink();

  const [chosenCapability, setCapability] = useState<"view" | "edit">("view");
  // An edit link to a whole space requires the spaceEditLink entitlement. Only a read that returned
  // "no" disables the choice. If unknown, the server's 402 is explained below.
  const ent = useEntitlements();
  const spaceEditLocked = resource.type === "space" && ent.data?.spaceEditLink === false;
  const capability = spaceEditLocked ? "view" : chosenCapability;
  const createFailed = (err: unknown) => {
    const status = (err as { status?: number })?.status;
    if (status === 402) notify.error(t(resource.type === "space" && capability === "edit" ? "shareDialog.spaceEditPlan" : "shareDialog.linkPlan"));
    else notifyProblem(err, t); // any other refusal says why, through the problem-code table
  };
  const [expiry, setExpiry] = useState<number | null | typeof CUSTOM>(null);
  const [customAt, setCustomAt] = useState(""); // a datetime-local value, in the browser's time zone
  const [password, setPassword] = useState(""); // optional password (issuance only)
  const [moreOpen, setMoreOpen] = useState(false);
  // Hold the whole link so the confirm can name which one (capability + expiry).
  const [revokingLink, setRevokingLink] = useState<ShareLink | null>(null);
  const linkUrl = (id: string) => `${origin}/share/${id}`;

  return (
    <div data-testid={testId}>
      <div className="flex flex-wrap items-center gap-2">
        {/* Space links can be view or edit. The server checks share and the spaceEditLink entitlement. */}
        <Select
          value={capability}
          onChange={(v) => setCapability(v as "view" | "edit")}
          ariaLabel={t("shareDialog.capability")}
          testId="share-capability"
          size="sm"
          options={[
            { value: "view", label: t("shareDialog.canView") },
            { value: "edit", label: t("shareDialog.canEdit"), disabled: spaceEditLocked },
          ]}
        />
        <Select
          value={String(expiry)}
          onChange={(v) => setExpiry(v === "null" ? null : v === CUSTOM ? CUSTOM : Number(v))}
          ariaLabel={t("shareDialog.expiry")}
          testId="share-expiry"
          size="sm"
          options={[...EXPIRY_OPTIONS.map((o) => ({ value: String(o.seconds), label: t(o.key) })), { value: CUSTOM, label: t("shareDialog.customDate") }]}
        />
        {expiry === CUSTOM && (
          <Input
            type="datetime-local"
            aria-label={t("shareDialog.expiryDate")}
            data-testid="share-expiry-date"
            inputSize="sm"
            className="w-auto text-sm"
            value={customAt}
            min={toLocalInput(Date.now())}
            max={toLocalInput(Date.now() + CUSTOM_EXPIRY_MAX_DAYS * 86_400_000)}
            onChange={(e) => setCustomAt(e.target.value)}
          />
        )}
        <Button
          variant="default"
          size="sm"
          data-testid="create-link"
          disabled={create.isPending}
          onClick={() => {
            let when: { expiresInSeconds: number | null; expiresAt?: string };
            if (expiry === CUSTOM) {
              const c = customExpiry(customAt);
              if ("error" in c) { notify.error(t(c.error)); return; }
              when = { expiresInSeconds: null, expiresAt: c.iso };
            } else when = { expiresInSeconds: expiry };
            create.mutate({ resource, capability, ...when, password: password.trim() || null }, {
              onSuccess: () => { notify.success(t("toast.linkCreated")); setPassword(""); },
              onError: createFailed,
            });
          }}
        >
          {t("shareDialog.create")}
        </Button>
      </div>
      {spaceEditLocked && (
        <p className="mb-0 mt-1 text-xs text-fg-dim" data-testid="share-edit-plan-note">{t("shareDialog.spaceEditPlan")}</p>
      )}
      {/* On its own line under the controls; -ml cancels the ghost button's padding. */}
      <div className="mt-1">
        <Button variant="ghost" size="sm" className="-ml-2" data-testid="share-link-options-toggle"
          aria-expanded={moreOpen} aria-controls="share-link-options"
          onClick={() => setMoreOpen((v) => !v)}>
          <ChevronRight size={14} aria-hidden className={`transition-transform duration-150 ${moreOpen ? "rotate-90" : ""}`} />
          {t("shareAccess.linkOptions")}
        </Button>
      </div>
      {/* The optional password, behind the disclosure, with a real label. */}
      {moreOpen && (
        <div id="share-link-options" className="mt-2 flex flex-col gap-1" data-testid="share-link-options">
          <label htmlFor="share-password-input" className="text-xs text-fg-dim">{t("shareDialog.password")}</label>
          <Input
            id="share-password-input"
            type="password"
            autoComplete="new-password"
            value={password}
            data-testid="share-password"
            inputSize="sm"
            className="w-full max-w-[240px] text-sm"
            onChange={(e) => setPassword(e.target.value)}
          />
          <span className="text-xs text-fg-dim">{t("shareAccess.passwordHint")}</span>
        </div>
      )}

      <div className="mt-3 flex flex-col gap-2" data-testid="link-list">
        {/* ListState keeps a failed fetch from rendering as "no links". */}
        <ListState
          query={links}
          fallback={[]}
          isEmpty={(data) => data.length === 0}
          loading={<div className="text-sm text-fg-dim">{t("common.loading")}</div>}
          empty={<div className="text-sm text-fg-dim">{t("shareDialog.noLinks")}</div>}
          testId="share-links-failed"
        >
          {(data) => data.map((l) => (
            <div key={l.id} className="flex items-center gap-2" data-testid="link-item">
              <span className="whitespace-nowrap text-xs text-fg-dim">
                {linkSummary(l, t).capability} · {linkSummary(l, t).expiry}
              </span>
              <Input inputSize="sm" className="min-w-0 flex-1 text-xs" readOnly value={linkUrl(l.id)} aria-label={t("shareDialog.shareUrl")} />
              <IconButton
                aria-label={t("shareDialog.copyUrl")}
                data-tip={t("shareDialog.copyUrl")}
                data-testid="copy-link"
                onClick={() => {
                  navigator.clipboard?.writeText(linkUrl(l.id));
                  notify.success(t("toast.copied"));
                }}
              >
                <Copy size={14} />
              </IconButton>
              {/* Revoking kills the URL for everyone, so confirm first. */}
              <IconButton
                aria-label={t("shareDialog.revoke")}
                data-tip={t("shareDialog.revoke")}
                data-testid="revoke-link"
                variant="danger"
                onClick={() => setRevokingLink(l)}
              >
                <Trash2 size={14} />
              </IconButton>
            </div>
          ))}
        </ListState>
      </div>
      {/* Revoke confirm, stacked over the share dialog. Names the link by permission and expiry, since
          the URL is too long to read. */}

      <ConfirmDialog
        open={revokingLink !== null}
        stacked
        title={t("shareDialog.revokeTitle")}
        message={revokingLink ? t("shareDialog.revokeConfirm", linkSummary(revokingLink, t)) : ""}
        confirmTestId="revoke-link-confirm"
        confirmLabel={t("common.revokeAction")}
        onClose={() => setRevokingLink(null)}
        onConfirm={() => {
          if (revokingLink) revoke.mutate({ id: revokingLink.id, resource }, {
            onSuccess: () => notify.success(t("toast.linkRevoked")),
            onError: () => notify.error(t("toast.actionFailed")),
          });
          setRevokingLink(null);
        }}
      />
    </div>
  );
}
