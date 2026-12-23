// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import {
  createMacroSdk, declaredCapabilities, intersectCapabilities, effectiveOf,
  withCallerCapabilities, currentCallerCapabilities, DEFAULT_DECLARED,
} from "./macro-sdk";
import { dispatchMacroRender } from "./md-render";
import type { MacroSource, MacroTheme } from "./registry";

// Macro SDK: built fresh and frozen per dispatch, effective capabilities = declared ∩ caller, and the
// caller is carried through nested dispatches. Same realm, so this is a discipline. It is no sandbox.

const theme = { mode: "light" } as unknown as MacroTheme;
const caps = (...c: string[]) => new Set(c);

describe("declares capabilities in the macro SDK", () => {
  it("gives an undeclared macro the default set", () => {
    expect([...declaredCapabilities({})]).toEqual([...DEFAULT_DECLARED]);
    // First-party containers declare nothing and need `render-markdown` to tag nested macros.
    expect([...DEFAULT_DECLARED].sort()).toEqual(["design-tokens", "host-embed", "host-list", "render-markdown", "theme"]); // host-embed: external embeds nested in containers
  });

  it("drops declared capabilities outside the vocabulary", () => {
    // Registration refuses these too. This covers a macro that reached render without registering.
    expect([...declaredCapabilities({ capabilities: ["theme", "net.fetch"] })]).toEqual(["theme"]);
    // A declaring macro gets exactly its list.
    expect([...declaredCapabilities({ capabilities: ["host-list"] })]).toEqual(["host-list"]);
  });
});

describe("makes effective capabilities the intersection of declared and caller", () => {
  it("limits a nested macro to its caller's capabilities", () => {
    const effective = intersectCapabilities(caps("theme", "render-markdown"), caps("theme"));
    expect([...effective]).toEqual(["theme"]);
  });

  it("does not grant what the container itself lacks", () => {
    const effective = intersectCapabilities(caps("host-list"), caps("theme", "render-markdown"));
    expect([...effective]).toEqual([]);
  });

  it("uses the declared set unchanged at the document root", () => {
    expect([...intersectCapabilities(caps("theme", "host-list"), null)].sort()).toEqual(["host-list", "theme"]);
  });
});

describe("shapes the macro SDK object itself", () => {
  it("is frozen, so one render cannot widen what another receives", () => {
    const sdk = createMacroSdk({ declared: caps("theme"), caller: null, theme });
    expect(Object.isFrozen(sdk)).toBe(true);
    expect(Object.isFrozen(sdk.capabilities)).toBe(true);
    // Assignment is ignored in sloppy mode and throws in strict mode.
    try { (sdk as { capabilities: string[] }).capabilities = ["theme", "host-list"]; } catch { /* strict */ }
    expect([...sdk.capabilities]).toEqual(["theme"]);
  });

  it("omits theme when the macro's effective set does not carry it", () => {
    const sdk = createMacroSdk({ declared: caps("host-list"), caller: null, theme });
    expect(sdk.theme).toBeUndefined();
    expect([...sdk.capabilities]).toEqual(["host-list"]);
  });

  it("returns a new object for each dispatch", () => {
    const a = createMacroSdk({ declared: caps("theme"), caller: null, theme });
    const b = createMacroSdk({ declared: caps("theme"), caller: null, theme });
    expect(a).not.toBe(b);
  });
});

