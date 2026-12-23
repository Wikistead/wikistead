// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { registerMacro } from "./registry";
import { ALLOWED_CAPABILITIES } from "./macro-registry";
import { html } from "./safe-html";

// Macro capabilities are enforced at registration, keeping the host API narrow.
const base = (over: Record<string, unknown> = {}) => ({
  kind: "fence" as const,
  lang: `capenf${Math.random().toString(36).slice(2, 8)}`,
  exportFidelity: "degrade" as const,
  htmlRender: () => html`<p>x</p>`,
  liveRender: () => document.createElement("div"),
  summary: () => "x",
  ...over,
});

describe("macro capability enforcement", () => {
  it("lists exactly the capabilities the host provides", () => {
    expect([...ALLOWED_CAPABILITIES].sort()).toEqual(
      ["design-tokens", "host-list", "render-markdown", "theme"],
    );
    // Capabilities with no host implementation are not listed.
    expect(ALLOWED_CAPABILITIES.has("net.fetch"), "net.fetch is not provided by the host").toBe(false);
    expect(ALLOWED_CAPABILITIES.has("storage.local")).toBe(false);
  });

  it("refuses a macro that asks for an unknown capability", () => {
    expect(() => registerMacro(base({ capabilities: ["net.fetch"] }) as never))
      .toThrow(/not brokered by the host/);
    expect(() => registerMacro(base({ capabilities: ["fs.write"] }) as never))
      .toThrow(/not brokered by the host/);
  });

  it("accepts a known capability", () => {
    expect(() => registerMacro(base({ capabilities: ["theme", "render-markdown"] }) as never)).not.toThrow();
  });

  it("accepts a macro with no capabilities", () => {
    expect(() => registerMacro(base() as never)).not.toThrow();
  });

  it("refuses `preserve` fidelity for a host-resolved list", () => {
    // Its content depends on the workspace at read time, so it cannot survive export.
    expect(() => registerMacro(base({ capabilities: ["host-list"], exportFidelity: "preserve" }) as never))
      .toThrow(/must set exportFidelity/);
    expect(() => registerMacro(base({ capabilities: ["host-list"], exportFidelity: "degrade" }) as never)).not.toThrow();
  });

  it("refuses a malformed capabilities field", () => {
    expect(() => registerMacro(base({ capabilities: "theme" }) as never)).toThrow(/must be an array/);
    expect(() => registerMacro(base({ capabilities: [42] }) as never)).toThrow(/not brokered by the host/);
  });
});
