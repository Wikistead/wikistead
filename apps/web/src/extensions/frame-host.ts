// The host side of an installed extension's frame. The trust boundary:
//   - `sandbox="allow-scripts"` (opaque origin) on the workspace's separate user-content origin;
//     connect-src is the admin's grant, set by the server's CSP header,
//   - no `window` message listener: the only channel is a MessagePort transferred on first load, and
//     every message goes through parseFrameMessage;
//   - a second `load` means the frame navigated itself, so it is closed;
//   - nothing from the frame is inserted as HTML. The host takes only a clamped height, an https URL
//     to open in a new tab, and an importer's Markdown (through the normal import path);
//   - at most FRAME_BUDGET frames are live.
// The host fetches the code and sends it over the port. The shell URL carries only the install id.
import {
  MAX_FRAME_HEIGHT,
  MAX_FRAME_MESSAGE_BYTES,
  RPC_ERRORS,
  parseFrameMessage,
  parseImportResult,
  type ImportedPage,
  rpcError,
  rpcResult,
  type FrameMessage,
} from "@wikistead/extensions";

export const FRAME_BUDGET = 20;

/** The shell URL for an install on the workspace's user-content origin (the server serves it there only). */
export function frameUrlFor(frameOrigin: string, installId: string): string {
  return `${frameOrigin.replace(/\/+$/, "")}/ext-frame/v1/${encodeURIComponent(installId)}`;
}
export const EXTENSION_FRAME_SANDBOX = "allow-scripts";

export interface FrameHandlers {
  /** The frame's content height in CSS px, already clamped to 0..MAX_FRAME_HEIGHT. */
  onHeight?(height: number): void;
  /** The frame asked to stop (`wks/exit`) or failed. */
  onExit?(reason: string | null): void;
  /** Importer mode only: the checked pages, for the host to write through the space's import path. */
  onImportResult?(pages: ImportedPage[]): void;
  /** Importer mode only: the payload was refused whole (the reason is for logs, never rendered as HTML). */
  onImportRefused?(reason: string): void;
}

export interface FrameSpec {
  frameUrl: string;
  code: () => Promise<string>;
  mode: "view" | "import";
  source?: string;
  theme?: unknown;
  file?: { name: string; type: string; bytes: ArrayBuffer };
  /** Importer mode: the importer's declared byte limit (already capped by the host's import limit). */
  importMaxBytes?: number;
}

export interface MountedFrame {
  readonly iframe: HTMLIFrameElement;
  destroy(): void;
}

// The budget is the set of mounted frames. Frames whose element left the document are released on the
// next request, so a host that never calls destroy cannot leak it.
const live = new Set<MountedFrame>();

function sweep(): void {
  for (const f of live) if (!f.iframe.isConnected) f.destroy();
}

export function liveFrameCount(): number {
  sweep();
  return live.size;
}

/** Test hook: forget every frame (between tests). */
export function resetFrameBudget(): void {
  for (const f of [...live]) f.destroy();
}

/**
 * Mount a frame into `container`. Returns null when the budget is spent, and the caller shows the source.
 * A `frameUrl` that is not http(s) is refused before an element is created.
 */
