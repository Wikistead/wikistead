import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeft, ChevronRight, CalendarDays, ArrowRight } from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "../components/ui/popover";
import { Input } from "./Input";
import { Button } from "../components/ui/button";

// The analytics date range picker. It draws its own grid instead of the browser's date popup so it
// uses the app's tokens, and keeps text fields for keyboard entry.
//
// Every date is UTC: the server buckets analytics by UTC day, so local-time math would select a
// different day west of Greenwich. Only `Date.UTC` and `getUTC*` are used, so there is no DST handling.
const DAY = 86_400_000;

/** `2026-08-06` → a UTC instant. Returns null for anything that is not exactly that shape. */
export function parseISODate(s: string | undefined): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((s ?? "").trim());
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // Reject 2026-02-31 and the like: only a real date survives the round trip.
  return toISODate(t) === `${m[1]}-${m[2]}-${m[3]}` ? t : null;
}

/** A UTC instant → `2026-08-06`. The only formatting on the wire. */
export function toISODate(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

/**
 * Preset windows, in UTC. Pure, with `now` as a parameter, so the end-of-range arithmetic can be
 * tested.
 */
export const PRESETS: { key: string; range: (now?: number) => { from: string; to: string } }[] = [
  { key: "7d", range: (now = Date.now()) => lastDays(now, 6) },
  { key: "30d", range: (now = Date.now()) => lastDays(now, 29) },
  {
    key: "month",
    range: (now = Date.now()) => {
      const d = new Date(now);
      return { from: toISODate(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)), to: toISODate(now) };
    },
  },
];

/** A window of `back + 1` days ending today, inclusive at both ends, as the server reads it.
 *
 *  Not named `window`: a module-scope function with that name would shadow the global. */
function lastDays(now: number, back: number): { from: string; to: string } {
  const end = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  return { from: toISODate(end - back * DAY), to: toISODate(end) };
}

/**
 * The days of one month's grid, Sunday first, padded to whole weeks. Sunday matches `ActivityHeatmap`
 * on the same screen.
 */
export function monthGrid(year: number, month: number): number[] {
  const first = Date.UTC(year, month, 1);
  const start = first - new Date(first).getUTCDay() * DAY;
  const end = Date.UTC(year, month + 1, 0);
  const cells: number[] = [];
  for (let t = start; t <= end || cells.length % 7 !== 0; t += DAY) cells.push(t);
  return cells;
}

/**
 * What a click on a day does, given the current selection. A second click before the start swaps the
 * ends, so a range never leaves here backwards: the server returns nothing for `from > to`.
 */
export function nextRange(
  current: { from?: string; to?: string },
  clickedT: number,
): { from?: string; to?: string } {
  const fromT = parseISODate(current.from);
  const toT = parseISODate(current.to);
  const iso = toISODate(clickedT);
  // No start yet, or a complete range being replaced: this click starts a new one.
  if (fromT == null || toT != null) return { from: iso, to: undefined };
  const [lo, hi] = clickedT < fromT ? [clickedT, fromT] : [fromT, clickedT];
  return { from: toISODate(lo), to: toISODate(hi) };
}

/** The span a tentative second endpoint would produce, drawn as a faint band while choosing. */
export function tentativeSpan(
  fromT: number | null,
  toT: number | null,
  previewT: number | null,
): { lo: number; hi: number } | null {
  if (fromT == null || toT != null || previewT == null) return null;
  return previewT < fromT ? { lo: previewT, hi: fromT } : { lo: fromT, hi: previewT };
}

export interface DateRangePickerProps {
  from?: string;
  to?: string;
  onChange: (range: { from?: string; to?: string }) => void;
  testId?: string;
}

