import type { FenceMacro, MacroContext, MacroModalController, HostEphemeralCollab, MacroSource } from "./registry";
import { applyIntrinsicSvgSize } from "./svg-intrinsic-size";
import { asMacroSource } from "./registry";
import { FIGURE_SCROLL_CLASS, markFigure } from "./figure";
import { writeLocalElements, readSceneElements, allElements, reconcile, elementsMap } from "./excalidraw-collab";
import { excalidrawHtmlRender } from "@wikistead/macro-render";
import { macroDisplayName, showPlaceholder } from "./placeholder";
import { renderWhenReady } from "./render-when-ready";
import { trackSize } from "../../ui/loading-block";
// EXCALIDRAW_ASSET_PATH is shared with csp-policy.ts.
import { EXCALIDRAW_ASSET_PATH } from "../../../excalidraw-asset-path";

// ```excalidraw: the body is scene JSON. The preview uses the non-React exportToSvg. The modal
// mounts <Excalidraw> in its own React tree. Both lazy-loaded.

// External JSON, loosely typed.
type Scene = { elements: any[]; appState: any; files: any };

let modP: Promise<typeof import("@excalidraw/excalidraw")> | null = null;
// The stylesheet is required since 0.17. Setting EXCALIDRAW_ASSET_PATH first loads fonts same-origin
// (CSP stays `font-src 'self'`). In dev it 404s and falls back to the CDN.
const loadExcalidraw = () => {
  (window as unknown as { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH ??= EXCALIDRAW_ASSET_PATH;
  if (!modP) {
    modP = Promise.all([import("@excalidraw/excalidraw"), import("@excalidraw/excalidraw/index.css")]).then(([m]) => m);
    modP.catch(() => { modP = null; }); // the next attempt downloads it again
  }
  return modP;
};

let reactP: Promise<{ React: typeof import("react"); createRoot: (typeof import("react-dom/client"))["createRoot"] }> | null = null;
const loadReact = () => {
  if (!reactP) {
    reactP = Promise.all([import("react"), import("react-dom/client")]).then(([React, rd]) => ({ React, createRoot: rd.createRoot }));
    reactP.catch(() => { reactP = null; });
  }
  return reactP;
};

function parseScene(body: string): Scene {
  try {
    const d = JSON.parse(body);
    return { elements: Array.isArray(d.elements) ? d.elements : [], appState: d.appState ?? {}, files: d.files ?? {} };
  } catch {
    return { elements: [], appState: {}, files: {} };
  }
}

// Excalidraw's default strokes (light, dark), stored as absolute values.
const EXCALIDRAW_DEFAULT_STROKES = new Set(["#1e1e1e", "#e3e3e8"]);
const themeDefaultStroke = (dark: boolean) => (dark ? "#e3e3e8" : "#1e1e1e");

// Remap default strokes to the current theme. User-picked colours are kept.
export function themeAdaptStrokes(elements: any[], dark: boolean): any[] {
  const target = themeDefaultStroke(dark);
  return elements.map((e) => {
    const s = typeof e?.strokeColor === "string" ? e.strokeColor.toLowerCase() : null;
    return s && EXCALIDRAW_DEFAULT_STROKES.has(s) && s !== target ? { ...e, strokeColor: target } : e;
  });
}

export const excalidrawMacro: FenceMacro = {
  kind: "fence",
  // Placeholder sentences call it "drawing".
  nameKey: "macro.name.drawing",
  lang: "excalidraw",
  diagram: true, // shared diagram alignment
  // Export is a placeholder (no inline SVG, for security).
  exportFidelity: "degrade",
  summary: () => "Excalidraw drawing",
  slash: { labelKey: "palette.excalidraw", keywords: "diagram draw whiteboard sketch excalidraw", insert: "```excalidraw\n\n```", caret: 14 },
  liveRender(body, ctx) {
    const el = document.createElement("div");
    el.className = "cm-lp-macro cm-lp-excalidraw";
    el.setAttribute("data-testid", "macro-excalidraw");
    const scene = parseScene(body);
    if (!scene.elements.length) {
      el.classList.add("cm-lp-macro-empty");
      showPlaceholder(el, excalidrawMacro, "empty-open");
      return el;
    }
    const dark = ctx.theme === "dark";
    // A child of `el`, so the host's edit button on `el` survives the swap.
    const fig = document.createElement("div");
    fig.className = FIGURE_SCROLL_CLASS;
    el.appendChild(fig);
    const sizeKey = `excalidraw:${body}`;
    renderWhenReady(fig, {
      macro: excalidrawMacro,
      key: sizeKey,
      load: loadExcalidraw,
      draw: async ({ exportToSvg }) => {
        const svg = await exportToSvg({
          // Not exportWithDarkMode: its invert filter would undo the remap.
          elements: themeAdaptStrokes(scene.elements, dark),
          appState: { ...scene.appState, exportBackground: false, theme: ctx.theme, exportWithDarkMode: false },
          files: scene.files,
        } as any);
        fig.removeAttribute("data-wks-placeholder");
        fig.replaceChildren(svg);
        applyIntrinsicSvgSize(svg); // same percentage width as mermaid
        markFigure(el, { name: () => macroDisplayName(excalidrawMacro) });
      },
      invalid: () => {
        el.classList.add("cm-lp-macro-error");
        showPlaceholder(fig, excalidrawMacro, "invalid");
      },
    });
    trackSize(fig, sizeKey);
    return el;
  },
  htmlRender: excalidrawHtmlRender,
  richEditUI: {
    present: "modal",
    collab: true, // host's ephemeral room
    editor: {
      async mount(container: HTMLElement, body: MacroSource, ctx: MacroContext, hostCollab?: HostEphemeralCollab): Promise<MacroModalController> {
        const [{ React, createRoot }, excal] = await Promise.all([loadReact(), loadExcalidraw()]);
        const scene = parseScene(body);
        let current: MacroSource = body; // written back on save
        const root = createRoot(container);
        // Elements sync through the host's ephemeral Y.Map. `applyingRemote` breaks the updateScene →
        // onChange echo. On close the merged scene is flushed to the fence. Without a session it is single-user.
        const doc = hostCollab?.doc;
        // Peer identity and pointer. Null when single-user.
        const awareness = (hostCollab?.awareness ?? null) as {
          clientID: number;
          setLocalStateField(field: string, value: unknown): void;
          getStates(): Map<number, Record<string, any>>;
          on(ev: "change", cb: () => void): void;
          off(ev: "change", cb: () => void): void;
        } | null;
        let api: any = null;
        let applyingRemote = false;
        let unobserve: (() => void) | null = null;
        let unobserveCursors: (() => void) | null = null;

        const onChange = (elements: any, appState: any, files: any) => {
          try {
            current = asMacroSource(excal.serializeAsJSON(elements, appState, files, "local"));
          } catch {
            /* keep the last good serialization */
          }
          if (doc && !applyingRemote) writeLocalElements(doc, elements); // isDeleted included
        };

        // Publish the pointer to the room's awareness. 0.18 passes { pointer, button, pointersMap } directly.
        const onPointerUpdate = (p: { pointer?: { x: number; y: number }; button?: string }) => {
          if (!awareness || !p?.pointer) return;
          try { awareness.setLocalStateField("pointer", { x: p.pointer.x, y: p.pointer.y, button: p.button ?? "up" }); } catch { /* gone */ }
        };

        root.render(
          React.createElement(excal.Excalidraw as any, {
            initialData: { elements: scene.elements, appState: { ...scene.appState, theme: ctx.theme }, files: scene.files, scrollToContent: true },
            onChange,
            theme: ctx.theme,
            ...(doc ? { excalidrawAPI: (a: any) => { api = a; } } : {}),
            ...(awareness ? { onPointerUpdate } : {}),
          }),
        );

        // Mirror the room's awareness into `collaborators`, matching the page caret colours.
        if (awareness) {
          const syncCollaborators = () => {
            if (!api) return;
            const collaborators = new Map<string, unknown>();
            awareness.getStates().forEach((state, clientId) => {
              if (clientId === awareness.clientID) return; // self
              const ptr = state?.["pointer"] as { x: number; y: number; button?: string } | undefined;
              const u = state?.["user"] as { name?: string; color?: string } | undefined;
              if (!ptr) return;
              const color = u?.color ?? "#888";
              collaborators.set(String(clientId), {
                pointer: { x: ptr.x, y: ptr.y, tool: "pointer" }, // 0.18 requires `tool`
                button: ptr.button === "down" ? "down" : "up",
                username: u?.name ?? "",
                color: { background: color, stroke: color }, // same as the yCollab caret
              });
            });
            try { api.updateScene({ collaborators }); } catch { /* excalidraw not ready */ }
          };
          awareness.on("change", syncCollaborators);
          unobserveCursors = () => awareness.off("change", syncCollaborators);
        }

        if (doc) {
          const map = elementsMap(doc);
          const getAll = () => (api?.getSceneElementsIncludingDeleted?.() ?? api?.getSceneElements?.() ?? []);
          const applyRemote = () => {
            if (!api) { requestAnimationFrame(applyRemote); return; }
            applyingRemote = true;
            try { api.updateScene({ elements: reconcile(getAll(), allElements(doc)) as any }); }
            finally { applyingRemote = false; }
          };
          if (map.size === 0) writeLocalElements(doc, scene.elements); // first joiner seeds from the fence
          else applyRemote(); // later joiners adopt
          const obs = () => { if (!applyingRemote) applyRemote(); };
          map.observe(obs);
          unobserve = () => map.unobserve(obs);
        }

        return {
          // Flush the converged scene, without tombstones.
          getBody: () => {
            if (doc && api) {
              try { return asMacroSource(excal.serializeAsJSON(readSceneElements(doc) as any, api.getAppState(), api.getFiles(), "local")); } catch { /* fall through */ }
            }
            return current;
          },
          destroy: () => { unobserve?.(); unobserveCursors?.(); root.unmount(); },
        };
      },
    },
  },
};
