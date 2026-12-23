// Placeholders for uploading files, so the reference lands where the file was dropped. They are widget
// decorations, never document text. Positions map with assoc = +1: typing at the placeholder goes
// before it and batch order is kept. Progress is written straight to the widget DOM, with no
// transactions.
import { StateEffect, StateField, type Extension, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import i18n from "../../i18n";
import { ICON_ATTACHMENT } from "../macros/md-render";

export interface PendingUpload {
  readonly id: number;
  /** Position in the current document (kept current by mapping). */
  readonly pos: number;
  readonly name: string;
  readonly size: number;
}

/** Add placeholders. Positions refer to the document after the transaction's own changes. */
export const addPendingUploads = StateEffect.define<readonly PendingUpload[]>();
/** Remove one placeholder by id (upload finished, failed or declined). */
export const removePendingUpload = StateEffect.define<number>();

export const pendingUploadsField = StateField.define<readonly PendingUpload[]>({
  create: () => [],
  update(value, tr) {
    let next = tr.docChanged ? value.map((p) => ({ ...p, pos: tr.changes.mapPos(p.pos, 1) })) : value;
    for (const e of tr.effects) {
      if (e.is(addPendingUploads)) {
        const len = tr.state.doc.length;
        next = [...next, ...e.value.map((p) => ({ ...p, pos: Math.max(0, Math.min(p.pos, len)) }))];
      } else if (e.is(removePendingUpload)) {
        next = next.filter((p) => p.id !== e.value);
      }
    }
    return next;
  },
  provide: (f) =>
    EditorView.decorations.from(f, (list) =>
      Decoration.set(
        list.map((p) => Decoration.widget({ widget: new UploadPlaceholderWidget(p.id, p.name, p.size), side: 1 }).range(p.pos)),
        true, // sort. Array.prototype.sort is stable, so placeholders at one position keep their batch order
      ),
    ),
});

/** The current (mapped) position of a placeholder, or null if it is gone. */
export function pendingUploadPos(state: EditorState, id: number): number | null {
  return state.field(pendingUploadsField, false)?.find((p) => p.id === id)?.pos ?? null;
}

let nextId = 1;
/** A fresh placeholder id. */
export function newPendingUploadId(): number {
  return nextId++;
}

// ---- progress (DOM-only) -------------------------------------------------------------------------

interface ProgressEntry { loaded: number; total: number; els: Set<HTMLElement> }
const progress = new Map<number, ProgressEntry>();

function entry(id: number): ProgressEntry {
  let e = progress.get(id);
  if (!e) { e = { loaded: 0, total: 0, els: new Set() }; progress.set(id, e); }
  return e;
}

function paint(el: HTMLElement, e: ProgressEntry): void {
  const bar = el.querySelector<HTMLElement>(".cm-lp-upload-bar");
  const fill = el.querySelector<HTMLElement>(".cm-lp-upload-fill");
  const pct = el.querySelector<HTMLElement>(".cm-lp-upload-pct");
  if (!bar || !fill || !pct) return;
  if (e.total > 0) {
    const p = Math.min(100, Math.round((e.loaded / e.total) * 100));
    bar.classList.remove("cm-lp-upload-bar-indeterminate");
    bar.setAttribute("aria-valuenow", String(p));
    fill.style.width = `${p}%`;
    pct.textContent = `${p}%`;
  } else {
    // Indeterminate until the first progress event.
    bar.classList.add("cm-lp-upload-bar-indeterminate");
    bar.removeAttribute("aria-valuenow");
    fill.style.width = "";
    pct.textContent = "";
  }
}

/** Report bytes sent for a placeholder and repaint its widget in place. */
export function setPendingUploadProgress(id: number, loaded: number, total: number): void {
  const e = entry(id);
  e.loaded = loaded;
  e.total = total;
  for (const el of e.els) paint(el, e);
}

/** Forget a finished placeholder's progress. */
export function clearPendingUploadProgress(id: number): void {
  progress.delete(id);
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

class UploadPlaceholderWidget extends WidgetType {
  constructor(readonly id: number, readonly name: string, readonly size: number) { super(); }
  eq(other: UploadPlaceholderWidget): boolean { return other.id === this.id; } // stable key, never per-render data
  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "cm-lp-upload-placeholder";
    el.setAttribute("data-testid", "upload-placeholder");
    el.setAttribute("data-upload-id", String(this.id));
    el.setAttribute("role", "status");
    el.setAttribute("aria-label", i18n.t("attachments.uploadingFile", { name: this.name }));
    el.contentEditable = "false";
    const icon = document.createElement("span");
    icon.className = "cm-lp-upload-icon";
    icon.innerHTML = ICON_ATTACHMENT; // trusted constant SVG, no user input
    const name = document.createElement("span");
    name.className = "cm-lp-upload-name";
    name.textContent = this.name;
    const size = document.createElement("span");
    size.className = "cm-lp-upload-size";
    size.textContent = fmtBytes(this.size);
    const bar = document.createElement("span");
    bar.className = "cm-lp-upload-bar";
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    const fill = document.createElement("span");
    fill.className = "cm-lp-upload-fill";
    bar.appendChild(fill);
    const pct = document.createElement("span");
    pct.className = "cm-lp-upload-pct";
    el.append(icon, name, size, bar, pct);
    const e = entry(this.id);
    e.els.add(el);
    paint(el, e);
    return el;
  }
  destroy(dom: HTMLElement): void {
    progress.get(this.id)?.els.delete(dom);
  }
  ignoreEvent(): boolean { return true; }
}

const theme = EditorView.baseTheme({
  // Inline, so it never touches CM's block heightMap. Padding, since margins escape height measurement.
  ".cm-lp-upload-placeholder": {
    display: "inline-flex", alignItems: "center", gap: "6px", padding: "0 8px", verticalAlign: "baseline",
    border: "1px dashed var(--wks-border, rgba(128,128,128,.45))", borderRadius: "6px",
    background: "color-mix(in srgb, currentColor 5%, transparent)", whiteSpace: "nowrap",
    fontSize: "0.9em", userSelect: "none",
  },
  ".cm-lp-upload-icon": { display: "inline-flex", opacity: "0.7" },
  ".cm-lp-upload-name": { maxWidth: "20em", overflow: "hidden", textOverflow: "ellipsis" },
  ".cm-lp-upload-size": { opacity: "0.65", fontSize: "0.9em" },
  ".cm-lp-upload-bar": {
    position: "relative", display: "inline-block", width: "64px", height: "4px", borderRadius: "2px", overflow: "hidden",
    background: "color-mix(in srgb, currentColor 15%, transparent)",
  },
  ".cm-lp-upload-fill": {
    position: "absolute", left: "0", top: "0", bottom: "0", width: "0",
    background: "var(--accent, #3b82f6)", transition: "width 120ms linear",
  },
  ".cm-lp-upload-bar-indeterminate .cm-lp-upload-fill": {
    width: "30%", animation: "cm-lp-upload-slide 1.1s ease-in-out infinite",
  },
  "@keyframes cm-lp-upload-slide": {
    "0%": { left: "-30%" },
    "100%": { left: "100%" },
  },
  "@media (prefers-reduced-motion: reduce)": {
    ".cm-lp-upload-bar-indeterminate .cm-lp-upload-fill": { animation: "none", left: "0", width: "100%", opacity: "0.4" },
  },
  ".cm-lp-upload-pct": { minWidth: "3ch", fontVariantNumeric: "tabular-nums", opacity: "0.75", fontSize: "0.9em" },
});

/** The field and its theme. `uploadFiles` installs this on demand. */
export const uploadPlaceholders: Extension = [pendingUploadsField, theme];
