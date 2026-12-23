import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import Graph from "graphology";
import Sigma from "sigma";
import forceAtlas2 from "graphology-layout-forceatlas2";
import { useTheme } from "./ThemeProvider";
import { useResolvedSpaces, type LocalGraphResult } from "../data/queries";
import { colorHexFromString } from "../ui/avatar";

// The local link graph (sigma.js + graphology). Display only: the server has already filtered every
// edge by view permission. Layout is an animated ForceAtlas2 run, tuned so small graphs stay compact.
export function LocalGraphCanvas({
  data,
  onOpenPage,
  className,
  similarEdges,
}: {
  data: LocalGraphResult;
  onOpenPage: (pageId: string) => void;
  className?: string;
  // Faint edges between semantically similar nodes (already among this viewer's nodes).
  similarEdges?: { from: string; to: string }[];
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const { theme } = useTheme();
  // Nodes are colored by space. Names come only from the view-filtered spaces list, so nodes in spaces
  // the viewer cannot see (reached through a page grant) share one neutral color and one legend row.
  const nodeSpaceIds = useMemo(() => [...new Set(data.nodes.map((n) => n.spaceId).filter(Boolean))], [data.nodes]);
  const resolved = useResolvedSpaces(nodeSpaceIds);
  const knownSpaces = new Map(Object.values(resolved.data ?? {}).filter((s): s is NonNullable<typeof s> => s != null).map((s) => [s.id, s.name]));
  const knownSpacesKey = [...knownSpaces.keys()].sort().join(",");
  // Kept in a ref so re-renders do not rebuild the sigma instance.
  const openRef = useRef(onOpenPage);
  openRef.current = onOpenPage;

  useEffect(() => {
    const el = ref.current;
    if (!el || data.nodes.length === 0) return;
    const css = getComputedStyle(el);
    const color = (v: string, fb: string) => css.getPropertyValue(v).trim() || fb;
    const accent = color("--link", "#0969da");
    const fg = color("--fg", "#1f2328");
    const fgDim = color("--fg-dim", "#656d76");
    const faint = color("--border", "#d0d7de");

    // multi+directed: the same page pair can carry both a `link` and an `embed` edge.
    const graph = new Graph({ multi: true, type: "directed" });
    const degree = new Map<string, number>();
    for (const e of data.edges) {
      degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
      degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
    }
    data.nodes.forEach((n, i) => {
      const isCenter = n.id === data.center;
      const angle = (2 * Math.PI * i) / Math.max(1, data.nodes.length);
      graph.addNode(n.id, {
        label: n.title || "…",
        // Wide circular seed (radius 6) so the layout's contraction is visible.
        x: isCenter ? 0 : Math.cos(angle) * 6,
        y: isCenter ? 0 : Math.sin(angle) * 6,
        size: isCenter ? 9 : Math.min(4 + (degree.get(n.id) ?? 0) * 0.75, 8),
        // The center node uses the accent color and others use their space color.
        color: isCenter ? accent : knownSpaces.has(n.spaceId) ? colorHexFromString(n.spaceId) : fgDim,
      });
    });
    data.edges.forEach((e, i) => {
      if (graph.hasNode(e.from) && graph.hasNode(e.to)) {
        graph.addEdgeWithKey(`e${i}`, e.from, e.to, {
          color: e.type === "embed" ? accent : faint,
          size: e.type === "embed" ? 2.5 : 1,
        });
      }
    });

    // Similarity edges are thin and faint so link edges stay prominent.
    (similarEdges ?? []).forEach((e, i) => {
      if (graph.hasNode(e.from) && graph.hasNode(e.to)) {
        graph.addEdgeWithKey(`s${i}`, e.from, e.to, { color: fgDim, size: 0.5 });
      }
    });

    const sigma = new Sigma(graph, el, {
      renderEdgeLabels: false,
      labelColor: { color: fg },
      labelSize: 11,
      labelDensity: 1,
      labelRenderedSizeThreshold: 0,
      minCameraRatio: 0.3,
      maxCameraRatio: 3,
    });
    // The layout runs on the main thread in a rAF loop because the ForceAtlas2 blob worker can fail to
    // start on some devices without any error. It stops after a fixed number of frames, and unmount cancels it.
    // The node the pointer is holding, shared by the layout loop and the drag handlers.
    const draggingRef: { node: string | null; x: number; y: number } = { node: null, x: 0, y: 0 };
    let raf = 0;
    if (graph.order > 2) {
      const inferred = forceAtlas2.inferSettings(graph);
      const settings = {
        ...inferred,
        adjustSizes: true,
        scalingRatio: Math.max(0.5, (inferred.scalingRatio ?? 10) / 5),
        gravity: Math.max(1, (inferred.gravity ?? 1) * 5),
        slowDown: 5, // damped motion
      };
      let frames = 0;
      const step = () => {
        // 4 iterations per frame for 70 frames (about 1.1s).
        forceAtlas2.assign(graph, { iterations: 4, settings });
        // Do not move the node being dragged.
        if (draggingRef.node) {
          graph.setNodeAttribute(draggingRef.node, "x", draggingRef.x);
          graph.setNodeAttribute(draggingRef.node, "y", draggingRef.y);
        }
        sigma.refresh();
        if (++frames < 70) raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
    }
    // Exposes display coordinates for e2e tests. Never read by app code.
    (el as HTMLElement & { __wksSigma?: Sigma }).__wksSigma = sigma;
    // Hover dims nodes outside the hovered neighbourhood, and labels stay visible.
    let hovered: string | null = null;
    sigma.setSetting("nodeReducer", (node, attrs) =>
      !hovered || node === hovered || graph.areNeighbors(node, hovered)
        ? attrs
        : { ...attrs, color: faint },
    );
    sigma.setSetting("edgeReducer", (edge, attrs) =>
      !hovered || graph.hasExtremity(edge, hovered) ? attrs : { ...attrs, hidden: true },
    );
    sigma.on("enterNode", ({ node }) => {
      hovered = node;
      el.style.cursor = "pointer";
      sigma.refresh();
    });
    sigma.on("leaveNode", () => {
      hovered = null;
      el.style.cursor = "";
      sigma.refresh();
    });
    // Dragging starts past a small movement threshold. Below it, the press is a click that navigates.
    // Camera panning is suppressed while dragging.
    const DRAG_THRESHOLD_PX = 4;
    let downAt: { x: number; y: number } | null = null;
    let moved = false;
    sigma.on("downNode", ({ node, event }) => {
      draggingRef.node = node;
      const p = graph.getNodeAttributes(node) as { x: number; y: number };
      draggingRef.x = p.x;
      draggingRef.y = p.y;
      downAt = { x: event.x, y: event.y };
      moved = false;
      sigma.getCamera().disable();
    });
    sigma.on("moveBody", ({ event }) => {
      if (!draggingRef.node || !downAt) return;
      if (!moved && Math.hypot(event.x - downAt.x, event.y - downAt.y) < DRAG_THRESHOLD_PX) return;
      moved = true;
      const pos = sigma.viewportToGraph(event);
      draggingRef.x = pos.x;
      draggingRef.y = pos.y;
      graph.setNodeAttribute(draggingRef.node, "x", pos.x);
      graph.setNodeAttribute(draggingRef.node, "y", pos.y);
      event.preventSigmaDefault();
    });
    const endDrag = () => {
      draggingRef.node = null;
      downAt = null;
      sigma.getCamera().enable();
    };
    sigma.on("upNode", endDrag);
    sigma.on("upStage", endDrag);
    // A press that never crossed the threshold navigates.
    sigma.on("clickNode", ({ node }) => { if (!moved) openRef.current(node); });
    return () => {
      cancelAnimationFrame(raf);
      sigma.kill();
    };
    // knownSpacesKey (instead of the Map), so a refetch with the same ids does not rebuild.
  }, [data, theme, knownSpacesKey, similarEdges]);

  // The space legend: spaces present among the nodes, named only when the viewer can see them.
  const presentSpaceIds = [...new Set(data.nodes.filter((n) => n.id !== data.center).map((n) => n.spaceId))];
  const namedSpaces = presentSpaceIds.filter((id) => knownSpaces.has(id));
  const hasNeutral = presentSpaceIds.some((id) => !knownSpaces.has(id));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={ref} className={className} data-testid="local-graph-canvas" />
      <div className="flex flex-wrap items-center gap-3 pt-1 text-[length:var(--text-xs)] text-fg-dim" data-testid="local-graph-legend">
        <span className="inline-flex items-center gap-1">
          <span aria-hidden className="inline-block h-[2px] w-4 rounded" style={{ background: "var(--border)" }} />
          {t("related.graphLegendLink")}
        </span>
        <span className="inline-flex items-center gap-1">
          <span aria-hidden className="inline-block h-[3px] w-4 rounded" style={{ background: "var(--link)" }} />
          {t("related.graphLegendEmbed")}
        </span>
        {similarEdges && (
          <span className="inline-flex items-center gap-1" data-testid="graph-legend-similar">
            <span aria-hidden className="inline-block h-px w-4 rounded" style={{ background: "var(--fg-dim)" }} />
            {t("related.graphLegendSimilar")}
          </span>
        )}
        {namedSpaces.map((id) => (
          <span key={id} className="inline-flex items-center gap-1" data-testid="graph-space-legend">
            <span aria-hidden className="inline-block h-2 w-2 rounded-full" style={{ background: colorHexFromString(id) }} />
            {knownSpaces.get(id)}
          </span>
        ))}
        {hasNeutral && (
          <span className="inline-flex items-center gap-1" data-testid="graph-space-legend-other">
            <span aria-hidden className="inline-block h-2 w-2 rounded-full" style={{ background: "var(--fg-dim)" }} />
            {t("related.graphLegendOtherSpaces")}
          </span>
        )}
      </div>
    </div>
  );
}
