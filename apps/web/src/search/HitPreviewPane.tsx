import { useTranslation } from "react-i18next";
import { usePage, usePublished } from "../data/queries";
import { PageMeta } from "../app/PageMeta";
import { PublishedBodyPreview } from "./PublishedBodyPreview";
import { LoadFailed } from "../ui/LoadFailed";

// Preview pane shared by the search and page-embed pickers: title, meta and the rendered published
// body. Data comes from the view-gated usePage/usePublished routes (404 leaves the pane empty), never
// from search index data.
export function HitPreviewPane({ pageId, testid = "hit-preview" }: { pageId: string; testid?: string }) {
  const { t } = useTranslation();
  const pageQ = usePage(pageId);
  const publishedQ = usePublished(pageId);
  return (
    <div className="hidden h-full min-h-0 flex-1 overflow-y-auto p-4 md:block" data-testid={testid}>
      {/* A failed read gets its own branch instead of a blank pane. */}
      {pageId && pageQ.isError ? (
        <LoadFailed testId={`${testid}-failed`} onRetry={() => { void pageQ.refetch(); }} />
      ) : pageId && pageQ.data ? (
        <>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1 truncate text-sm font-bold">{pageQ.data.title || t("common.untitled")}</div>
            {!pageQ.data.published && <span className="shrink-0 text-xs text-fg-dim" data-testid={`${testid}-draft`}>{t("page.draft")}</span>}
          </div>
          <PageMeta createdBy={pageQ.data.createdBy} updatedBy={pageQ.data.updatedBy} updatedAt={pageQ.data.updatedAt} />
          <div className="mt-3" data-testid={`${testid}-body`}>
            {publishedQ.isError
              ? <LoadFailed testId={`${testid}-body-failed`} onRetry={() => { void publishedQ.refetch(); }} />
              : publishedQ.data?.publishedMd
                ? <PublishedBodyPreview body={publishedQ.data.publishedMd} pageId={pageId} testid={`${testid}-rendered`} />
                : publishedQ.isFetching
                  ? <div className="text-xs text-fg-dim">{t("search.searching")}</div>
                  : <div className="text-xs text-fg-dim" data-testid={`${testid}-unpublished`}>{t("search.previewUnpublished")}</div>}
          </div>
        </>
      ) : (
        <div className="text-sm text-fg-dim">{pageId && (pageQ.isFetching || publishedQ.isFetching) ? t("search.searching") : ""}</div>
      )}
    </div>
  );
}
