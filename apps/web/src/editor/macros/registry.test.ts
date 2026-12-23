import { describe, it, expect } from "vitest";
import { Text } from "@codemirror/state";
// Importing ./index registers the first-party macros.
import { findFenceMacro, findDirectiveMacro, registeredFenceLangs, registeredDirectiveNames } from "./index";
import { registerMacro, editModeOf, hasEditUI, type EditUI } from "./registry";
import { mermaidMacro } from "../../extensions/bundled/mermaid/mermaid";
import { plantumlMacro } from "./plantuml";
import { noteCalloutMacro } from "./callout";
import { fenceLang, fenceBody } from "./fence";

// editModeOf and hasEditUI read the editUI contract, falling back to the legacy richEditUI.
describe("editUI unification", () => {
  const noopEditUI = (present: "inline" | "modal"): EditUI => ({ present, mount: () => ({ destroy() {} }) });

  it("gives editUI.present precedence over the legacy richEditUI in editModeOf", () => {
    // editUI wins even when a legacy modal richEditUI would otherwise say "modal"
    expect(editModeOf({ editUI: noopEditUI("inline"), richEditUI: { present: "modal", editor: {} as never } })).toBe("inline");
    expect(editModeOf({ editUI: noopEditUI("modal") })).toBe("modal");
  });

  it("falls back to richEditUI and then inline in editModeOf (editMode folded into editUI)", () => {
    expect(editModeOf({ richEditUI: { present: "modal", editor: {} as never } })).toBe("modal");
    expect(editModeOf({ richEditUI: { present: "inline", editor: {} as never } })).toBe("inline");
    expect(editModeOf({})).toBe("inline");
  });

  it("is true from hasEditUI for the unified editUI or the legacy richEditUI only", () => {
    expect(hasEditUI({ editUI: noopEditUI("inline") })).toBe(true);
    expect(hasEditUI({ richEditUI: { present: "inline", editor: {} as never } })).toBe(true);
    expect(hasEditUI({})).toBe(false); // a plain macro (no rich edit) gets no edit button
  });
});

