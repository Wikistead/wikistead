import { useTranslation } from "react-i18next";
import { useParams } from "react-router-dom";
import { User } from "lucide-react";
import { assetUrl, ApiError } from "../data/apiClient";
import { useMemberCard } from "../data/queries";
import { Avatar } from "../ui/Avatar";
import { LoadFailed } from "../ui/LoadFailed";
import { MemberPageLayout } from "./MemberPageLayout";

// The card a body mention links to (`/members/<id>`): name and avatar only, nothing about the person's
// activity. The server answers a uniform 404 for anyone who is not a live member of this workspace
// (another workspace's id, a removed member, junk), and the page says "not found" for all of them.
export function MemberCardRoute() {
  const { t } = useTranslation();
  const { memberId = "" } = useParams();
  const q = useMemberCard(memberId);
  const name = q.data?.displayName ?? t("spaceMembers.unknownMember");
  return (
    <MemberPageLayout title={t("memberCard.title")} icon={User} testId="member-card-page">
      {q.isError ? (
        // A 404 is the answer "no such member here". Anything else is a failed fetch, and says so.
        q.error instanceof ApiError && q.error.status === 404
          ? <p className="text-fg-dim" data-testid="member-card-not-found">{t("memberCard.notFound")}</p>
          : <LoadFailed testId="member-card-failed" onRetry={() => { void q.refetch(); }} />
      ) : q.data ? (
        <div className="flex items-center gap-3" data-testid="member-card">
          <Avatar
            key={q.data.sub}
            name={name}
            seed={q.data.sub}
            src={q.data.hasAvatar ? assetUrl(`/members/${encodeURIComponent(q.data.sub)}/avatar-image`) : null}
            size={48}
            title={name}
          />
          <span className="text-[length:var(--text-lg)] font-semibold" data-testid="member-card-name">{name}</span>
        </div>
      ) : null}
    </MemberPageLayout>
  );
}
