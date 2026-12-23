import { describe, it, expect } from "vitest";
import { MCP_SYNTAX_MANIFEST, renderMcpSyntaxSections } from "@wikistead/macro-render";
import { BUNDLED_EXTENSIONS, macroNamesOf } from "@wikistead/extensions";
import "./index"; // registers every first-party macro
import { registeredFenceLangs, registeredDirectiveNames } from "./index";
import { BUNDLED_WEB_EXTENSIONS } from "../../extensions/bundled";

// The MCP syntax reference (MCP_SYNTAX_MANIFEST) must document exactly the macros the editor
// registers: no undocumented macro and no entry for a removed one.
describe("MCP syntax manifest and macro registry", () => {
  const registered = [...registeredFenceLangs(), ...registeredDirectiveNames()].sort();
  // Core macros are in the core manifest. Each bundled extension documents its own.
  const manifestNames = [...MCP_SYNTAX_MANIFEST.flatMap((e) => e.names), ...BUNDLED_EXTENSIONS.flatMap((b) => macroNamesOf(b.manifest))];

  it("the editor registers exactly the server's bundled extensions, one manifest each", () => {
    expect(BUNDLED_WEB_EXTENSIONS.map((e) => e.manifest.id).sort()).toEqual(BUNDLED_EXTENSIONS.map((b) => b.manifest.id).sort());
    for (const w of BUNDLED_WEB_EXTENSIONS) {
      expect(BUNDLED_EXTENSIONS.filter((b) => b.manifest === w.manifest), w.manifest.id).toHaveLength(1);
    }
  });

  it("every registered macro name is documented by exactly one manifest entry", () => {
    expect([...manifestNames].sort()).toEqual(registered);
  });

  it("every entry carries non-empty documentation and a section", () => {
    for (const e of MCP_SYNTAX_MANIFEST) {
      expect(e.names.length, "an entry must cover at least one name").toBeGreaterThan(0);
      expect(e.syntax.trim().length, `entry [${e.names.join(",")}] has syntax`).toBeGreaterThan(0);
      expect(e.section.trim().length, `entry [${e.names.join(",")}] has a section`).toBeGreaterThan(0);
    }
  });

  it("the rendered sections are deterministic and include every entry verbatim", () => {
    const rendered = renderMcpSyntaxSections();
    expect(renderMcpSyntaxSections()).toBe(rendered); // MCP clients may cache or diff it
    for (const e of MCP_SYNTAX_MANIFEST) {
      expect(rendered, `syntax for [${e.names.join(",")}] is present`).toContain(e.syntax);
    }
  });
});
