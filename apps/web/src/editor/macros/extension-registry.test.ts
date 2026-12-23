// @vitest-environment happy-dom
// Editor half of extension switching: a bundled extension registers through its manifest, and when the
// workspace switches it off its macros render as a placeholder with the source intact, leave the `/`
// palette, and export the source unchanged.
import { afterEach, describe, expect, it } from "vitest";
import { MERMAID_EXTENSION_ID, mermaidManifest, type ExtensionManifest } from "@wikistead/extensions";
import "./index";
import {
  findFenceMacro,
  isDiagramFence,
  registerExtension,
  registeredFenceLangs,
  registeredMacros,
  setDisabledExtensions,
  type FenceMacro,
} from "./registry";
import { mermaidMacro } from "../../extensions/bundled/mermaid/mermaid";
import { PLACEHOLDER_ATTR } from "./placeholder";
import { html } from "@wikistead/macro-render";

afterEach(() => setDisabledExtensions([]));

const SOURCE = "graph TD;\n  A-->B\n  <img src=x onerror=alert(1)>";

describe("bundled extension registration", () => {
  it("mermaid is registered from its manifest and owned by its extension", () => {
    expect(registeredFenceLangs()).toContain("mermaid");
    expect(findFenceMacro("mermaid")).toBe(mermaidMacro);
    expect(isDiagramFence("mermaid")).toBe(true);
  });

  const fake = (over: Partial<FenceMacro> = {}): FenceMacro => ({
    kind: "fence", lang: "fakechart", exportFidelity: "preserve", capabilities: ["theme"],
    liveRender: () => document.createElement("div"), htmlRender: (b) => html`<pre>${b}</pre>`, summary: () => "x", ...over,
  });
  const manifest = (names: string[], capabilities: string[] = ["theme"]): ExtensionManifest => ({
    ...mermaidManifest, id: "com.wikistead.fakechart", capabilities: capabilities as ExtensionManifest["capabilities"],
    contributes: { macros: [{ ...mermaidManifest.contributes.macros![0]!, names }] },
  });

  it("refuses macros that do not match the manifest's names", () => {
    expect(() => registerExtension({ manifest: manifest(["other"]), macros: [fake()] })).toThrow(/do not match its manifest/);
  });

  it("refuses a macro without explicit capabilities, or with one its manifest does not list", () => {
    expect(() => registerExtension({ manifest: manifest(["fakechart"]), macros: [fake({ capabilities: undefined })] })).toThrow(/explicitly/);
    expect(() => registerExtension({ manifest: manifest(["fakechart"]), macros: [fake({ capabilities: ["theme", "render-markdown"] })] })).toThrow(/does not list/);
    expect(findFenceMacro("fakechart")).toBeUndefined();
  });
});

describe("switching a bundled extension off", () => {
  it("renders a named placeholder with the source as plain text, never as markup", () => {
    setDisabledExtensions([MERMAID_EXTENSION_ID]);
    const m = findFenceMacro("mermaid")!;
    expect(m).not.toBe(mermaidMacro);
    const el = m.liveRender(SOURCE, { theme: "light" });
    expect(el.querySelector(`[${PLACEHOLDER_ATTR}="disabled"]`)?.textContent).toContain("Mermaid");
    expect(el.querySelector("pre")?.textContent).toBe(SOURCE);
    expect(el.querySelector("img")).toBeNull();
    expect(m.editUI).toBeUndefined();
    expect(isDiagramFence("mermaid")).toBe(false);
  });

  it("drops it from the `/` palette, and brings it back when switched on", () => {
    setDisabledExtensions([MERMAID_EXTENSION_ID]);
    expect(registeredMacros().some((x) => x.kind === "fence" && x.lang === "mermaid" && x.slash)).toBe(false);
    setDisabledExtensions([]);
    expect(findFenceMacro("mermaid")).toBe(mermaidMacro);
    expect(registeredMacros().some((x) => x.kind === "fence" && x.lang === "mermaid" && x.slash)).toBe(true);
  });

  it("exports the source unchanged (preserve), with the escaped source as HTML", () => {
    setDisabledExtensions([MERMAID_EXTENSION_ID]);
    const m = findFenceMacro("mermaid")!;
    expect(m.exportFidelity).toBe("preserve");
    const out = m.htmlRender(SOURCE).value;
    expect(out).toBe(`<pre><code>${SOURCE.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</code></pre>`);
  });
});
