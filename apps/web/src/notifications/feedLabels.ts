import type { TFunction } from "i18next";
import { authorLabel, isGuestSub } from "../comments/AuthorChip";
import type { FeedItem } from "./useNotifications";

// Feed item labels shared by NotificationBell and Recent Changes. Guest actors render as a short
// pseudonym ("Guest 7f3a") via authorLabel, never the full raw id.
export function actorLabel(actor: string, t: TFunction): string {
  // A member without a display name must not show the raw sub. The wording matches the member table.
  if (actor.startsWith("user:")) return authorLabel(actor.slice(5), t("notifications.guest"), t("spaceMembers.unknownMember"), t("common.deletedUser"));
  if (isGuestSub(actor)) return authorLabel(actor, t("notifications.guest"), t("spaceMembers.unknownMember"));
  return t("notifications.guest"); // unknown actor shape: generic label
}

export function eventLabel(e: FeedItem, t: TFunction): string {
  // Prefer the server-resolved actor name, else format it on the client.
  const who = e.actorName ?? actorLabel(e.actor, t);
  const title = e.title ?? t("notifications.untitled");
  switch (e.eventType) {
    case "page.published": return t("notifications.published", { who, title });
    case "page.restored": return t("notifications.restored", { who, title });
    // A refused publish is not a change.
    case "abuse.publish_rejected_mass_delete": return t("notifications.abuseMassDelete", { who, title });
    case "abuse.publish_rejected_banned": return t("notifications.abuseBanned", { who, title });
    case "abuse.rate_capped_publish": return t("notifications.abuseRatePublish", { who, title });
    case "abuse.rate_capped_create": return t("notifications.abuseRateCreate", { who });
    // A mention is addressed to the user and changes nothing on the page.
    case "mention": return e.mentionSource === "body"
      ? t("notifications.mentionedBody", { who, title })
      : t("notifications.mentionedComment", { who, title });
    default: return t("notifications.changed", { who, title });
  }
}
