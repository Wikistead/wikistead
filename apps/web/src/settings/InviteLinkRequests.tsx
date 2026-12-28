import { useMail } from "../data/mail-delivery";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, X } from "lucide-react";
import { Button } from "../ui/Button";
import { NoticeBand } from "../ui/NoticeBand";
import { ConfirmDialog } from "../ui/dialogs";
import { LoadFailed } from "../ui/LoadFailed";
import { notify } from "../ui/toast";
import {
  listInviteLinkRequests, approveInviteLinkRequest, denyInviteLinkRequest, ApiError, type InviteLinkRequest,
} from "../data/membersApi";

// Join requests for a link that requires approval. Approve runs the same checks as a direct join, so a full
// workspace keeps the request pending (no seats are bought). Deny is confirmed and emails the requester.
export function InviteLinkRequests({ token, pending, onChanged }: {
  token: string | null | undefined;
  /** Pending count from the link state. Nothing is rendered or fetched at zero. */
  pending: number;
  /** Called after a decision so the caller can reload the link state. */
  onChanged: () => void;
}) {
  const { t, i18n } = useTranslation();
  const mail = useMail();
  const [data, setData] = useState<{ requests: InviteLinkRequest[]; total: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [denying, setDenying] = useState<InviteLinkRequest | null>(null);
  const latest = useRef(0);

  const load = useCallback(() => {
    const mine = ++latest.current;
    listInviteLinkRequests(token ?? "")
      .then((d) => { if (latest.current === mine) { setData(d); setFailed(false); } })
      .catch(() => { if (latest.current === mine) setFailed(true); });
  }, [token]);
  useEffect(() => { if (pending > 0) load(); }, [pending, load]);

  if (pending <= 0) return null;
  const date = (iso: string) => new Date(iso).toLocaleDateString(i18n.language, { year: "numeric", month: "short", day: "numeric" });

  const decide = async (r: InviteLinkRequest, approve: boolean) => {
    if (busyId) return;
    setBusyId(r.id);
    try {
      if (approve) await approveInviteLinkRequest(token ?? "", r.id);
      else await denyInviteLinkRequest(token ?? "", r.id);
      notify.success(t(approve ? "inviteLink.approved" : "inviteLink.denied"));
    } catch (e) {
      const code = e instanceof ApiError ? e.code : undefined;
      if (code === "seat_limit") notify.error(t("inviteLink.approveSeatFull"));
      else if (code === "request_not_found") notify.error(t("inviteLink.requestGone"));
      else if (code === "identifier_taken") notify.error(t("inviteLink.requestIdentifierTaken"));
      else if (code === "address_taken") notify.error(t("inviteLink.requestAddressTaken"));
      else if (code === "scim_managed") notify.error(t("inviteLink.scimManaged"));
      else notify.error(t("toast.actionFailed"));
    }
    setBusyId(null);
    load();
    onChanged();
  };

  return (
    <NoticeBand kind="info" testId="invite-link-requests" className="mb-2" title={t("inviteLink.requestsTitle", { n: data?.total ?? pending })}>
      <p className="m-0 text-sm">{t("inviteLink.requestsBody")}</p>
      {failed ? (
        <LoadFailed testId="invite-link-requests-load-failed" variant="inline" onRetry={load} />
      ) : !data ? (
        <p className="m-0 text-sm text-fg-dim">{t("common.loading")}</p>
      ) : (
        <ul className="m-0 mt-2 flex list-none flex-col gap-1 p-0">
          {data.requests.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-1 text-sm" data-testid="invite-link-request">
              <span className="min-w-0">
                <span className="block truncate">
                  {r.name || r.email}
                  {r.name && <span className="ml-1 text-fg-dim">{r.email}</span>}
                </span>
                <span className="block text-xs text-fg-dim">
                  {t("inviteLink.requestedOn", { date: date(r.requestedAt) })}
                  {" · "}
                  {t("inviteLink.requestLapses", { date: date(r.expiresAt) })}
                  {!r.viaCurrentLink && <> · {t("inviteLink.joinedPrevious")}</>}
                </span>
                {r.lastRefusal === "seat_limit" && (
                  <span className="block text-xs text-fg-dim" data-testid="invite-link-request-seat-full">
                    {t("inviteLink.requestSeatFull", { date: r.lastRefusalAt ? date(r.lastRefusalAt) : "" })}
                  </span>
                )}
              </span>
              <span className="flex flex-none gap-2">
                <Button variant="default" size="sm" data-testid="invite-link-request-deny" disabled={busyId !== null} onClick={() => setDenying(r)}>
                  <X size={14} aria-hidden />{t("inviteLink.deny")}
                </Button>
                <Button variant="primary" size="sm" data-testid="invite-link-request-approve" disabled={busyId !== null} onClick={() => void decide(r, true)}>
                  <Check size={14} aria-hidden />{t("inviteLink.approve")}
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {data && data.total > data.requests.length && (
        <p className="m-0 mt-1 text-xs text-fg-dim">{t("inviteLink.requestsMore", { shown: data.requests.length, n: data.total })}</p>
      )}
      <ConfirmDialog
        open={denying !== null}
        title={t("inviteLink.denyTitle")}
        message={t(mail.key("inviteLink.denyBody"), { email: denying?.email ?? "" })}
        confirmLabel={t("inviteLink.deny")}
        confirmTestId="invite-link-request-deny-confirm"
        tone="danger"
        onClose={() => setDenying(null)}
        onConfirm={() => { const r = denying; setDenying(null); if (r) void decide(r, false); }}
      />
    </NoticeBand>
  );
}
