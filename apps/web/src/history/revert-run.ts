import { isGuestSub } from "../comments/AuthorChip";

// The latest contiguous same-actor run, mirroring the server's derivation for display only. The
// server enforces it. null when there are no revisions or the newest has no recorded actor.
export function latestRun(revisions: { createdBy: string | null }[]): { actor: string; count: number; hasBaseline: boolean } | null {
  const first = revisions[0]?.createdBy;
  if (!first) return null;
  let count = 0;
  while (count < revisions.length && revisions[count]!.createdBy === first) count++;
  return { actor: first, count, hasBaseline: count < revisions.length };
}

// One-click bulk revert is offered only for an anonymous run of 2+ revisions. On an interleaved page
// it could otherwise restore an older vandalised version. The server enforces the same rule (409
// not-a-run).
export function isRevertableRun(run: { actor: string; count: number } | null): boolean {
  return run !== null && isGuestSub(run.actor) && run.count >= 2;
}
