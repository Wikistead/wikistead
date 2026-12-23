import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { useBacklinks } from "../data/queries";
import { ListState } from "../ui/ListState";

// "Links to this page (N)" below member pages. The server only returns pages the viewer can open.
// Rendered outside `.cm-content`, so it doesn't affect the height map or vim motions.

/** Rows shown before "Show more". */
export const BACKLINKS_FOOTER_LIMIT = 10;

export function BacklinksFooter({ pageId }: { pageId: string }) {
  const { t } = useTranslation();
  const query = useBacklinks(pageId);
  const [expanded, setExpanded] = useState(false);
  const titleId = useId();
  const rows = query.data ?? [];
  // Nothing while loading or empty. A failed fetch shows a retry.
  if (!query.isError && rows.length === 0) return null;
  return (
    <section
      className="wks-backlinks-footer flex flex-col gap-2 border-t border-border pt-4 text-[13px]"
      data-testid="backlinks-footer"
      aria-labelledby={titleId}
    >
      <h2 id={titleId} className="text-[length:var(--text-sm)] font-medium text-fg-dim" data-testid="backlinks-footer-title">
        {query.isError ? t("backlinks.footerTitle") : t("backlinks.footerTitleCount", { n: rows.length })}
      </h2>
      <ListState
        query={query}
        fallback={[]}
        isEmpty={(r) => r.length === 0}
        empty={null}
        testId="backlinks-footer-failed"
      >
        {(r) => {
          const shown = expanded ? r : r.slice(0, BACKLINKS_FOOTER_LIMIT);
          const hidden = r.length - shown.length;
          return (
            <>
              <ul className="flex flex-col gap-1">
                {shown.map((b) => (
                  <li key={b.id} className="min-w-0">
                    <Link
                      to={`/p/${b.id}`}
                      data-testid={`backlinks-footer-${b.id}`}
                      className="block truncate text-[var(--link)] hover:underline"
                    >
                      {b.icon && <span aria-hidden="true" className="mr-1" data-testid="backlinks-footer-icon">{b.icon}</span>}
                      {b.title || t("backlinks.untitled")}
                    </Link>
                  </li>
                ))}
              </ul>
              {r.length > BACKLINKS_FOOTER_LIMIT && (
                <button
                  type="button"
                  data-testid="backlinks-footer-toggle"
                  aria-expanded={expanded}
                  className="cursor-pointer self-start border-0 bg-transparent p-0 text-[length:var(--text-sm)] text-fg-dim hover:text-foreground hover:underline"
                  onClick={() => setExpanded((v) => !v)}
                >
                  {expanded ? t("backlinks.showLess") : t("backlinks.showMore", { n: hidden })}
                </button>
              )}
            </>
          );
        }}
      </ListState>
    </section>
  );
}

/**
 * Place the footer after `.cm-content` and publish its height as `--wks-backlinks-h` on `varTarget`,
 * so a short page shows it without scrolling.
 */
export function attachBacklinksFooterHost(host: HTMLElement, scrollDOM: HTMLElement, varTarget: HTMLElement): () => void {
  scrollDOM.appendChild(host);
  const publish = () => varTarget.style.setProperty("--wks-backlinks-h", `${host.offsetHeight}px`);
  publish();
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(publish) : null;
  ro?.observe(host);
  return () => {
    ro?.disconnect();
    host.remove();
    varTarget.style.removeProperty("--wks-backlinks-h");
  };
}
