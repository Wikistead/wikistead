// A rendered-checkbox click on the live doc, and undoing a failed save. Separate for testing.
import type * as Y from "yjs";
import { taskStatePosAt } from "./live-preview/decorations";
import { TaskNotStoredError, TASK_SAVE_BUDGET_MS, type TaskFlip } from "./task-save";

export interface ViewTaskToggleDeps {
  /** null without a connection. */
  text(): Y.Text | null;
  isLive(): boolean;
  whenLive(timeoutMs: number): Promise<boolean>;
  /** Last published snapshot. */
  published(): string;
  onToggleTask(index: number, flip: TaskFlip, checked: boolean): Promise<void>;
  /** A tick is pending and counts as unsaved. */
  onUnsaved(unsaved: boolean): void;
}

export interface ViewTaskToggler {
  /** `checked` is the pre-click state. `revertVisible` restores the clicked surface's box. */
  toggle(index: number, checked: boolean, revertVisible: () => void): void;
  /** Unwritten ticks are dropped. Written ones still save. */
  dispose(): void;
}

export function createViewTaskToggler(deps: ViewTaskToggleDeps): ViewTaskToggler {
  // Flip generation per box. Only the last click acts on failure, resyncing to published (flipping back
  // breaks across coalesced failures).
  const flipGen = new Map<number, number>();
  // Boxes written into the draft but not yet folded.
  const written = new Set<number>();
  let disposed = false;
  let unsaved = 0;
  const report = () => deps.onUnsaved(unsaved > 0);

  const setBracket = (index: number, want: string, when: (cur: string | undefined) => boolean) => {
    const text = deps.text();
    if (!text) return;
    const pos = taskStatePosAt(text.toString(), index);
    if (pos < 0 || !when(text.toString()[pos])) return;
 // one transaction, never persisted halfway
    const write = () => { text.delete(pos, 1); text.insert(pos, want); };
    if (text.doc) text.doc.transact(write); else write();
    written.add(index);
  };

  return {
    toggle(index, checked, revertVisible) {
      if (disposed) return;
      // The ordinal is re-resolved in the draft. On divergence nothing is written and the server 409s.
      const expect = checked ? "x" : " "; // pre-click bracket
      const next = checked ? " " : "x";
      const myGen = (flipGen.get(index) ?? 0) + 1; // last click wins
      flipGen.set(index, myGen);
      const outvoted = () => flipGen.get(index) !== myGen;
      // Once written, the request completes even if the page is left, or the unfolded flip would block
      // later ticks.
      let applied = false;
      const superseded = () => outvoted() || (disposed && !applied);

      let held = false;
      const hold = () => { if (held || disposed) return; held = true; unsaved++; report(); };
      const release = () => { if (!held) return; held = false; if (disposed) return; unsaved--; report(); };

      const flip: TaskFlip = {
        superseded,
        retrying: hold,
        apply: async () => {
          // Wait for a connection. A live one writes on the click frame.
          if (!deps.isLive()) {
            hold();
            if (!(await deps.whenLive(TASK_SAVE_BUDGET_MS))) throw new TaskNotStoredError();
          }
          if (superseded()) return; // newer click or page gone
          if (!deps.text()) throw new TaskNotStoredError();
          // On divergence still send the request, so the 409 shows.
          applied = true;
          setBracket(index, next, (cur) => cur === expect);
        },
      };

      deps.onToggleTask(index, flip, checked).then(
        () => { release(); if (!outvoted()) written.delete(index); },
        () => {
          release();

          if (outvoted() || disposed) return;
          // The visible box first.
          revertVisible();
          if (!written.delete(index)) return; // nothing written
          const pub = deps.published();
          const want = pub[taskStatePosAt(pub, index)]; // what the server holds
          if (want !== "x" && want !== " ") return;
          setBracket(index, want, (cur) => cur !== want); // re-resolved: offsets may have moved
          written.delete(index);
        },
      );
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (unsaved > 0) { unsaved = 0; deps.onUnsaved(false); }
    },
  };
}
