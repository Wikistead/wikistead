import i18n from "i18next";
import { notify } from "./toast";

// The only way the app writes to the clipboard. `navigator.clipboard` does not exist on a page served
// over plain http, and a browser may refuse the write, so nothing reports success before it happened.

/** Write through a one-off `copy` event, which works without the Clipboard API. */
function writeViaCopyEvent(plain: string, html?: string): boolean {
  let written = false;
  const onCopy = (e: ClipboardEvent) => {
    if (!e.clipboardData) return;
    e.clipboardData.setData("text/plain", plain);
    if (html) e.clipboardData.setData("text/html", html);
    e.preventDefault();
    e.stopImmediatePropagation(); // an editor's own copy handler must not overwrite this
    written = true;
  };
  document.addEventListener("copy", onCopy, true);
  try {
    document.execCommand("copy");
  } catch { /* reported by the return value */ } finally {
    document.removeEventListener("copy", onCopy, true);
  }
  return written;
}

async function write(plain: string, html?: string): Promise<boolean> {
  const clipboard = navigator.clipboard;
  if (clipboard) {
    try {
      if (html && typeof ClipboardItem !== "undefined" && clipboard.write) {
        await clipboard.write([new ClipboardItem({
          "text/plain": new Blob([plain], { type: "text/plain" }),
          "text/html": new Blob([html], { type: "text/html" }),
        })]);
      } else {
        await clipboard.writeText(plain);
      }
      return true;
    } catch { /* refused: try the copy event */ }
  }
  return writeViaCopyEvent(plain, html);
}

/** Copy text, then toast `success` (omit it to stay quiet) or the failure. Resolves whether it was copied. */
export async function copyText(plain: string, opts: { success?: string; html?: string } = {}): Promise<boolean> {
  const copied = await write(plain, opts.html);
  if (!copied) notify.error(i18n.t("toast.copyFailed"));
  else if (opts.success) notify.success(opts.success);
  return copied;
}
