import { useTranslation } from "react-i18next";
import { Link, useParams } from "react-router-dom";
import { Shapes } from "lucide-react";
import { useResolvedSpace, useSpaceTopics } from "../data/queries";
import { LoadFailed } from "../ui/LoadFailed";
import { EmptyState } from "../ui/EmptyState";
import { PanelRowsSkeleton, useDelayedFlag } from "../ui/Skeleton";
import { MemberPageLayout } from "./MemberPageLayout";

// The space's published pages grouped by topic, largest group first. The server groups only the pages
// this member can view.
export function SpaceTopicsRoute() {
  const { t } = useTranslation();
  const { spaceId } = useParams<{ spaceId: string }>();
  const space = useResolvedSpace(spaceId);
  const query = useSpaceTopics(spaceId);
  const showSkeleton = useDelayedFlag(query.isLoading);
  const topics = query.data?.topics ?? [];
  const title = space?.name ? t("topics.titleIn", { name: space.name }) : t("topics.title");

  return (
    <MemberPageLayout title={title} icon={Shapes} testId="space-topics-page">
      <p className="mb-5 text-fg-dim">{t("topics.lead")}</p>
      {query.isLoading ? (
        showSkeleton && <PanelRowsSkeleton testid="space-topics-skeleton" />
      ) : query.isError ? (
        <LoadFailed testId="space-topics-failed" variant="page" onRetry={() => { void query.refetch(); }} />
      ) : query.data?.tooLarge ? (
        <EmptyState icon={Shapes} message={t("topics.tooLarge")} data-testid="space-topics-too-large" />
      ) : topics.length === 0 ? (
        <EmptyState icon={Shapes} message={t("topics.empty")} data-testid="space-topics-empty" />
      ) : (
        <div className="flex flex-col gap-6" data-testid="space-topics-list">
          {topics.map((topic, i) => (
            <section key={`${i}:${topic.name}`} data-testid="space-topic">
              <h2 className="mb-2 flex items-baseline gap-2 text-[length:var(--text-lg)] font-medium">
                <span>{topic.name || t("topics.unnamed")}</span>
                <span className="text-[length:var(--text-xs)] font-normal text-fg-dim">{t("topics.pageCount", { count: topic.pages.length })}</span>
              </h2>
              <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
                {topic.pages.map((p) => (
                  <li key={p.id}>
                    <Link to={`/p/${p.id}`} data-testid={`space-topic-page-${p.id}`} className="block truncate px-3 py-2 hover:text-[var(--link)]">
                      {p.title || t("common.untitled")}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </MemberPageLayout>
  );
}
