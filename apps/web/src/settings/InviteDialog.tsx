import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "../components/ui/dialog";
import { Button } from "../ui/Button";
import { NoticeBand } from "../ui/NoticeBand";
import { Select, type SelectOption } from "../ui/Select";
import { LoadFailed } from "../ui/LoadFailed";
import { useMail } from "../data/mail-delivery";
import type { Mail } from "../data/mail-claims";
import { ApiError, createInvite } from "../data/membersApi";
import { InviteSeatTopUp } from "./InviteSeatTopUp";
import { computeInviteSeatShortfall, computePendingInviteSeatDemand, type SeatsUsageLike } from "./invite-seat-shortfall";
import { isPlausibleInviteEmail, parseInviteAddresses, MAX_INVITE_BATCH } from "./invite-email-format";
import { resolveRoleChoice, type TenantRoleDef } from "./tenant-role-rows";

/** One address the dialog managed to invite. */
export interface InviteSent { email: string; inviteUrl: string | null; emailed: boolean; addressMismatch?: { declared: string; served: string } }

/** One address the server refused, with the locale key that says why. */
interface InviteRefused { email: string; reasonKey: string }

// Maps the server's refusal codes to messages. Anything else gets the generic failure, never a raw message.
function refusalKey(e: unknown, mail: Mail): string {
  if (e instanceof ApiError && e.code === "already_member") return "members.inviteAlreadyMember";
  if (e instanceof ApiError && e.code === "invite_rate_limited") return "members.inviteRateLimited";
  // No sign-in method an invitee could use. The fix is in sign-in settings.
  if (e instanceof ApiError && e.code === "no_way_in") return "members.inviteNoWayIn";
  // The server's own refusal of an invite with no address (password sign-in needs one).
  if (e instanceof ApiError && e.code === "invite_email_required") return mail.key("members.inviteEmailRequired");
  return "members.inviteFailed";
}

