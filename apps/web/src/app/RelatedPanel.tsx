import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ListState } from "../ui/ListState";
import { RadioGroup } from "../ui/RadioGroup";
import { useNavigate } from "react-router-dom";
import { ChevronRight, Link as LinkIcon, Maximize2 } from "lucide-react";
import type { ReactNode } from "react";
import { RightPanel } from "../ui/RightPanel";
import { ListBox } from "../ui/list-rows";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { useBacklinks, useGraphSimilarEdges, useLocalGraph, useRelated, useSimilarPages } from "../data/queries";
import { SimilarPagesList } from "./SimilarPages";
import { LocalGraphCanvas } from "./LocalGraph";

// The right-rail "Related" panel: backlinks (1 hop), related pages (2 hops), local graph and tags. Each
// section's endpoint filters by view permission on the server.
function RelatedSection({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1" data-testid="related-section">
      <h3 className="text-[length:var(--text-xs)] font-medium uppercase tracking-wide text-fg-dim">
        {title}
        <span className="ml-1 tabular-nums opacity-70">{count}</span>
      </h3>
      {children}
    </section>
  );
}

// The graph modal. Fetched only while open, and clicking a node navigates. A capped result says "top N".
// Depth is selectable here (1 to 3, default 2), and the server clamps it too.
function LocalGraphModal({ pageId, open, onClose }: { pageId: string; open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [depth, setDepth] = useState<1 | 2 | 3>(2);
  const { data } = useLocalGraph(pageId, depth, open);
  // "Show similar" is off by default so the link graph stays primary.
  const [showSimilar, setShowSimilar] = useState(false);
  const similarEdges = useGraphSimilarEdges(pageId, depth, open && showSimilar);
  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-5xl" data-testid="local-graph-modal">
        <DialogHeader>
          <DialogTitle>{t("related.graph")}</DialogTitle>
        </DialogHeader>
        {/* Segmented radio group (arrow keys and roving tabindex built in). */}
        <div className="flex items-center gap-1">
          <span className="mr-1 text-[length:var(--text-sm)] text-fg-dim">{t("related.graphDepth")}</span>
          <span data-testid="graph-depth-select">
            <RadioGroup
              variant="segmented"
              value={String(depth)}
              onChange={(v) => setDepth(Number(v) as 1 | 2 | 3)}
              ariaLabel={t("related.graphDepth")}
              testId="graph-depth"
              options={[1, 2, 3].map((d) => ({ value: String(d), label: String(d) }))}
            />
          </span>
          <label className="ml-4 inline-flex cursor-pointer items-center gap-1.5 text-[length:var(--text-sm)] text-fg-dim">
            <input type="checkbox" data-testid="graph-show-similar" checked={showSimilar} onChange={(e) => setShowSimilar(e.target.checked)} />
            {t("related.showSimilar")}
          </label>
        </div>
        {data && (
          <LocalGraphCanvas
            data={data}
            similarEdges={showSimilar ? similarEdges.data : undefined}
            onOpenPage={(id) => { onClose(); navigate(`/p/${id}`); }}
            className="h-[65dvh] w-full overflow-hidden rounded-md border border-border"
          />
        )}
        {data && data.hiddenCount > 0 && (
          <p className="text-[length:var(--text-sm)] text-fg-dim" data-testid="local-graph-topn">
            {t("related.graphTopN", { count: data.nodes.length })}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function RelatedPanel({ pageId, onClose, onLink }: { pageId: string; onClose: () => void; onLink?: (pageId: string, title: string) => boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { data, isError: backlinksFailed, refetch: refetchBacklinks } = useBacklinks(pageId);
  const backlinks = data ?? [];
  // 2-hop related pages, grouped by the shared link. Fetched when the panel opens.
  const related = useRelated(pageId);
  const relatedGroups = related.data?.groups ?? [];
  const relatedCount = relatedGroups.reduce((n, g) => n + g.pages.length, 0);
  // pages close in meaning, even with no link between them.
  const similar = useSimilarPages(pageId);
  // Local graph, collapsed by default and not fetched until opened. Shows 1 hop, and the modal shows 2.
  const [graphOpen, setGraphOpen] = useState(false);
  const [graphModal, setGraphModal] = useState(false);
  const miniGraph = useLocalGraph(pageId, 1, graphOpen);
  const linkBtn = (id: string, title: string, testid: string) => (
    <button
      type="button"
      data-testid={testid}
      className="w-full cursor-pointer truncate text-left text-[13px] text-[var(--link)] hover:underline"
      onClick={() => navigate(`/p/${id}`)}
    >
      {title || t("backlinks.untitled")}
    </button>
  );
  return (
    <RightPanel
      testId="related-panel"
      title={<span className="inline-flex items-center gap-1"><LinkIcon size={14} /> {t("related.title")}</span>}
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        {/* Backlinks: pages that link here. */}
        <RelatedSection title={t("related.backlinks")} count={backlinks.length}>
          {/* ListState tells loading, failure and empty apart. */}
          <ListState
            query={{ isError: backlinksFailed, data, refetch: refetchBacklinks }}
            fallback={[]}
            isEmpty={(rows) => rows.length === 0}
            empty={<p className="text-[13px] text-fg-dim" data-testid="backlinks-empty">{t("backlinks.empty")}</p>}
            testId="backlinks-failed"
          >
            {(rows) => (
              // Scrolls inside a fixed box so up to 200 backlinks do not push the other sections away.
              <ListBox fill={false}>
                <ul className="flex flex-col gap-0.5">
                  {rows.map((b) => (
                    <li key={b.id}>{linkBtn(b.id, b.title, `backlink-${b.id}`)}</li>
                  ))}
                </ul>
              </ListBox>
            )}
          </ListState>
        </RelatedSection>
        {/* Related: pages sharing a link with this one, grouped by that link. */}
        <RelatedSection title={t("related.related")} count={relatedCount}>
          <ListState
            query={related}
            fallback={{ groups: [], truncated: false }}
            isEmpty={(d) => d.groups.length === 0}
            empty={<p className="text-[13px] text-fg-dim" data-testid="related-empty">{t("related.empty")}</p>}
            testId="related-failed"
          >
            {(d) => (
              // Same box: up to 20 groups of 12 pages.
              <ListBox fill={false} className="flex flex-col gap-3" data-testid="related-groups">
                {d.groups.map((g) => (
                  <div key={g.intermediate.id} className="flex flex-col gap-0.5">
                    {/* The shared link heads its group and opens that page. */}
                    <button
                      type="button"
                      data-testid={`related-via-${g.intermediate.id}`}
                      className="truncate text-left text-[length:var(--text-xs)] text-fg-dim hover:text-[var(--link)] hover:underline"
                      onClick={() => navigate(`/p/${g.intermediate.id}`)}
                    >
                      {t("related.via")} {g.intermediate.title || t("backlinks.untitled")}
                    </button>
                    <ul className="flex flex-col gap-0.5 pl-2">
                      {g.pages.map((p) => (
                        <li key={p.id}>{linkBtn(p.id, p.title, `related-${p.id}`)}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </ListBox>
            )}
          </ListState>
        </RelatedSection>
        {/* Similar: close in meaning. "Link" adds the missing link. */}
        <RelatedSection title={t("related.similar")} count={similar.data?.length ?? 0}>
          <SimilarPagesList query={similar} onOpen={(id) => navigate(`/p/${id}`)} onLink={onLink} />
        </RelatedSection>
        {/* Local graph, a 1-hop canvas. The expand button opens the depth-2 modal. */}
        <section className="flex flex-col gap-1" data-testid="related-section">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              data-testid="local-graph-toggle"
              className="inline-flex cursor-pointer items-center gap-1 text-[length:var(--text-xs)] font-medium uppercase tracking-wide text-fg-dim hover:text-foreground"
              onClick={() => setGraphOpen((v) => !v)}
              aria-expanded={graphOpen}
            >
              <ChevronRight size={12} className={`transition-transform ${graphOpen ? "rotate-90" : ""}`} aria-hidden />
              {t("related.graph")}
            </button>
            {graphOpen && (
              <button
                type="button"
                data-testid="local-graph-expand"
                className="inline-flex cursor-pointer items-center rounded-md p-1 text-fg-dim hover:bg-panel-2 hover:text-foreground"
                aria-label={t("related.graphExpand")}
                onClick={() => setGraphModal(true)}
              >
                <Maximize2 size={13} aria-hidden />
              </button>
            )}
          </div>
          {graphOpen && (
            // Keeps a failed fetch from showing as "no connections".
            <ListState
              query={miniGraph}
              fallback={{ center: "", nodes: [], edges: [], hiddenCount: 0 }}
              isEmpty={(d) => !(d.nodes.length > 1)}
              empty={<p className="text-[13px] text-fg-dim" data-testid="local-graph-empty">{t("related.graphEmpty")}</p>}
              testId="local-graph-failed"
            >
              {(d) => (
                <div className="flex flex-col gap-1">
                  <LocalGraphCanvas
                    data={d}
                    onOpenPage={(id) => navigate(`/p/${id}`)}
                    className="aspect-square w-full overflow-hidden rounded-md border border-border"
                  />
                  {d.hiddenCount > 0 && (
                    <button
                      type="button"
                      data-testid="local-graph-more"
                      className="cursor-pointer text-left text-[length:var(--text-sm)] text-[var(--link)] hover:underline"
                      onClick={() => setGraphModal(true)}
                    >
                      {t("related.graphMore", { count: d.hiddenCount })}
                    </button>
                  )}
                </div>
              )}
            </ListState>
          )}
        </section>
      </div>
      <LocalGraphModal pageId={pageId} open={graphModal} onClose={() => setGraphModal(false)} />
    </RightPanel>
  );
}
