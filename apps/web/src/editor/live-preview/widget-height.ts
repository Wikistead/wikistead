// estimatedHeight values for block widgets not yet drawn. Without them a page with tables grows while
// scrolled. The ResizeObserver still reports the real height. Values match the default text size
// (tests/e2e/specs/scroll-stability.spec.ts).

const LINE = 24;
const TABLE_ROW = 29.8;
const CALLOUT_FRAME = 22.4;
const CALLOUT_CHARS = 80; // characters on one line of the 740px reading column

/** A GFM pipe table: one row per line, minus the |---| separator. */
export function pipeTableHeight(source: string): number {
  const lines = source.split("\n").filter((l) => l.trim());
  return Math.max(1, lines.length - 1) * TABLE_ROW;
}

/** A `:::table` body (HTML). -1 (unknown) when it has no rows. */
export function htmlTableHeight(body: string): number {
  const rows = body.match(/<tr[\s>]/gi)?.length ?? 0;
  return rows ? rows * TABLE_ROW : -1;
}

export function calloutHeight(label: string, body: string): number {
  const lines = body.split("\n").reduce((n, l) => n + Math.ceil(l.trim().length / CALLOUT_CHARS), 0);
  return CALLOUT_FRAME + ((label ? 1 : 0) + Math.max(1, lines)) * LINE;
}
