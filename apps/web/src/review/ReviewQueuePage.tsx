import { useTranslation } from "react-i18next";
import { Inbox } from "lucide-react";
import { MemberPageLayout } from "../app/MemberPageLayout";
import { ReviewQueue } from "./ReviewQueue";
import { useReviewQueueCount } from "./useReviewQueue";

// The /review-queue page: every space the caller moderates in one queue. The space filter lists the
// spaces from the count endpoint.
export function ReviewQueueRoute() {
  const { t } = useTranslation();
  const summary = useReviewQueueCount();
  // A failed summary only hides the space filter and settings link. The queue reports its own errors.
  const spaces = summary.isError ? [] : summary.data?.spaces ?? [];
  return (
    <MemberPageLayout title={t("reviewQueue.title")} icon={Inbox} testId="review-queue-page">
      <p className="mb-5 mt-0 text-sm text-fg-dim">{t("reviewQueue.intro")}</p>
      <ReviewQueue spaces={spaces} settingsSpaceId={spaces[0]?.id ?? null} />
    </MemberPageLayout>
  );
}
