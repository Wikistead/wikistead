// pdf.js renderer for the attachment viewer. The iframe is `sandbox="allow-scripts"` without
// `allow-same-origin`, so a parser bug on an untrusted PDF cannot reach the app's DOM, cookies or
// storage. It only renders page canvases from bytes the parent posts in.
import * as pdfjs from "pdfjs-dist";
// An opaque origin cannot construct a worker from a URL, so the worker source is inlined (`?raw`)
// and loaded from a blob URL.
import workerSource from "pdfjs-dist/build/pdf.worker.min.mjs?raw";

// pdf.js v6.1.200 calls the TC39 upsert methods (getOrInsert / getOrInsertComputed), which Chromium
// does not ship yet. Polyfill them here and in the worker, which is a separate realm.
const UPSERT_POLYFILL = `(function(){for(var C of [Map,WeakMap]){var p=C.prototype;
if(!p.getOrInsert){p.getOrInsert=function(k,d){if(this.has(k))return this.get(k);this.set(k,d);return d;};}
if(!p.getOrInsertComputed){p.getOrInsertComputed=function(k,f){if(this.has(k))return this.get(k);var v=f(k);this.set(k,v);return v;};}}})();`;
new Function(UPSERT_POLYFILL)();

const workerBlobUrl = URL.createObjectURL(new Blob([UPSERT_POLYFILL + "\n" + workerSource], { type: "text/javascript" }));
pdfjs.GlobalWorkerOptions.workerSrc = workerBlobUrl;

const msg = document.getElementById("msg")!;
const pages = document.getElementById("pages")!;

async function render(data: ArrayBuffer): Promise<void> {
  msg.textContent = ""; // the parent covers the frame with the shared skeleton until "rendered"
  pages.replaceChildren();
  try {
    const doc = await pdfjs.getDocument({ data }).promise;
    msg.style.display = "none";
    const scale = Math.min(2, (window.innerWidth - 24) / 612); // fit width (612pt = US-Letter), cap DPR-ish
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: Math.max(1, scale) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      pages.appendChild(canvas);
      // pdf.js v6 takes the canvas. Passing `canvasContext` as well breaks rendering.
      await page.render({ canvas, viewport }).promise;
    }
    // let the parent size the frame to the content
    try { window.parent?.postMessage({ type: "pdf-frame:rendered", pages: doc.numPages, height: pages.scrollHeight }, "*"); } catch { /* parent gone */ }
  } catch {
    msg.style.display = "";
    msg.textContent = "Could not display this PDF.";
    try { window.parent?.postMessage({ type: "pdf-frame:failed" }, "*"); } catch { /* parent gone */ }
  }
}

// Accept bytes only from the parent window. Our origin is opaque, so the check is on event.source.
window.addEventListener("message", (e: MessageEvent) => {
  if (e.source !== window.parent) return;
  const data = (e.data as { type?: string; bytes?: ArrayBuffer } | ArrayBuffer);
  const bytes = data instanceof ArrayBuffer ? data : data?.bytes;
  if (bytes instanceof ArrayBuffer) void render(bytes);
});

// Tell the parent we're ready to receive the bytes (the parent waits for this before posting).
try { window.parent?.postMessage({ type: "pdf-frame:ready" }, "*"); } catch { /* no parent */ }