export function mountExtensionFrame(container: HTMLElement, spec: FrameSpec, h: FrameHandlers = {}): MountedFrame | null {
  sweep();
  if (live.size >= FRAME_BUDGET) return null;
  let url: URL;
  try {
    url = new URL(spec.frameUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", EXTENSION_FRAME_SANDBOX);
  iframe.setAttribute("referrerpolicy", "no-referrer");
  iframe.setAttribute("loading", "lazy");
  iframe.setAttribute("aria-label", "extension");
  iframe.className = "wks-ext-frame";
  iframe.style.border = "0";
  iframe.style.width = "100%";
  iframe.style.height = "0px";
  iframe.style.display = "block";

  let port: MessagePort | null = null;
  let loads = 0;
  let closed = false;

  const mounted: MountedFrame = {
    iframe,
    destroy() {
      if (closed) return;
      closed = true;
      live.delete(mounted);
      port?.close();
      port = null;
      iframe.removeEventListener("load", onLoad);
      iframe.remove();
    },
  };

  const fail = (reason: string) => {
    mounted.destroy();
    h.onExit?.(reason);
  };

  function reply(m: unknown): void {
    port?.postMessage(m);
  }

  function onMessage(ev: MessageEvent): void {
    if (closed) return;
    // An importer's result carries whole pages (attachments as base64), so its messages get a cap sized
    // from its own byte limit. Every other frame keeps the 1 MB message cap.
    const cap = spec.mode === "import" && spec.importMaxBytes
      ? Math.ceil((spec.importMaxBytes * 4) / 3) + MAX_FRAME_MESSAGE_BYTES
      : MAX_FRAME_MESSAGE_BYTES;
    const msg: FrameMessage = parseFrameMessage(ev.data, cap);
    switch (msg.kind) {
      case "invalid":
        if (msg.id !== null) reply(rpcError(msg.id, msg.code, msg.reason));
        return;
      case "response":
        return; // the host sends no requests
      case "notification":
      case "request": {
        const id = msg.kind === "request" ? msg.id : null;
        const ok = (r: unknown) => { if (id !== null) reply(rpcResult(id, r)); };
        const refuse = (why: string) => { if (id !== null) reply(rpcError(id, RPC_ERRORS.refused, why)); };
        switch (msg.method) {
          case "ui/initialize":
            return ok({ apiVersion: 1, mode: spec.mode });
          case "ui/notifications/size-changed": {
            const height = Math.max(0, Math.min(MAX_FRAME_HEIGHT, Math.ceil(Number(msg.params.height))));
            iframe.style.height = `${height}px`;
            h.onHeight?.(height);
            return;
          }
          case "ui/open-link": {
            // parseFrameMessage already required https. The host opens it, detached from this page.
            window.open(String(msg.params.url), "_blank", "noopener,noreferrer");
            return ok(null);
          }
          case "wks/source.get":
            return spec.mode === "view" ? ok({ source: spec.source ?? "" }) : refuse("no source in this mode");
          case "wks/source.replace":
            // Frames render only and do not edit the page.
            return refuse("editing from a frame is not available");
          case "wks/data.call":
            // The kb.* data capabilities are not offered: no data is served to a frame.
            return refuse("data access is not available");
          case "wks/import.result": {
            if (spec.mode !== "import") return refuse("not an importer");
            const verdict = parseImportResult(msg.params, { maxBytes: spec.importMaxBytes ?? 0 });
            if (!verdict.ok) {
              h.onImportRefused?.(verdict.reason);
              return refuse(verdict.reason);
            }
            ok(null);
            h.onImportResult?.(verdict.pages);
            return;
          }
          case "wks/exit": {
            ok(null);
            const reason = typeof msg.params.error === "string" ? "extension failed" : null;
            mounted.destroy();
            h.onExit?.(reason);
            return;
          }
          default:
            return refuse("unknown method");
        }
      }
    }
  }

  async function onLoad(): Promise<void> {
    loads += 1;
    if (loads > 1) {
      // The frame navigated itself (or was navigated): whatever loaded now is not the shell we armed.
      fail("frame navigated");
      return;
    }
    const win = iframe.contentWindow;
    if (!win) return fail("no frame window");
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = onMessage;
    // The sandboxed origin is "null", so no target origin can name it. The port goes to this iframe's
    // window once, before any extension code has run.
    win.postMessage({ type: "wks-port" }, "*", [channel.port2]);
    let code: string;
    try {
      code = await spec.code();
    } catch {
      return fail("extension unavailable");
    }
    if (closed) return;
    const transfer: Transferable[] = [];
    const file = spec.file ? { name: spec.file.name, type: spec.file.type, bytes: spec.file.bytes } : undefined;
    if (file) transfer.push(file.bytes);
    port.postMessage({ jsonrpc: "2.0", method: "wks/init", params: { code, mode: spec.mode, source: spec.source ?? "", theme: spec.theme ?? null, file } }, transfer);
  }

  iframe.addEventListener("load", onLoad);
  iframe.src = url.href;
  live.add(mounted);
  container.appendChild(iframe);
  return mounted;
}
