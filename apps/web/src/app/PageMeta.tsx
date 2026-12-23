import { useTranslation } from "react-i18next";
import { AuthorChip } from "../comments/AuthorChip";
import { relTime } from "../ui/relative-time";

// The metadata row under the page title: who created the page, who last published it, and when. Wraps
// only between items. Renders nothing when no field is set.
export function PageMeta({ createdBy, updatedBy, updatedAt, createdByName, createdByHasAvatar, updatedByName, updatedByHasAvatar }: { createdBy?: string | null; updatedBy?: string | null; updatedAt?: string; createdByName?: string | null; createdByHasAvatar?: boolean; updatedByName?: string | null; updatedByHasAvatar?: boolean }) {
  const { t, i18n } = useTranslation();
  if (!createdBy && !updatedBy && !updatedAt) return null;
  const time = updatedAt ? relTime(updatedAt, i18n.language) : null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[length:var(--text-sm)] text-fg-dim" data-testid="page-meta">
      {/* min-w-0 lets the AuthorChip label truncate. The server-resolved name avoids another lookup. */}
      {createdBy && (
        <span className="flex min-w-0 items-center gap-1 whitespace-nowrap">{t("pageMeta.created")}<AuthorChip sub={createdBy} name={createdByName} hasAvatar={createdByHasAvatar} /></span>
      )}
      {updatedBy && (
        <span className="flex min-w-0 items-center gap-1 whitespace-nowrap">{t("pageMeta.updated")}<AuthorChip sub={updatedBy} name={updatedByName} hasAvatar={updatedByHasAvatar} /></span>
      )}
      {time && (
        <time className="whitespace-nowrap" dateTime={updatedAt} data-tip={time.abs} data-testid="page-meta-time">{time.rel}</time>
      )}
    </div>
  );
}