describe("macro registry", () => {
  it("registers the first-party mermaid fence macro", () => {
    const m = findFenceMacro("mermaid");
    expect(m).toBeDefined();
    expect(m!.kind).toBe("fence");
    // Degrade: the source round-trips, but the export does not draw the diagram.
    expect(m!.exportFidelity).toBe("degrade");
    expect(registeredFenceLangs()).toContain("mermaid");
  });

  it("looks up case-insensitively and misses unknown langs", () => {
    expect(findFenceMacro("MERMAID")).toBe(findFenceMacro("mermaid"));
    expect(findFenceMacro("nope")).toBeUndefined();
  });

  it("rejects a duplicate fence-language registration", () => {
    expect(() => registerMacro(mermaidMacro)).toThrow(/duplicate/);
  });

  it("mermaid htmlRender escapes its body (XSS-safe static export)", () => {
    const html = mermaidMacro.htmlRender("<script>alert(1)</script>").toString();
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("mermaid summary is a one-line label", () => {
    expect(mermaidMacro.summary("graph TD; A-->B;")).toBe("Mermaid diagram");
  });

  it("registers the plantuml fence macro as degrade-to-source", () => {
    const m = findFenceMacro("plantuml");
    expect(m).toBeDefined();
    expect(m!.kind).toBe("fence");
    expect(m!.exportFidelity).toBe("degrade"); // no bundled renderer
    expect(registeredFenceLangs()).toContain("plantuml");
  });

  it("plantuml htmlRender escapes its body (XSS-safe static export)", () => {
    const html = plantumlMacro.htmlRender("<script>alert(1)</script>").toString();
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("registers the first-party callout directive macros (typed)", () => {
    const m = findDirectiveMacro("warning");
    expect(m).toBeDefined();
    expect(m!.kind).toBe("directive");
    expect(m!.containerClass).toBe("cm-lp-callout cm-lp-callout-warning");
    expect(m!.icon).toBe("triangle-alert"); // Lucide icon name (rendered as a mask-image)
    expect(findDirectiveMacro("note")!.icon).toBe("pencil"); // note carries an icon too
    expect(m!.exportFidelity).toBe("preserve"); // ::: stays plain text → round-trips
    expect(registeredDirectiveNames()).toContain("warning");
    expect(findDirectiveMacro("WARNING")).toBe(m); // case-insensitive
    expect(findDirectiveMacro("nope")).toBeUndefined();
  });

  it("registers the excalidraw fence macro with a modal richEditUI", () => {
    const m = findFenceMacro("excalidraw");
    expect(m).toBeDefined();
    expect(m!.exportFidelity).toBe("degrade"); // the export emits a placeholder, never the drawing
    expect(m!.richEditUI?.present).toBe("modal"); // mouse edit = modal (React out of CM)
  });

  it("rejects a duplicate directive registration", () => {
    expect(() => registerMacro(noteCalloutMacro)).toThrow(/duplicate/);
  });

  it("registers the typed callout variants", () => {
    for (const t of ["note", "info", "tip", "warning", "danger"]) expect(registeredDirectiveNames()).toContain(t);
  });

  it("callout htmlRender escapes its body (XSS-safe wrapper)", () => {
    expect(noteCalloutMacro.htmlRender("<img src=x onerror=1>").toString()).not.toContain("<img");
  });

  // :::tagged and :::children are resolved by the host, so their export degrades and htmlRender is
  // empty. Host behaviour is covered by e2e tests.
  it("registers :::tagged and :::children as degrade with empty htmlRender stubs", () => {
    for (const name of ["tagged", "children"] as const) {
      const m = findDirectiveMacro(name);
      expect(m).toBeTruthy();
      expect(m!.exportFidelity).toBe("degrade");
      expect(m!.revealOnCursor).toBe(true);
      expect(registeredDirectiveNames()).toContain(name);
      expect(m!.htmlRender && m!.htmlRender("").toString()).toBe("");
    }
    expect(findDirectiveMacro("query")).toBeUndefined();
    expect(findDirectiveMacro("backlinks")).toBeUndefined();
  });
});

// Runtime validation for registrations that bypass the types (JS callers, untrusted descriptors).
// Each malformed shape throws a descriptive error at register time. Inputs are cast through `any`.
describe("registerMacro runtime validation", () => {
  const base = { exportFidelity: "preserve", htmlRender: () => "" };
  it("rejects an invalid directive name (spaces/colons/empty never match the parser)", () => {
    expect(() => registerMacro({ kind: "directive", name: "has space", containerClass: "x", ...base } as any)).toThrow(/invalid directive macro name/);
    expect(() => registerMacro({ kind: "directive", name: "", containerClass: "x", ...base } as any)).toThrow(/invalid directive macro name/);
  });
  it("rejects an invalid fence lang", () => {
    expect(() => registerMacro({ kind: "fence", lang: "c++ x", liveRender: () => document.createElement("div"), summary: () => "", ...base } as any)).toThrow(/invalid fence macro lang/);
  });
  it("rejects a directive that declares both containerClass and liveRender", () => {
    expect(() => registerMacro({ kind: "directive", name: "bothmodes", containerClass: "x", liveRender: () => document.createElement("div"), ...base } as any)).toThrow(/both containerClass and liveRender/);
  });
  it("rejects a directive that declares neither render mode", () => {
    expect(() => registerMacro({ kind: "directive", name: "nomode", ...base } as any)).toThrow(/neither containerClass nor liveRender/);
  });
  it("rejects a bad exportFidelity", () => {
    expect(() => registerMacro({ kind: "directive", name: "badfidelity", containerClass: "x", htmlRender: () => "", exportFidelity: "lossy" } as any)).toThrow(/exportFidelity/);
  });
  it("rejects a fence macro missing summary / liveRender", () => {
    expect(() => registerMacro({ kind: "fence", lang: "nosummary", liveRender: () => document.createElement("div"), ...base } as any)).toThrow(/must define summary/);
    expect(() => registerMacro({ kind: "fence", lang: "norender", summary: () => "", ...base } as any)).toThrow(/must define liveRender/);
  });
  it("rejects a richEditUI with a bad present / missing editor.mount", () => {
    expect(() => registerMacro({ kind: "directive", name: "badrich", containerClass: "x", ...base, richEditUI: { present: "popup", editor: {} } } as any)).toThrow(/richEditUI\.present/);
    expect(() => registerMacro({ kind: "directive", name: "badrich2", containerClass: "x", ...base, richEditUI: { present: "modal", editor: {} } } as any)).toThrow(/richEditUI\.editor/);
  });
  it("rejects an unknown kind", () => {
    expect(() => registerMacro({ kind: "widget", name: "x", ...base } as any)).toThrow(/kind must be/);
  });
});

describe("fence parsing", () => {
  it("reads the info string (lang) from the opening fence", () => {
    expect(fenceLang("```mermaid")).toBe("mermaid");
    expect(fenceLang("   ~~~ js")).toBe("js");
    expect(fenceLang("```")).toBeNull(); // no lang
    expect(fenceLang("not a fence")).toBeNull();
  });

  it("extracts the body between the fences, excluding fence lines", () => {
    const doc = Text.of(["```mermaid", "graph TD;", "A-->B;", "```"]);
    expect(fenceBody(doc, 0, doc.length)).toBe("graph TD;\nA-->B;");
  });
});

describe("editModeOf (mouse-edit interaction)", () => {
  it("derives 'modal' from a modal richEditUI (Excalidraw)", () => {
    const ex = findFenceMacro("excalidraw");
    expect(ex).toBeDefined();
    expect(ex!.richEditUI?.present).toBe("modal");
    expect(editModeOf(ex!)).toBe("modal");
  });

  it("derives 'inline' for macros edited in place (mermaid, note callout, table)", () => {
    expect(editModeOf(mermaidMacro)).toBe("inline"); // editUI.present inline
    expect(editModeOf(noteCalloutMacro)).toBe("inline"); // editUI.present inline
    expect(editModeOf(findDirectiveMacro("table")!)).toBe("inline"); // in-editor table ops (richEditUI inline)
  });
});
