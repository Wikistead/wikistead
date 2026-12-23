// Task progress ring for the title band and sidebar rows, using the shared ring CSS (callout-icons.css).
// Nothing is rendered with no tasks. The arc turns green at 100%.
import { useLayoutEffect, useRef } from "react";

// Sidebar rows remount on every refetch, so a plain CSS transition would never run. Keep the last
// fraction per animKey: a mount with a changed value paints the old offset first, then animates.
const lastFrac = new Map<string, number>();

export function ProgressRing({ done, total, compact = false, animKey }: { done: number; total: number; compact?: boolean; animKey?: string }) {
  const frac = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
  const complete = total > 0 && done >= total;

  const size = compact ? 12 : 15;
  const stroke = 2.5;
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const c = size / 2;

  // Keyed by size too, so the band and sidebar rings of one page track separately.
  const key = animKey != null ? `${animKey}:${compact ? "c" : "f"}` : null;
  const arcRef = useRef<SVGCircleElement>(null);
  // On mount with a changed value, start at the old offset and switch a frame later.
  useLayoutEffect(() => {
    const arc = arcRef.current;
    const prev = key != null ? lastFrac.get(key) : undefined;
    if (!arc || prev === undefined || prev === frac) return;
    arc.style.strokeDashoffset = String(circ * (1 - prev));
    const raf = requestAnimationFrame(() => { arc.style.strokeDashoffset = String(circ * (1 - frac)); });
    return () => cancelAnimationFrame(raf);
  }, []);
  // Record the value for the next mount after paint, so an unpainted render on a row about to be replaced
  // does not overwrite it. Skips 0/0, which would cause a spurious animation.
  useLayoutEffect(() => {
    if (key == null || total <= 0) return;
    const raf = requestAnimationFrame(() => lastFrac.set(key, frac));
    return () => cancelAnimationFrame(raf);
  }, [key, frac, total]);

  if (total <= 0) return null;
  return (
    <span className="wks-page-ring" data-testid="page-task-ring" data-done={done} data-total={total} data-tip={`${done}/${total}`}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle cx={c} cy={c} r={r} className="cm-lp-todo-ring-track" />
        <circle
          ref={arcRef}
          cx={c}
          cy={c}
          r={r}
          className={`cm-lp-todo-ring-arc${complete ? " cm-lp-todo-ring-complete" : ""}`}
          strokeDasharray={circ}
          style={{ strokeDashoffset: circ * (1 - frac) }}
          transform={`rotate(-90 ${c} ${c})`}
        />
      </svg>
      {!compact && <span className="cm-lp-todo-ring-label">{done}/{total}</span>}
    </span>
  );
}
