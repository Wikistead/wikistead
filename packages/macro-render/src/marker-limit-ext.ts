import type { InlineContext, MarkdownConfig } from "@lezer/markdown";

// To match a mark, the parser may go through all that the paragraph holds so far: marks, line breaks, links
// and code. This limits the steps of one paragraph. Past it, marks are plain text. Comments and code are
// still read as such. 5,000 marks together with 5,000 other parts stay below it.
const MAX_STEPS = 40_000_000;

const MARKS = new Set([..."*_~=^"].map((c) => c.charCodeAt(0)));

const steps = new WeakMap<InlineContext, number>();

// The body of a directive is read again for each directive around it, and a text can hold many paragraphs, so
// there is also a limit for all that is read while one text is drawn. It grows with the text.
const STEPS_PER_CHARACTER = 1_000;
let stepsLeft = Infinity;

/** Runs `read`, a parse of a text of this length or all the parses that drawing it takes. */
export function withStepLimit<T>(length: number, read: () => T): T {
  if (stepsLeft < Infinity) return read(); // part of a text that is being drawn
  stepsLeft = MAX_STEPS + length * STEPS_PER_CHARACTER;
  try { return read(); } finally { stepsLeft = Infinity; }
}

/** Counts a pass over the last `count` parts of the paragraph. False when it has no steps left. */
export function mayGoThroughParts(cx: InlineContext, count = (cx as InlineContext & { parts: unknown[] }).parts.length): boolean {
  const used = steps.get(cx) ?? 0;
  if (used >= MAX_STEPS || stepsLeft <= 0) return false;
  steps.set(cx, used + count);
  stepsLeft -= count;
  return true;
}

// Marks that wait for their other half can end up inside each other, and the parser goes a few calls deeper for
// each. No paragraph needs this many waiting, counted in characters, or a run of marks this long.
const MAX_WAITING = 1_000;
const MAX_RUN = 100;
const ASTERISK = 42, UNDERSCORE = 95;

interface Delimiter { type: { resolve?: string }; from: number; to: number; side: number }
const OPENS = 1, CLOSES = 2;
interface Waiting { total: number; of: Map<object, number>; last: number }
const waiting = new WeakMap<InlineContext, Waiting>();

/** How many marks wait before `pos`. The rules put the previous mark at `last`, which says what it can do. */
function countWaiting(cx: InlineContext): number {
  const { parts } = cx as unknown as { parts: (Delimiter | null)[] };
  let state = waiting.get(cx);
  if (!state) waiting.set(cx, state = { total: 0, of: new Map(), last: 0 });
  const mark = state.last < parts.length ? parts[state.last] : null;
  if (mark?.type?.resolve && mark.side) {
    const before = state.of.get(mark.type) ?? 0;
    const length = mark.to - mark.from;
    const after = mark.side & CLOSES && (before || !(mark.side & OPENS)) ? Math.max(0, before - length) : before + length;
    state.of.set(mark.type, after);
    state.total += after - before;
  }
  state.last = parts.length;
  return state.total;
}

function runEnd(cx: InlineContext, mark: number, pos: number): number {
  if (mark === ASTERISK || mark === UNDERSCORE) while (cx.char(pos) === mark) pos++;
  return pos;
}

export const markerLimitExtension: MarkdownConfig = {
  parseInline: [{
    name: "MarkerLimit",
    before: "Escape",
    parse(cx, next, pos) {
      // Brackets are counted where they close, in LinkEnd.
      if (!MARKS.has(next)) return -1;
      const end = runEnd(cx, next, pos + 1);
      return end - pos > MAX_RUN || countWaiting(cx) >= MAX_WAITING || !mayGoThroughParts(cx) ? end : -1;
    },
  }],
};
