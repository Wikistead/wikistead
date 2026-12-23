// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import "./index"; // registers the first-party macros
import { columnsMacro, tabsMacro } from "./layout-directives";
import { dispatchMacroRender } from "./md-render";

// The shipped containers declare no capabilities and rely on the default set including
// `render-markdown`, which tags nested macros with `data-mac-pos` for hit-testing.
const tagged = (el: HTMLElement) => el.querySelector("[data-mac-pos]");

describe("first-party containers tag nested macros", () => {
  it("columns tags a nested macro with its absolute position", () => {
    const body = ":::column\n:::note\nhi\n:::\n:::";
    const el = dispatchMacroRender(columnsMacro as never, body, { theme: {} as never, baseOffset: 100 })!;
    const t = tagged(el);
    expect(t, "a nested macro inside a real :::columns is hit-testable").toBeTruthy();
    expect(Number(t!.getAttribute("data-mac-pos")), "anchor is offset by baseOffset").toBeGreaterThan(100);
  });

  it("tabs tags a nested macro", () => {
    const body = ":::tab[One]\n:::note\nhi\n:::\n:::";
    const el = dispatchMacroRender(tabsMacro as never, body, { theme: {} as never, baseOffset: 200 })!;
    expect(tagged(el), "a nested macro inside a real :::tabs is hit-testable").toBeTruthy();
  });

  it("gives an undeclared macro the full brokered vocabulary", () => {
    let caps: string[] = [];
    dispatchMacroRender(
      { liveRender: (_b: never, ctx: { capabilities?: string[] }) => { caps = [...(ctx.capabilities ?? [])]; return document.createElement("div"); } } as never,
      "x", { theme: {} as never },
    );
    expect(caps.sort()).toEqual(["design-tokens", "host-embed", "host-list", "render-markdown", "theme"]);
  });
});
