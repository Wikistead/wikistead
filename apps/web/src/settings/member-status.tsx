import { useState } from "react";
import { useTranslation } from "react-i18next";
import { IdCard, KeyRound, Ban, Hourglass, MailWarning } from "lucide-react";
import { Tooltip } from "../components/ui/tooltip";
import type { Member } from "../data/membersApi";

// Status marks on a member row. IdP user: IdCard. IdP user with a password: IdCard + KeyRound. Local
// user: KeyRound alone. "deactivated", "pending" (SCIM removal pending but still active) and
// "undeliverable" (mail to the address bounced) appear alongside those.
export type MemberStatusKey = "idp" | "password" | "local" | "deactivated" | "pending" | "undeliverable";

export function memberStatusKeys(m: Pick<Member, "identitySource" | "hasPassword" | "deactivatedAt" | "pendingScimRemovalAt" | "mailUndeliverable">): MemberStatusKey[] {
  const keys: MemberStatusKey[] = [];
  if (m.identitySource === "local") keys.push("local");
  else keys.push("idp"); // absent means oidc: the column's migration default
  if (m.hasPassword && m.identitySource !== "local") keys.push("password");
  if (m.deactivatedAt != null) keys.push("deactivated");
  if (m.pendingScimRemovalAt != null) keys.push("pending");
  if (m.mailUndeliverable === true) keys.push("undeliverable");
  return keys;
}

// Row menu actions by state. The password item is always offered: it grants a password, or reissues a
// reset link for someone who cannot read mail (under `sso_required` that is the fallback way in).
export function memberMenuValues(m: Pick<Member, "hasPassword" | "hasAnotherWayIn" | "identitySource" | "deactivatedAt" | "deactivationReason" | "hasFactor">): MemberMenuValue[] {
  // Only offered when the server says another way in exists (else `last_way_in`). `identitySource` does
  // not reflect later changes.
  const removable = m.hasPassword && m.hasAnotherWayIn === true;
  // Only admin suspensions can be reversed here. Billing freezes and directory removals are undone elsewhere.
  const suspension = m.deactivatedAt
    ? (m.deactivationReason === "admin" ? (["reactivate"] as const) : ([] as const))
    : (["suspend"] as const);
  // The reset returns 200 even with no factors, so only offer it when there is one to remove.
  const factorReset = m.hasFactor ? (["factorReset"] as const) : ([] as const);
  return ["password", ...(removable ? (["passwordRemove"] as const) : []), ...factorReset, ...suspension, "erase", "remove"];
}
export type MemberMenuValue = "password" | "passwordRemove" | "factorReset" | "suspend" | "reactivate" | "erase" | "remove";

/** Whether the password item grants or reissues. The label, toast and audit entry differ. */
export function passwordAction(m: Pick<Member, "hasPassword">): "grant" | "reissue" {
  return m.hasPassword ? "reissue" : "grant";
}

const ICON = { idp: IdCard, password: KeyRound, local: KeyRound, deactivated: Ban, pending: Hourglass, undeliverable: MailWarning } as const;

/** A status icon with its label as tooltip and accessible name. */
function StatusMark({ k, testId }: { k: MemberStatusKey; testId?: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const Icon = ICON[k];
  const label = t(`members.status.${k}`);
  return (
    <Tooltip open={open} onOpenChange={setOpen} content={label}>
      {/* Focusable span that toggles the tooltip on tap, Enter or Space. */}
      <span
        role="button"
        tabIndex={0}
        aria-label={label}
        data-testid={testId ?? `member-status-${k}`}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen((o) => !o);
          }
        }}
        className="inline-flex cursor-help items-center text-fg-dim outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Icon size={14} aria-hidden />
      </span>
    </Tooltip>
  );
}

/** The row's status icons. The page dims the name of deactivated members, and the icons stay at full opacity. */
export function MemberStatusIcons({ member }: { member: Member }) {
  return (
    <span className="inline-flex items-center gap-1">
      {memberStatusKeys(member).map((k) => (
        <StatusMark key={k} k={k} />
      ))}
    </span>
  );
}

/** The undeliverable mark on an invitation row. */
export function InviteUndeliverableMark() {
  return <StatusMark k="undeliverable" testId="invite-undeliverable" />;
}
