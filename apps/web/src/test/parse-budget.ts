// CodeMirror gives the parse inside EditorState.create and each transaction about 20ms and leaves the
// rest of the tree for later. A test reads the state at once, so on a busy machine it would see half a
// document. Every time budget is lifted here; withExpiredParseBudget brings the busy machine back.
import { ParseContext } from "@codemirror/language";

type Work = (this: unknown, until: number | (() => boolean), upto?: number) => boolean;
const proto = ParseContext.prototype as unknown as { work: Work };
const work = proto.work;
// Not a public API: fail loudly if an upgrade moves it, or every test quietly gets the timer back.
if (typeof work !== "function") throw new Error("ParseContext.work is gone; rework test/parse-budget.ts");

let expired = false;

proto.work = function (until, upto) {
  return work.call(this, typeof until !== "number" ? until : expired ? () => true : Infinity, upto);
};

/** Run `fn` with every timed parse stopping after its first block. */
export function withExpiredParseBudget<T>(fn: () => T): T {
  const before = expired;
  expired = true;
  try {
    return fn();
  } finally {
    expired = before;
  }
}
