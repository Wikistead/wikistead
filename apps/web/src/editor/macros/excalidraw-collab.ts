import * as Y from "yjs";

// Reconcile for the temporary Yjs doc behind a collaborative Excalidraw modal. Elements merge by
// Excalidraw's rule: higher `version`, then higher `versionNonce`. Deletions stay as `isDeleted` so
// a stale insert can't resurrect them.

// External, dynamic JSON.
export type ExElement = { id: string; version?: number; versionNonce?: number; isDeleted?: boolean; [k: string]: any };

const ELEMENTS = "elements";

export function elementsMap(doc: Y.Doc): Y.Map<ExElement> {
  return doc.getMap<ExElement>(ELEMENTS);
}

export function shouldReplace(existing: ExElement | undefined, incoming: ExElement): boolean {
  if (!existing) return true;
  const ev = existing.version ?? 0;
  const iv = incoming.version ?? 0;
  if (iv !== ev) return iv > ev;
  return (incoming.versionNonce ?? 0) > (existing.versionNonce ?? 0);
}

// Excalidraw mutates elements in place (and bumps `version`), so store a clone or every comparison
// ties.
function snapshot(el: ExElement): ExElement {
  return structuredClone(el);
}

// Writes only newer elements, in one transaction. Returns the count.
export function writeLocalElements(doc: Y.Doc, elements: readonly ExElement[]): number {
  const map = elementsMap(doc);
  let written = 0;
  doc.transact(() => {
    for (const el of elements) {
      if (!el?.id) continue;
      if (shouldReplace(map.get(el.id), el)) {
        map.set(el.id, snapshot(el));
        written++;
      }
    }
  });
  return written;
}

// Live elements, ordered by fractional index when present.
export function readSceneElements(doc: Y.Doc): ExElement[] {
  const out: ExElement[] = [];
  for (const el of elementsMap(doc).values()) {
    if (!el?.isDeleted) out.push(el);
  }
  out.sort((a, b) => {
    const ai = a.index, bi = b.index;
    if (typeof ai === "string" && typeof bi === "string") return ai < bi ? -1 : ai > bi ? 1 : 0;
    return 0;
  });
  return out;
}

// Includes deleted ones, which updateScene needs.
export function allElements(doc: Y.Doc): ExElement[] {
  return [...elementsMap(doc).values()];
}

// Version-rule merge, independent of argument order.
export function reconcile(a: readonly ExElement[], b: readonly ExElement[]): ExElement[] {
  const by = new Map<string, ExElement>();
  for (const el of [...a, ...b]) {
    if (!el?.id) continue;
    if (shouldReplace(by.get(el.id), el)) by.set(el.id, el);
  }
  return [...by.values()];
}
