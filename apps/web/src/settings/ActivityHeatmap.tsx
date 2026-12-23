import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ActivityDay } from "../data/queries";

// GitHub-style contribution calendar in plain SVG: ~53 week columns ending today, a 5-step colour ramp,
// month labels and a hover tooltip.

const WEEKS = 53;
const CELL = 11;
const GAP = 3;
const STEP = CELL + GAP;
// The label band has two rows, the year above the month, so month labels stay short.
const TOP = 28; // the label band: year row + month row
const MONTH_Y = TOP - 5;
const YEAR_Y = TOP - 17;
const LEFT = 30; // the weekday-label gutter

// Local-calendar YYYY-MM-DD, matching the server buckets (computed in the browser's tz).
export function heatmapLocalKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// A month label sits on the first column whose Sunday is in that month. The first label and every January
// also show the year.
export function heatmapMonthLabels(start: Date, weeks: number): { week: number; month: number; year: number; withYear: boolean }[] {
  const out: { week: number; month: number; year: number; withYear: boolean }[] = [];
  let prevMonth = -1;
  for (let w = 0; w < weeks; w++) {
    const d = new Date(start);
    d.setDate(start.getDate() + w * 7);
    if (d.getMonth() !== prevMonth) {
      // skip a label that would collide with the next one (a month given a 1-week slot is too narrow)
      const isFirst = out.length === 0;
      out.push({ week: w, month: d.getMonth(), year: d.getFullYear(), withYear: isFirst || d.getMonth() === 0 });
      prevMonth = d.getMonth();
    }
  }
  // if the first month has < 3 columns, drop its label and move the year to the second
  if (out.length >= 2 && out[1]!.week - out[0]!.week < 3) {
    out[1] = { ...out[1]!, withYear: true };
    out.shift();
  }
  return out;
}

// 0 = empty, 1..4 = increasing accent mix via color-mix, so it follows the theme.
const FILLS = [
  "var(--panel-2)",
  "color-mix(in srgb, var(--accent) 28%, var(--panel-2))",
  "color-mix(in srgb, var(--accent) 52%, var(--panel-2))",
  "color-mix(in srgb, var(--accent) 76%, var(--panel-2))",
  "var(--accent)",
];
export const heatmapLevel = (c: number): number => (c <= 0 ? 0 : c <= 2 ? 1 : c <= 5 ? 2 : c <= 9 ? 3 : 4);

interface Cell { x: number; y: number; c: number; edits: number; comments: number; key: string }

