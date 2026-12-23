import { describe, it, expect } from "vitest";
import { builtinDirectiveDescriptors, builtinFenceDescriptors } from "@wikistead/macro-render";
import { activeExtensions, EMPTY_STATE, workspaceHtmlRegistry } from "@wikistead/extensions";
import "./index"; // registers every first-party macro
import { registeredMacros } from "./registry";

// The editor's macro registry and the server's export descriptors must cover the same macros and agree
// on `exportFidelity`. The export's "simplified" badge comes from the server side.

// Dynamic lists are resolved to static Markdown before the server renderer sees them, so they have no
// server descriptor.
const RESOLVED_BEFORE_RENDER = new Set(["tagged", "children"]);

// The server's registry is the core table plus the workspace's active extensions (all bundled
// extensions are on in the default state), read from their manifests.
const serverRegistry = workspaceHtmlRegistry(activeExtensions(EMPTY_STATE));
const bundledServerNames = activeExtensions(EMPTY_STATE).flatMap((a) => (a.manifest.contributes.macros ?? []).flatMap((m) => m.names));
const serverDescriptor = (m: { kind: string; lang?: string; name?: string }) =>
  m.kind === "fence" ? serverRegistry.fence(m.lang!) : serverRegistry.directive(m.name!);

const nameOf = (m: { kind: string; lang?: string; name?: string }) => (m.kind === "fence" ? m.lang! : m.name!);

describe("the editor and server macro registries agree on export fidelity", () => {
  it("the server dispatches nothing the editor does not register", () => {
    const registered = new Set(registeredMacros().map((m) => (m.kind === "fence" ? m.lang! : m.name!)));
    const serverNames = [...Object.keys(builtinFenceDescriptors), ...Object.keys(builtinDirectiveDescriptors), ...bundledServerNames];
    // `column`/`tab` are item syntax inside columns/tabs and do not count as macros.
    const itemNames = new Set(["column", "tab"]);
    const orphans = serverNames.filter((n) => !registered.has(n) && !itemNames.has(n));
    expect(orphans).toEqual([]);
  });

  it("every registered macro can be rendered server-side (or is resolved before render)", () => {
    const missing = registeredMacros()
      .filter((m) => !RESOLVED_BEFORE_RENDER.has(nameOf(m)))
      .filter((m) => serverDescriptor(m) === undefined)
      .map(nameOf);
    expect(missing).toEqual([]);
  });

  it("declares the same fidelity on both sides", () => {
    const drift = registeredMacros()
      .map((m) => ({ name: nameOf(m), editor: m.exportFidelity, server: serverDescriptor(m)?.exportFidelity }))
      .filter((r) => r.server !== undefined && r.server !== r.editor);
    expect(drift).toEqual([]);
  });

  it("marks the diagram macros as degrade, since the server cannot render them", () => {
    expect(serverRegistry.fence("mermaid")?.exportFidelity).toBe("degrade");
    expect(builtinFenceDescriptors.excalidraw?.exportFidelity).toBe("degrade");
    expect(builtinFenceDescriptors.plantuml?.exportFidelity).toBe("degrade");
  });
});
