import { Link2, UserX } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useMemberIdentity } from "../data/queries";
import { assetUrl } from "../data/apiClient";
import { Avatar } from "../ui/Avatar";
import { memberLabel, isDeletedSub } from "../ui/principal-label";

// Display formatting for a comment author's `authorSub`. Guests become "Guest <4 chars>" and members
// get the email local-part when the sub is an email.

// Guest identities are `guest:<uuid>` or `anon:<12 hex>`. Both prefixes are 6 chars, so the short
// label takes the next 4.
const GUEST_PREFIXES = ["guest:", "anon:"];
export function isGuestSub(sub: string): boolean {
  return GUEST_PREFIXES.some((p) => sub.startsWith(p));
}

// Guests show as "Guest 3ca3". Members show the email local-part, else `memberLabel` (subs like
// `wlocal_<uuid>` must not be shown raw). `wdel_<uuid>` tombstones show `deletedLabel`.
export function authorLabel(sub: string, guestWord: string, unknownLabel: string, deletedLabel?: string): string {
  if (isDeletedSub(sub)) return memberLabel(sub, null, unknownLabel, deletedLabel);
  for (const p of GUEST_PREFIXES) {
    if (sub.startsWith(p)) return `${guestWord} ${sub.slice(p.length, p.length + 4)}`;
  }
  const at = sub.indexOf("@");
  return at > 0 ? sub.slice(0, at) : memberLabel(sub, null, unknownLabel);
}

export function AuthorChip({ sub, name, hasAvatar: hasAvatarProp }: { sub: string; name?: string | null; hasAvatar?: boolean }) {
  const { t } = useTranslation();
  const guest = isGuestSub(sub);
  // An erased person: nothing to resolve, a neutral avatar, and no subject on hover.
  const deleted = isDeletedSub(sub);
  // Prefer a name the server already resolved, which skips the client lookup.
  const serverResolved = name !== undefined;
  // Otherwise look up the member's custom identity (no-op for guests), else fall back to the formatting below.
  const identity = useMemberIdentity(guest || deleted || serverResolved ? null : sub);
  const resolvedName = serverResolved ? (name ?? null) : (identity.data?.displayName ?? null);
  const hasAvatar = serverResolved ? hasAvatarProp === true : identity.data?.hasAvatar === true;
  const label = deleted
    ? t("common.deletedUser")
    : resolvedName ?? authorLabel(sub, t("common.guest"), t("spaceMembers.unknownMember"));
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {deleted ? (
        <span className="inline-flex h-5 w-5 flex-none items-center justify-center rounded-full bg-panel-2 text-fg-dim" data-testid="comment-avatar-deleted" data-tip={label}>
          <UserX size={12} aria-hidden />
        </span>
      ) : guest ? (
        // Guests are anonymous share-link visitors → a generic link icon, not a personal avatar.
        <span className="inline-flex h-5 w-5 flex-none items-center justify-center rounded-full bg-panel-2 text-fg-dim" data-testid="comment-avatar-guest" data-tip={t("common.guest")}>
          <Link2 size={12} aria-hidden />
        </span>
      ) : (
        // Shared Avatar so initials and colour (seeded by sub) match other surfaces. A failed image
        // falls back to initials.
        <Avatar
          key={sub}
          name={label}
          seed={sub}
          src={hasAvatar ? assetUrl(`/members/${encodeURIComponent(sub)}/avatar-image`) : null}
          size={20}
          title={label}
          data-testid={hasAvatar ? "comment-avatar-img" : "comment-avatar"}
          className="text-[10px]"
        />
      )}
      {/* Full identity on hover. max-w lets `truncate` apply to long labels. The font size never
          drops below --text-xs (0.8em is too small in the page meta row). */}
      <span className="max-w-[18ch] truncate text-[length:max(0.8em,var(--text-xs))] font-semibold text-fg-dim" data-tip={deleted ? label : sub}>{label}</span>
    </span>
  );
}
