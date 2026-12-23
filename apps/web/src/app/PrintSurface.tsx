import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { DiagramHostSeam } from "../editor/macros/md-render";

// A print-only static copy of the page. Reading surfaces use CodeMirror, which virtualises its viewport,
// so printing it directly would print one screenful. This portal renders the full published Markdown with
// the shared sanitised renderer, and print.css shows only this when printing.
//
// The app's print action builds an export document, and this portal covers the browser's own
// File > Print, which cannot be intercepted. It reads only the published Markdown, never collab state.
export function PrintSurface({ md, title, diagram }: {
  md: string | null;
  title: string;
  diagram?: DiagramHostSeam | null;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    const host = bodyRef.current;
    if (!host) return;
    host.replaceChildren();
    if (md == null || md.trim() === "") return;
    // Lazy-loaded. The reading route already loads this bundle.
    void import("../editor/macros/md-render").then(async ({ renderMarkdownToDom, withDiagramHost, withEmbedHost }) => {
      const { withMacroTheme } = await import("../editor/macros/theme");
      if (cancelled || !bodyRef.current) return;
      const { buildEmbedElement } = await import("../editor/macros/embed");
      if (cancelled || !bodyRef.current) return;
      // On paper an external embed is always a link: an empty allowlist makes the builder degrade.
      const embed = { build: (url: string) => buildEmbedElement(url, []) };
      // Live macro rendering, so diagrams print as figures. They render asynchronously well before printing.
      // Rendered in the light theme, since diagrams bake their colors in and paper is light.
      withMacroTheme("light", () => withDiagramHost(diagram ?? null, () => withEmbedHost(embed, () => {
        bodyRef.current!.replaceChildren(renderMarkdownToDom(md));
      })));
      // Open every <details>, or only the summary would print.
      bodyRef.current.querySelectorAll("details:not([open])").forEach((d) => d.setAttribute("open", ""));
    });
    return () => { cancelled = true; };
  }, [md, diagram]);

  return createPortal(
    // print.css shows only `data-print-root` when printing and hides it on screen.
    <div data-print-root className="wks-prose" aria-hidden>
      {title ? <h1 data-testid="print-title" style={{ margin: "0 0 0.6em", fontSize: "1.8em", fontWeight: 700 }}>{title}</h1> : null}
      <div ref={bodyRef} data-testid="print-body" />
    </div>,
    document.body,
  );
}
