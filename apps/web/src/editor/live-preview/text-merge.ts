// Plain text in, plain changes out.
import { minimalChange } from "./macro-edit";

export interface TextChange { readonly from: number; readonly to: number; readonly insert: string }

const linesOf = (s: string): string[] => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const MAX_CELLS = 1_000_000; // above this one hunk covers the whole difference

/** The edits from `a` to `b`: one per run of changed lines, each trimmed to the characters that differ. */
export function textChanges(a: string, b: string): TextChange[] {
  if (a === b) return [];
  const la = linesOf(a), lb = linesOf(b);
  let head = 0, tail = 0;
  while (head < la.length && head < lb.length && la[head] === lb[head]) head++;
  while (tail < la.length - head && tail < lb.length - head && la[la.length - 1 - tail] === lb[lb.length - 1 - tail]) tail++;
  const n = la.length - head - tail, m = lb.length - head - tail;
  if (n * m > MAX_CELLS) return [minimalChange(a, b, 0)];
  // Longest common subsequence of the lines in between.
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    lcs[i * w + j] = la[head + i] === lb[head + j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
  }
  const out: TextChange[] = [];
  let at = la.slice(0, head).join("").length;
  for (let i = 0, j = 0; i < n || j < m;) {
    if (i < n && j < m && la[head + i] === lb[head + j]) { at += la[head + i]!.length; i++; j++; continue; }
    const gone: string[] = [], added: string[] = [];
    while ((i < n || j < m) && !(i < n && j < m && la[head + i] === lb[head + j])) {
      if (j >= m || (i < n && lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!)) gone.push(la[head + i++]!);
      else added.push(lb[head + j++]!);
    }
    // As many lines after as before: read as each line edited, not the run replaced.
    const pairs = gone.length === added.length ? gone.map((g, k) => [g, added[k]!] as const) : [[gone.join(""), added.join("")] as const];
    for (const [g, a2] of pairs) { out.push(minimalChange(g, a2, at)); at += g.length; }
  }
  return out;
}