describe("assembles the macro SDK at dispatch", () => {
  const macro = (capabilities: string[] | undefined, onRender: (ctx: unknown) => void) => ({
    ...(capabilities ? { capabilities } : {}),
    liveRender: (_b: MacroSource, ctx: unknown) => { onRender(ctx); return document.createElement("div"); },
  });

  it("passes the macro an SDK, not the bare theme object", () => {
    let seen: unknown = null;
    dispatchMacroRender(macro(undefined, (c) => { seen = c; }), "body", { theme });
    expect(Object.isFrozen(seen)).toBe(true);
    expect((seen as { capabilities: string[] }).capabilities).toEqual([...DEFAULT_DECLARED].sort());
    expect((seen as { theme: MacroTheme }).theme).toBe(theme);
  });

  it("intersects with the caller during a nested dispatch", () => {
    let inner: unknown = null;
    const child = macro(["theme", "host-list"], (c) => { inner = c; });
    const parent = {
      capabilities: ["theme"],
      liveRender: (_b: MacroSource) => {
        // Nested dispatch from inside the parent's render.
        dispatchMacroRender(child, "inner", { theme });
        return document.createElement("div");
      },
    };
    dispatchMacroRender(parent, "outer", { theme });
    expect((inner as { capabilities: string[] }).capabilities, "host-list is not the parent's to give").toEqual(["theme"]);
  });

  it("lets an explicit caller override the ambient one", () => {
    let seen: unknown = null;
    dispatchMacroRender(macro(["theme", "host-list"], (c) => { seen = c; }), "b", { theme, caller: caps("theme") });
    expect((seen as { capabilities: string[] }).capabilities).toEqual(["theme"]);
  });

  it("restores the caller after the render, including when the macro throws", () => {
    const boom = { liveRender: () => { throw new Error("macro blew up"); } };
    withCallerCapabilities(caps("theme"), () => {
      expect(dispatchMacroRender(boom, "b", { theme, onThrow: "null" })).toBeNull();
      expect([...(currentCallerCapabilities() ?? [])], "the caller is not left widened").toEqual(["theme"]);
    });
    expect(currentCallerCapabilities()).toBeNull();
  });

  it("reads back the SDK's effective set with effectiveOf", () => {
    const sdk = createMacroSdk({ declared: caps("theme", "render-markdown"), caller: null, theme });
    expect([...effectiveOf(sdk)].sort()).toEqual(["render-markdown", "theme"]);
  });
});

describe("fills the macro SDK host slot", () => {
  const listHost = (items: { id: string; title: string }[] | null) => ({
    fetch: async () => items,
    navigate: () => {},
    emptyLabel: "(nothing here)",
    untitledLabel: "(untitled)",
  });

  it("is offered only to a macro that declared host-list", async () => {
    const { dispatchMacroRender: dispatch } = await import("./md-render");
    let withCap: unknown = null, withoutCap: unknown = null;
    const probe = (sink: (v: unknown) => void) => ({
      liveRender: (_b: MacroSource, ctx: { hostSlot?: unknown }) => { sink(ctx.hostSlot); return document.createElement("div"); },
    });
    dispatch({ ...probe((v) => { withCap = v; }), capabilities: ["host-list"] }, "", { theme, slotEnv: { list: listHost([]) } });
    dispatch({ ...probe((v) => { withoutCap = v; }), capabilities: ["theme"] }, "", { theme, slotEnv: { list: listHost([]) } });
    expect(typeof withCap, "declared → the factory is there").toBe("function");
    expect(withoutCap, "did not declare → no factory at all, not a factory that refuses").toBeUndefined();
  });

  it("refuses a request outside the host's schema", async () => {
    const { dispatchMacroRender: dispatch } = await import("./md-render");
    let caught: unknown = null;
    dispatch(
      {
        capabilities: ["host-list"],
        liveRender: (_b: MacroSource, ctx: { hostSlot?: (p: never) => HTMLElement | null }) => {
          try { (ctx.hostSlot as unknown as (p: unknown) => HTMLElement)({ kind: "sql", query: "select 1" }); } catch (e) { caught = e; }
          return document.createElement("div");
        },
      },
      "", { theme, slotEnv: { list: listHost([]) } },
    );
    expect(caught, "an unknown shape is refused, never interpreted").toBeInstanceOf(Error);
  });

  it("keeps an empty list selectable when editing and hides it when reading", async () => {
    const { mountHostList } = await import("./md-render");
    const editable = mountHostList("children", "", { list: listHost([]), editable: true });
    const read = mountHostList("children", "", { list: listHost([]), editable: false });
    await Promise.resolve(); await Promise.resolve();
    expect(editable.querySelector("[data-testid=macro-children-empty]"), "an author must still be able to select and delete it").not.toBeNull();
    expect(read.style.display, "a read surface renders nothing").toBe("none");
  });

  it("asks the host to re-measure when the async result arrives", async () => {
    const { mountHostList } = await import("./md-render");
    let measured = 0;
    mountHostList("tagged", "x", { list: listHost([{ id: "p", title: "T" }]), onMeasure: () => { measured++; } });
    await Promise.resolve(); await Promise.resolve();
    expect(measured, "re-measured once").toBe(1);
  });
});