export function DateRangePicker({ from, to, onChange, testId = "date-range" }: DateRangePickerProps) {
  const { t, i18n } = useTranslation();
  // Sits in a row of `sm` controls.
  const size = "sm" as const;
  const [open, setOpen] = useState(false);
  // The month the grid shows: the range's start, or today.
  const [cursor, setCursor] = useState(() => parseISODate(from) ?? Date.now());
  // The day being considered, hovered or focused, so the preview works for keyboard users too.
  const [previewT, setPreviewT] = useState<number | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  const fromT = parseISODate(from);
  const toT = parseISODate(to);
  const year = new Date(cursor).getUTCFullYear();
  const month = new Date(cursor).getUTCMonth();
  const cells = useMemo(() => monthGrid(year, month), [year, month]);
  const tentative = tentativeSpan(fromT, toT, previewT);

  // Month and weekday names come from Intl for the app's language.
  const monthLabel = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { year: "numeric", month: "long", timeZone: "UTC" })
      .format(new Date(Date.UTC(year, month, 1))),
    [i18n.language, year, month],
  );
  const weekdays = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(i18n.language, { weekday: "short", timeZone: "UTC" });
    return monthGrid(2026, 0).slice(0, 7).map((t) => fmt.format(new Date(t)));
  }, [i18n.language]);

  const pick = (t: number) => {
    const next = nextRange({ from, to }, t);
    onChange(next);
    // Close once the range is complete.
    if (next.to != null) { setPreviewT(null); setOpen(false); }
  };

  // Arrow keys move by day and week. The grid is a single tab stop held by the focused cell.
  const onGridKey = (e: React.KeyboardEvent<HTMLElement>, t: number) => {
    const step = { ArrowLeft: -DAY, ArrowRight: DAY, ArrowUp: -7 * DAY, ArrowDown: 7 * DAY }[e.key];
    if (step) {
      e.preventDefault();
      const next = t + step;
      if (new Date(next).getUTCMonth() !== month) setCursor(next);
      requestAnimationFrame(() => {
        gridRef.current?.querySelector<HTMLButtonElement>(`[data-day="${toISODate(next)}"]`)?.focus();
      });
      return;
    }
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(t); }
  };

  const label = from || to ? `${from ?? "…"} → ${to ?? "…"}` : t("spaceAnalytics.pickRange");

  return (
    <div className="flex flex-col gap-1 text-xs text-fg-dim">
      {t("spaceAnalytics.period")}
      <div className="flex items-center gap-2">
        {/* A single trigger on the row. The text fields live inside the panel, because `type="date"` would
            bring back the browser's own picker (F4 and Alt+Down open it even with the icon hidden). */}
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button variant="outline" size={size} data-testid={`${testId}-trigger`} aria-label={t("spaceAnalytics.pickRange")}>
              <CalendarDays size={14} aria-hidden />
              <span className="ml-1">{label}</span>
            </Button>
          </PopoverTrigger>
          <PopoverContent data-testid={`${testId}-panel`} className="w-[17rem]">
            {/* Typed entry as `YYYY-MM-DD`, the format the server takes. Labels sit above the fields
                because the placeholder disappears on the first keystroke. */}
            <div className="mb-2 flex items-end gap-1.5">
              <label className="flex flex-col gap-1 text-xs text-fg-dim">
                {t("spaceAnalytics.from")}
                <Input
                  inputSize="sm"
                  type="text"
                  inputMode="numeric"
                  placeholder="YYYY-MM-DD"
                  value={from ?? ""}
                  onChange={(e) => onChange({ from: e.target.value || undefined, to })}
                  data-testid={`${testId}-from`}
                />
              </label>
              <ArrowRight size={12} className="mb-2 flex-none text-fg-dim" aria-hidden />
              <label className="flex flex-col gap-1 text-xs text-fg-dim">
                {t("spaceAnalytics.to")}
                <Input
                  inputSize="sm"
                  type="text"
                  inputMode="numeric"
                  placeholder="YYYY-MM-DD"
                  value={to ?? ""}
                  onChange={(e) => onChange({ from, to: e.target.value || undefined })}
                  data-testid={`${testId}-to`}
                />
              </label>
            </div>
            {/* Common windows ending today, computed in UTC. */}

            <div className="mb-2 flex flex-wrap gap-1" data-testid={`${testId}-presets`}>
              {PRESETS.map((p) => (
                <Button
                  key={p.key}
                  variant="ghost"
                  size="sm"
                  data-testid={`${testId}-preset-${p.key}`}
                  onClick={() => { onChange(p.range()); setOpen(false); }}
                >{t(`spaceAnalytics.preset_${p.key}`)}</Button>
              ))}
            </div>
            <div className="mb-2 flex items-center justify-between">
              <Button variant="ghost" size="sm" aria-label={t("spaceAnalytics.prevMonth")}
                data-testid={`${testId}-prev`}
                onClick={() => setCursor(Date.UTC(year, month - 1, 1))}><ChevronLeft size={14} /></Button>
              <span className="text-sm font-medium text-foreground" data-testid={`${testId}-month`}>{monthLabel}</span>
              <Button variant="ghost" size="sm" aria-label={t("spaceAnalytics.nextMonth")}
                data-testid={`${testId}-next`}
                onClick={() => setCursor(Date.UTC(year, month + 1, 1))}><ChevronRight size={14} /></Button>
            </div>
            <div className="grid grid-cols-7 gap-0.5 text-center text-[length:var(--text-xs)] text-fg-dim" aria-hidden>
              {weekdays.map((w) => <span key={w}>{w}</span>)}
            </div>
            <div ref={gridRef} role="grid" className="grid grid-cols-7 gap-0.5" data-testid={`${testId}-grid`}
              onMouseLeave={() => setPreviewT(null)}>
              {cells.map((cellT) => {
                const iso = toISODate(cellT);
                const outside = new Date(cellT).getUTCMonth() !== month;
                const selected = iso === from || iso === to;
                const inRange = fromT != null && toT != null && cellT > fromT && cellT < toT;
                // The band while a second endpoint is considered, inclusive at both ends. `selected`
                // wins the class chain, so the committed start keeps its solid fill.
                const inTentative = tentative != null && cellT >= tentative.lo && cellT <= tentative.hi;
                return (
                  <button
                    key={iso}
                    type="button"
                    role="gridcell"
                    data-day={iso}
                    data-selected={selected ? "true" : undefined}
                    aria-selected={selected}
                    // One tab stop for the grid: the selected day, or the first of the month.
                    tabIndex={selected || (!from && !to && new Date(cellT).getUTCDate() === 1 && !outside) ? 0 : -1}
                    onKeyDown={(e) => onGridKey(e, cellT)}
                    onClick={() => pick(cellT)}
                    onMouseEnter={() => setPreviewT(cellT)}
                    onFocus={() => setPreviewT(cellT)}
                    data-tentative={inTentative && !selected ? "true" : undefined}
                    className={[
                      "rounded-sm py-1 text-xs",
                      outside ? "text-fg-dim/50" : "text-foreground",
                      selected ? "bg-[var(--accent)] text-[var(--accent-fg,#fff)]"
                        : inRange || inTentative ? "bg-[color-mix(in_srgb,var(--accent)_18%,transparent)]"
                        : "hover:bg-panel-2",
                    ].join(" ")}
                  >{new Date(cellT).getUTCDate()}</button>
                );
              })}
            </div>
            <div className="mt-2 flex justify-end">
              <Button variant="ghost" size="sm" data-testid={`${testId}-clear`}
                onClick={() => { onChange({ from: undefined, to: undefined }); setOpen(false); }}>
                {t("spaceAnalytics.clearRange")}
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      </div>
    </div>
  );
}
