import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { useBacklinks } from "../data/queries";

// Warns in the delete dialog that other pages link to this one, counting only pages the user can see.
// It does not block the delete.
export function DeleteBacklinkWarning({ pageId, onNavigate }: { pageId: string | null; onNavigate?: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { data } = useBacklinks(pageId, pageId != null);
  if (!data || data.length === 0) return null;
  return (
    <div
      data-testid="delete-backlink-warning"
      className="rounded-md border border-[color-mix(in_srgb,var(--callout-warning)_45%,transparent)] bg-[color-mix(in_srgb,var(--callout-warning)_10%,transparent)] px-3 py-2 text-[length:var(--text-ui)]"
    >
      <p className="text-foreground">{t("delete.backlinkWarning", { count: data.length })}</p>
      <ul className="mt-1.5 flex flex-col gap-0.5">
        {data.map((b) => (
          <li key={b.id}>
            <button
              type="button"
              data-testid="delete-backlink-item"
              className="cursor-pointer truncate text-left text-[var(--link)] hover:underline"
              onClick={() => { onNavigate?.(); navigate(`/p/${b.id}`); }}
            >
              {b.title || t("backlinks.untitled")}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