export function ActivityHeatmap({ days }: { days: ActivityDay[] }) {
  const { t, i18n } = useTranslation();
  const byDay = useMemo(() => new Map(days.map((d) => [d.day, d])), [days]);
  const [hover, setHover] = useState<Cell | null>(null);
  // The tooltip sits outside the scrolling box (so it is not clipped), so its x subtracts scrollLeft.
  const [scrollX, setScrollX] = useState(0);

  const { cells, months, width, height } = useMemo(() => {
    const end = new Date();
    end.setHours(0, 0, 0, 0);
    // The leftmost column begins on the Sunday that starts the week (WEEKS-1) weeks before this week.
    const start = new Date(end);
    start.setDate(end.getDate() - ((WEEKS - 1) * 7 + end.getDay()));
    const out: Cell[] = [];
    for (let w = 0; w < WEEKS; w++) {
      for (let r = 0; r < 7; r++) {
        const d = new Date(start);
        d.setDate(start.getDate() + w * 7 + r);
        if (d > end) continue; // future days in the current week are omitted
        const key = heatmapLocalKey(d);
        const rec = byDay.get(key);
        out.push({ x: LEFT + w * STEP, y: TOP + r * STEP, c: rec?.count ?? 0, edits: rec?.edits ?? 0, comments: rec?.comments ?? 0, key });
      }
    }
    return {
      cells: out,
      months: heatmapMonthLabels(start, WEEKS),
      width: LEFT + WEEKS * STEP - GAP,
      height: TOP + 7 * STEP - GAP,
    };
  }, [byDay]);

  const total = useMemo(() => days.reduce((s, d) => s + d.count, 0), [days]);
  const monthName = useMemo(() => new Intl.DateTimeFormat(i18n.language, { month: "short" }), [i18n.language]);
  const yearName = useMemo(() => new Intl.DateTimeFormat(i18n.language, { year: "numeric" }), [i18n.language]);
  const longDate = useMemo(() => new Intl.DateTimeFormat(i18n.language, { dateStyle: "long" }), [i18n.language]);
  // Parse as a local date, because new Date("YYYY-MM-DD") would be UTC.
  const keyToDate = (key: string) => {
    const [y, m, d] = key.split("-").map(Number);
    return new Date(y!, m! - 1, d!);
  };
  // Mon/Wed/Fri (rows 1/3/5, where row 0 is Sunday), localized from a fixed week (2026-01-04 is a Sunday).
  const weekdayName = useMemo(() => new Intl.DateTimeFormat(i18n.language, { weekday: "short" }), [i18n.language]);
  const weekdayRows = [1, 3, 5].map((r) => ({ r, label: weekdayName.format(new Date(2026, 0, 4 + r)) }));

  return (
    <div className="relative">
      {/* wide content scrolls inside its own box so the settings column never overflows horizontally */}
      <div className="overflow-x-auto" onScroll={(e) => setScrollX(e.currentTarget.scrollLeft)}>
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={t("account.activityAria", { count: total })}
          data-testid="activity-heatmap"
          onMouseLeave={() => setHover(null)}
        >
          {/* Month labels on the cell columns, with the year above the first one and every January */}
          {months.map((m) => (
            <text
              key={`${m.year}-${m.month}`}
              x={LEFT + m.week * STEP}
              y={MONTH_Y}
              className="fill-fg-dim"
              fontSize={10}
              data-testid="activity-month-label"
              data-week={m.week}
            >
              {m.withYear && (
                <tspan x={LEFT + m.week * STEP} y={YEAR_Y} className="font-medium">{yearName.format(new Date(m.year, m.month, 1))}</tspan>
              )}
              <tspan x={LEFT + m.week * STEP} y={MONTH_Y}>{monthName.format(new Date(m.year, m.month, 1))}</tspan>
            </text>
          ))}
          {/* weekday gutter (Mon/Wed/Fri, as on GitHub) */}
          {weekdayRows.map(({ r, label }) => (
            <text key={r} x={0} y={TOP + r * STEP + CELL - 2} className="fill-fg-dim" fontSize={9} data-testid="activity-weekday-label">
              {label}
            </text>
          ))}
          {cells.map((cell) => (
            <rect
              key={cell.key}
              x={cell.x}
              y={cell.y}
              width={CELL}
              height={CELL}
              rx={2}
              ry={2}
              fill={FILLS[heatmapLevel(cell.c)]}
              data-testid="activity-cell"
              data-count={cell.c}
              onMouseEnter={() => setHover(cell)}
            />
          ))}
        </svg>
      </div>
      {/* Tooltip: date, count and edits/comments breakdown. An empty day says so in words. */}
      {hover && (
        <div
          className="pointer-events-none absolute z-10 rounded-md border border-border bg-panel px-2 py-1 text-xs shadow-md"
          style={{ left: Math.max(0, hover.x - 60 - scrollX), top: hover.y + STEP + 4 }}
          data-testid="activity-tooltip"
        >
          <div className="font-medium text-foreground">{longDate.format(keyToDate(hover.key))}</div>
          {hover.c === 0 ? (
            <div className="text-fg-dim">{t("account.activityTooltipNone")}</div>
          ) : (
            <div className="text-fg-dim">
              {t("account.activityTooltipTotal", { count: hover.c })}
              {" · "}
              {t("account.activityTooltipEdits", { count: hover.edits })}
              {" · "}
              {t("account.activityTooltipComments", { count: hover.comments })}
            </div>
          )}
        </div>
      )}
      {/* Less → More legend, using the same ramp */}
      <div className="mt-2 flex items-center gap-1 text-[length:var(--text-xs)] text-fg-dim">
        <span>{t("account.activityLess")}</span>
        {FILLS.map((f, i) => (
          <span key={i} className="inline-block rounded-sm" style={{ width: CELL, height: CELL, background: f }} aria-hidden="true" />
        ))}
        <span>{t("account.activityMore")}</span>
      </div>
    </div>
  );
}
