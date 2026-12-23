import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { countTasks } from "./macros/progress";

export interface TaskProgress {
  readonly done: number;
  readonly total: number;
}

// Checkbox progress for the title band ring. It is read-only and fires only when counts change.
export function taskProgressExtension(onTaskProgress: (p: TaskProgress) => void): Extension {
  let last = { done: -1, total: -1 };
  let inited = false;
  return EditorView.updateListener.of((u) => {
    if (!inited || u.docChanged) {
      inited = true;
      const p = countTasks(u.state.doc.toString());
      if (p.done !== last.done || p.total !== last.total) {
        last = p;
        onTaskProgress(p);
      }
    }
  });
}
