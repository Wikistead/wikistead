import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link as LinkIcon, Sparkles } from "lucide-react";
import { ListState } from "../ui/ListState";
import { ListBox } from "../ui/list-rows";
import { RightPanel } from "../ui/RightPanel";
import { notify } from "../ui/toast";
import type { SimilarPage } from "../data/queries";

// Pages close in meaning, filtered by the server. `onLink` (editors only) appends a link through the
// editor and returns false until the editor is connected.
export function SimilarPagesList({ query, onOpen, onLink }: {
  query: { isError: boolean; isLoading?: boolean; data: SimilarPage[] | undefined; refetch?: () => unknown };
  onOpen: (id: string) => void;
  onLink?: (pageId: string, title: string) => boolean;
}) {
  const { t } = useTranslation();
  const [linked, setLinked] = useState<ReadonlySet<string>>(new Set());
  return (
    <ListState
      query={query}
      fallback={[]}
      isEmpty={(rows) => rows.length === 0}
      empty={<p className="text-[13px] text-fg-dim" data-testid="similar-empty">{t("related.similarEmpty")}</p>}
      testId="similar-failed"
    >
      {(rows) => (
        <ListBox fill={false}>
          <ul className="flex flex-col gap-0.5" data-testid="similar-pages">
            {rows.map((p) => (
              <li key={p.id} className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid={`similar-${p.id}`}
                  className="min-w-0 flex-1 cursor-pointer truncate text-left text-[13px] text-[var(--link)] hover:underline"
                  onClick={() => onOpen(p.id)}
                >
                  {p.icon ? `${p.icon} ` : ""}{p.title || t("backlinks.untitled")}
                </button>
                {onLink && (
                  <button
                    type="button"
                    data-testid={`similar-link-${p.id}`}
                    disabled={linked.has(p.id)}
                    className="inline-flex flex-none cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[length:var(--text-xs)] text-fg-dim hover:bg-panel-2 hover:text-foreground disabled:cursor-default disabled:opacity-60"
                    onClick={() => {
                      if (onLink(p.id, p.title)) setLinked((s) => new Set(s).add(p.id));
                      else notify.info(t("related.linkNotReady"));
                    }}
                  >
                    <LinkIcon size={12} aria-hidden />
                    {linked.has(p.id) ? t("related.linked") : t("related.linkThis")}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </ListBox>
      )}
    </ListState>
  );
}

// The same list as its own right-rail panel, for surfaces without the Related panel (space-link guests,
// public pages).
export function SimilarPagesPanel({ query, onOpen, onLink, onClose }: {
  query: { isError: boolean; isLoading?: boolean; data: SimilarPage[] | undefined; refetch?: () => unknown };
  onOpen: (id: string) => void;
  onLink?: (pageId: string, title: string) => boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <RightPanel
      testId="similar-panel"
      title={<span className="inline-flex items-center gap-1"><Sparkles size={14} aria-hidden /> {t("related.similar")}</span>}
      onClose={onClose}
    >
      <SimilarPagesList query={query} onOpen={onOpen} onLink={onLink} />
    </RightPanel>
  );
}