// Invite several addresses with one role, showing the seat cost. Each address is one
// `POST /members/invites`. The server re-checks seats on acceptance.
export function InviteDialog({
  open,
  onClose,
  roleOptions,
  tenantCustomRoles,
  token,
  seats,
  seatsUnknown,
  onRetrySeats,
  pendingInvitesCount,
  onSent,
}: {
  open: boolean;
  onClose: () => void;
  /** Tiers and tenant custom roles, already wrapped with role tips. */
  roleOptions: SelectOption[];
  tenantCustomRoles: readonly TenantRoleDef[];
  token: string;
  /** `null` when the deployment has no billing (self-host, non-Pro): never short. */
  seats: SeatsUsageLike | null;
  /** The usage fetch failed, so sending is blocked and a retry is offered. */
  seatsUnknown: boolean;
  onRetrySeats: () => void;
  pendingInvitesCount: number;
  /** Called once per send with every address that was invited (never empty). */
  onSent: (sent: InviteSent[], opts: { closing: boolean }) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const mail = useMail();
  const [text, setText] = useState("");
  // A tier or a custom role, in the prefixed value format the rows use.
  const [choice, setChoice] = useState("tier:member");
  const [error, setError] = useState<string | null>(null);
  const [refused, setRefused] = useState<InviteRefused[]>([]);
  // The send is a plain async loop, so it tracks its own in-flight state to prevent double sends.
  const [sending, setSending] = useState(false);

  // Reset on every open.
  useEffect(() => {
    if (!open) return;
    setText(""); setChoice("tier:member"); setError(null); setRefused([]);
  }, [open]);

  const addresses = parseInviteAddresses(text);
  // Client-side estimate for the batch. The server computes the real figure.
  const shortfallInfo = computeInviteSeatShortfall(seats, pendingInvitesCount, addresses.length);
  const shortfall = shortfallInfo?.shortfall ?? 0;
  const pendingSeatDemand = computePendingInviteSeatDemand(seats, pendingInvitesCount);
  const errorId = "invite-dialog-error";
  const hintId = "invite-dialog-hint";
  const hasError = error !== null || refused.length > 0;

  const send = async () => {
    setError(null); setRefused([]);
    // An empty send (Ctrl/Cmd+Enter in an empty box) reports what is missing.
    if (addresses.length === 0) { setError(t(mail.key("members.inviteEmailRequired"))); return; }
    if (addresses.length > MAX_INVITE_BATCH) {
      setError(t("members.inviteTooMany", { max: MAX_INVITE_BATCH }));
      return;
    }
    // Refuse the whole batch if any entry is malformed, so only part of it is never sent.
    const malformed = addresses.filter((a) => !isPlausibleInviteEmail(a));
    if (malformed.length > 0) {
      setError(addresses.length === 1
        ? t("members.inviteEmailInvalid")
        : t("members.inviteEmailInvalidSome", { list: malformed.join(", ") }));
      return;
    }
    setSending(true);
    const role = resolveRoleChoice(choice, tenantCustomRoles);
    const sent: InviteSent[] = [];
    const failed: InviteRefused[] = [];
    try {
      for (let i = 0; i < addresses.length; i++) {
        const email = addresses[i]!;
        try {
          const res = await createInvite(token, {
            email,
            role: role.kind === "tier" ? role.role : "member",
            roleId: role.kind === "custom" ? role.roleId : null,
          });
          sent.push({ email, inviteUrl: res.inviteUrl, emailed: res.emailed, addressMismatch: res.addressMismatch });
        } catch (e) {
          const reasonKey = refusalKey(e, mail);
          failed.push({ email, reasonKey });
          // Once rate-limited, every later address would be refused too, so stop and report them all.
          if (reasonKey === "members.inviteRateLimited") {
            for (const rest of addresses.slice(i + 1)) failed.push({ email: rest, reasonKey });
            break;
          }
        }
      }
    } finally {
      setSending(false);
    }
    // Leave only the refused addresses in the box.
    setText(failed.map((f) => f.email).join("\n"));
    if (failed.length === 1 && sent.length === 0) setError(t(failed[0]!.reasonKey));
    else setRefused(failed);
    if (sent.length > 0) await onSent(sent, { closing: failed.length === 0 });
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && !sending) onClose(); }}>
      <DialogContent data-testid="invite-dialog" className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{t("members.inviteTitle")}</DialogTitle>
          <DialogDescription>{t(mail.key("members.inviteDialogBody"))}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => { e.preventDefault(); if (shortfall === 0 && !seatsUnknown && !sending) void send(); }}
        >
          <div>
            {/* The placeholder is an example address, so a visible label wraps the field. */}
            <label className="block text-sm text-foreground">
              {t("members.inviteEmail")}
              <textarea
                data-testid="invite-emails"
                className="mt-1.5 min-h-20 w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-invalid:border-destructive"
                value={text}
                placeholder={t("members.emailPlaceholder")}
                autoFocus
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  // Enter adds a line, and Ctrl/Cmd+Enter sends.
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); }
                }}
                aria-describedby={hasError ? `${hintId} ${errorId}` : hintId}
                aria-invalid={hasError || undefined}
                // Every invite from this dialog needs an address.
                aria-required="true"
              />
            </label>
            <p id={hintId} className="mb-0 mt-1 text-xs text-fg-dim">
              {t(mail.key("members.inviteEmailWhy"))} {t("members.inviteEmailHint")}
            </p>
          </div>
          {/* A custom role invites at `member` and grants the role on acceptance. */}
          <div>
            <span aria-hidden className="mb-1.5 block text-sm text-foreground">{t("members.role")}</span>
            <Select value={choice} onChange={setChoice} ariaLabel={t("members.inviteRole")} testId="invite-role" options={roleOptions} />
          </div>
          {hasError && (
            <NoticeBand id={errorId} kind="danger" title={t("members.errorTitle")} testId="invite-error" role="alert">
              {error}
              {refused.length > 0 && (
                <>
                  <p className="m-0">{t("members.inviteSomeRefused", { count: refused.length })}</p>
                  <ul className="m-0 mt-1 list-disc pl-5" data-testid="invite-refused">
                    {refused.map((r) => (
                      <li key={r.email}><span className="font-medium">{r.email}</span>: {t(r.reasonKey)}</li>
                    ))}
                  </ul>
                </>
              )}
            </NoticeBand>
          )}
          {/* Informational: what every pending invite would cost if all of them join. */}
          {pendingSeatDemand && (
            <NoticeBand kind="info" title={t("members.pendingInvitesSeatNoticeTitle")} testId="pending-invites-seat-notice">
              {t("members.pendingInvitesSeatNotice", { pending: pendingInvitesCount, shortfall: pendingSeatDemand.additionalSeats })}
            </NoticeBand>
          )}
          {/* A failed usage fetch blocks the send and offers a retry instead of guessing. */}
          {seatsUnknown && <LoadFailed testId="members-seat-usage-failed" onRetry={onRetrySeats} />}
          {/* Short on seats: the preview-and-confirm panel replaces send. It never buys anything. */}
          {!seatsUnknown && shortfall > 0 && shortfallInfo && (
            <InviteSeatTopUp
              neededQuantity={shortfallInfo.neededQuantity}
              shortfall={shortfall}
              pendingInvitesCount={pendingInvitesCount}
              recipients={addresses.length}
              disabled={addresses.length === 0}
              sending={sending}
              onConfirmed={send}
              // Backing out keeps the typed addresses.
              onCancel={() => {}}
            />
          )}
          <DialogFooter>
            <Button variant="default" type="button" onClick={onClose} disabled={sending} data-testid="invite-cancel">
              {t("common.cancel")}
            </Button>
            {!seatsUnknown && shortfall === 0 && (
              <Button variant="primary" type="submit" data-testid="invite-send" disabled={addresses.length === 0 || sending}>
                {sending && <Loader2 size={14} className="animate-spin" />}
                {addresses.length > 1 ? t(mail.key("members.sendInvites"), { count: addresses.length }) : t(mail.key("members.sendInvite"))}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
