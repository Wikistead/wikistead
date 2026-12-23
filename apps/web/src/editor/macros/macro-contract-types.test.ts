// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import type { DirectiveMacro, MacroContext, InnerEditHost, MacroSource } from "./registry";
import { asMacroSource } from "./registry";
import { unsafeHtml } from "./safe-html";

// Compile-time checks that run when tsc type-checks this file.
// MacroSource is a nominal brand: a plain string must go through asMacroSource.
// @ts-expect-error: a raw string is not assignable to MacroSource.
const _rawNotSource: MacroSource = "plain string";
const _branded: MacroSource = asMacroSource("branded");
const _sourceIsString: string = _branded; // MacroSource extends string

// The macro context and InnerEditHost must not grow: macros never get the editor view, Yjs or
// session. Adding a key fails these Exact<> checks.
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const _ctxKeysExact: Exact<keyof MacroContext, "theme" | "capabilities" | "renderMarkdown" | "instanceKey" | "hostSlot"> = true;
const _hostKeysExact: Exact<keyof InnerEditHost, "theme" | "getSource" | "replaceSource" | "exit" | "beginTextEdit"> = true;
const _noView: Exact<Extract<keyof MacroContext, "view" | "state" | "doc" | "ydoc" | "session">, never> = true;
const _hostNoView: Exact<Extract<keyof InnerEditHost, "view" | "state" | "dispatch" | "ydoc">, never> = true;

// DirectiveMacro is a union: a directive is either a container or a block, never both.

const div = () => document.createElement("div");

// Container directive: containerClass, optional icon/collapsible.
const container: DirectiveMacro = {
  kind: "directive", name: "vc", exportFidelity: "preserve", htmlRender: () => unsafeHtml(""),
  containerClass: "cm-lp-callout", icon: "info", collapsible: true,
};

// Block directive: liveRender, optional revealOnCursor.
const block: DirectiveMacro = {
  kind: "directive", name: "vb", exportFidelity: "preserve", htmlRender: () => unsafeHtml(""),
  liveRender: div, revealOnCursor: true,
};

// @ts-expect-error: containerClass and liveRender together.
const both: DirectiveMacro = {
  kind: "directive", name: "xb", exportFidelity: "preserve", htmlRender: () => unsafeHtml(""),
  containerClass: "x", liveRender: div,
};

// @ts-expect-error: icon is container-only.
const blockWithIcon: DirectiveMacro = {
  kind: "directive", name: "xi", exportFidelity: "preserve", htmlRender: () => unsafeHtml(""),
  liveRender: div, icon: "info",
};

// @ts-expect-error: revealOnCursor is block-only.
const containerWithReveal: DirectiveMacro = {
  kind: "directive", name: "xr", exportFidelity: "preserve", htmlRender: () => unsafeHtml(""),
  containerClass: "x", revealOnCursor: true,
};

describe("DirectiveMacro discriminated union", () => {
  it("accepts container and block shapes and rejects mixed ones", () => {
    // References the bindings. The real checks are the type annotations above.
    expect([container, block, both, blockWithIcon, containerWithReveal].every((m) => m.kind === "directive")).toBe(true);
  });
  it("keeps MacroContext and InnerEditHost to their fixed keys", () => {
    expect([_ctxKeysExact, _hostKeysExact, _noView, _hostNoView].every((v) => v === true)).toBe(true);
  });
  it("brands MacroSource while keeping it a string", () => {
    expect([_rawNotSource, _branded, _sourceIsString].every((v) => typeof v === "string")).toBe(true);
  });
});
