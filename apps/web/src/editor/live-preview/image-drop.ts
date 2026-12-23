import type { EditorView } from "@codemirror/view";
import { StateEffect } from "@codemirror/state";
import type { ImageUploader } from "./commands";
import { ApiError } from "../../data/apiClient";
import { notify } from "../../ui/toast";
import i18n from "../../i18n";
import { notifyProblem, problemCodeKey } from "../../data/problem-message";
import {
  addPendingUploads, clearPendingUploadProgress, newPendingUploadId, pendingUploadPos, pendingUploadsField,
  removePendingUpload, setPendingUploadProgress, uploadPlaceholders,
} from "./upload-placeholder";

// HTTP status of a failed upload. The storage PUT is a plain fetch that throws HttpStatusError, not
// ApiError, so read `status` (or `(<status>)` in the message) to report a 413 the same either way.
function uploadFailureStatus(err: unknown): number | null {
  if (err instanceof ApiError) return err.status;
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === "number") return status;
  if (err instanceof Error) {
    // raw-error-ok: a status parsed out of an uploader's message, never shown
    const m = /\((\d{3})\)/.exec(err.message);
    if (m) return Number(m[1]);
  }
  return null;
}

/**
* Uploads files in order and inserts their references (drop, paste, `/image`, `/file`). Each gets an
* editor-only placeholder that the reference replaces, or that is removed on failure or decline.
* A non-empty selection is removed up front, as with a text paste.
*/
export async function uploadFiles(view: EditorView, upload: ImageUploader, files: File[]): Promise<void> {
  if (files.length === 0) return;
  // Installed on first use, so surfaces that never upload carry nothing.
  if (view.state.field(pendingUploadsField, false) === undefined) {
    view.dispatch({ effects: StateEffect.appendConfig.of(uploadPlaceholders) });
  }
  const sel = view.state.selection.main;
  const at = sel.from;
  const pending = files.map((f) => ({ id: newPendingUploadId(), pos: at, name: f.name, size: f.size }));
  view.dispatch({
    changes: sel.empty ? undefined : { from: sel.from, to: sel.to },
    selection: sel.empty ? undefined : { anchor: at },
    effects: addPendingUploads.of(pending),
  });

  const failures: unknown[] = [];
  let insertedAny = false;
  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    const id = pending[i]!.id;
    let res: { ref: string; alt: string } | null = null;
    try {
      res = await upload(file, (loaded, total) => setPendingUploadProgress(id, loaded, total));
    } catch (err) {
      failures.push(err);
    }
    const pos = pendingUploadPos(view.state, id);
    clearPendingUploadProgress(id);
    // null is a silent decline (e.g. page not resolved yet). A throw is a failure.
    if (!res || pos == null) {
      view.dispatch({ effects: removePendingUpload.of(id) });
      continue;
    }
    // One reference per line. The newline is written only after an earlier success, so none dangles.
    const ref = file.type.startsWith("image/") ? `![${res.alt}](${res.ref})` : `[${res.alt || file.name}](${res.ref})`;
    const text = (insertedAny ? "\n" : "") + ref;
    // Move the caret only if it is still at the placeholder.
    const cur = view.state.selection.main;
    const caretAtPlaceholder = cur.empty && cur.head === pos;
    view.dispatch({
      changes: { from: pos, insert: text },
      selection: caretAtPlaceholder ? { anchor: pos + text.length } : undefined,
      effects: removePendingUpload.of(id),
      userEvent: "input.paste",
    });
    insertedAny = true;
  }
  if (failures.length === 0) return;
  if (failures.length > 1) {
    notify.error(i18n.t("toast.uploadFailedCount", { count: failures.length }));
    return;
  }
  const err = failures[0];
  // Prefer a server problem code (e.g. storage full), then 413/415, then the generic upload message.
  if (problemCodeKey(err)) return notifyProblem(err, (k) => i18n.t(k), "toast.uploadFailed");
  const status = uploadFailureStatus(err);
  if (status === 413) notify.error(i18n.t("toast.uploadTooLarge"));
  else if (status === 415) notify.error(i18n.t("toast.uploadUnsupportedType"));
  else notifyProblem(err, (k) => i18n.t(k), "toast.uploadFailed");
}

// Drop and paste file upload, editable surface only. The document stores the attachment id, never a
// presigned URL. Drop and paste listen in the capture phase, ahead of CodeMirror.
export function attachFileDrop(view: EditorView, upload: ImageUploader): void {
  const dom = view.dom;

  // Sequential, and each reference lands at its own placeholder.
  const onDragOver = (event: DragEvent) => {
    // preventDefault so file drops fire. Bubble phase on purpose: CodeMirror ignores defaultPrevented
    // events, so cancelling in capture would suppress its drop cursor.
    if (Array.from(event.dataTransfer?.items ?? []).some((i) => i.kind === "file")) {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    }
  };

  const onDrop = (event: DragEvent) => {
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) return; // not a file drop
    event.preventDefault();
    event.stopPropagation(); // keep CodeMirror from also handling this drop

    // Insert where the drop cursor was drawn.
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
    view.dispatch({ selection: { anchor: pos } });
    view.focus();
    // stopPropagation hides the drop from CodeMirror, so send the dragleave that clears its cursor.
    view.contentDOM.dispatchEvent(new DragEvent("dragleave"));
    void uploadFiles(view, upload, files);
  };

  // Text pastes are left to paste-linkify and CodeMirror.
  const onPaste = (event: ClipboardEvent) => {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    void uploadFiles(view, upload, files);
  };

  dom.addEventListener("dragover", onDragOver); // bubble, see onDragOver
  dom.addEventListener("drop", onDrop, true); // capture, ahead of CodeMirror
  dom.addEventListener("paste", onPaste, true);
}

// Older name, kept as an alias.
export const attachImageDrop = attachFileDrop;
