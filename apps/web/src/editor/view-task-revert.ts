import { taskStatePosAt } from "./live-preview/decorations";

/**
 * The change restoring the view's index-th checkbox to the published state after a flip that won't be
 * stored (a refetch wouldn't). Null when not needed or the task is missing.
 */
export function viewTaskRevertChange(
  viewDoc: string,
  serverMd: string,
  index: number,
): { from: number; to: number; insert: string } | null {
  const serverPos = taskStatePosAt(serverMd, index);
  const serverState = serverPos >= 0 ? serverMd[serverPos] : undefined;
  if (serverState !== "x" && serverState !== " ") return null;
  const at = taskStatePosAt(viewDoc, index);
  if (at < 0 || viewDoc[at] === serverState) return null;
  return { from: at, to: at + 1, insert: serverState };
}
