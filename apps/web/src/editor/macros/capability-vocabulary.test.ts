// @vitest-environment happy-dom
// `host-embed` is granted to undeclared first-party macros (DEFAULT_DECLARED) but is not requestable
// by declaring macros (ALLOWED_CAPABILITIES). Also covers the per-kind host-slot gate and the embed
// slot's url check.
import { describe, it, expect } from "vitest";
import { DEFAULT_DECLARED, createMacroSdk, declaredCapabilities, type HostSlotParams } from "./macro-sdk";
import { ALLOWED_CAPABILITIES } from "./macro-registry";

const theme = {} as never;
const slotSpy = () => {
  const calls: HostSlotParams[] = [];
  return { calls, factory: (p: HostSlotParams) => { calls.push(p); return document.createElement("div"); } };
};

describe("capability vocabulary split", () => {
  it("DEFAULT_DECLARED minus ALLOWED_CAPABILITIES is exactly {host-embed}", () => {
    const outside = [...DEFAULT_DECLARED].filter((c) => !ALLOWED_CAPABILITIES.has(c));
    expect(outside).toEqual(["host-embed"]);
  });
  it("gives a declaring macro nothing for host-embed", () => {
    expect([...declaredCapabilities({ capabilities: ["host-embed", "theme"] })]).toEqual(["theme"]);
  });
});

describe("the per-kind slot gate", () => {
  it("host-list does not open the embed kind", () => {
    const { calls, factory } = slotSpy();
    const sdk = createMacroSdk({ declared: new Set(["host-list"]), caller: null, theme, hostSlot: factory });
    expect(() => sdk.hostSlot!({ kind: "embed", url: "https://x.example/" })).toThrow(/capability not held/);
    expect(calls, "the host factory never ran").toHaveLength(0);
  });
  it("host-embed does not open the list kind", () => {
    const { calls, factory } = slotSpy();
    const sdk = createMacroSdk({ declared: new Set(["host-embed"]), caller: null, theme, hostSlot: factory });
    expect(() => sdk.hostSlot!({ kind: "list", source: "tagged" })).toThrow(/capability not held/);
    expect(calls).toHaveLength(0);
  });
  it("passes the held kind through to the host factory", () => {
    const { calls, factory } = slotSpy();
    const sdk = createMacroSdk({ declared: new Set(["host-embed"]), caller: null, theme, hostSlot: factory });
    expect(sdk.hostSlot!({ kind: "embed", url: "https://x.example/" })).toBeTruthy();
    expect(calls).toHaveLength(1);
  });
});

describe("embed slot url validation", () => {
  it("renders null for a non-string url instead of throwing", async () => {
    const { dispatchMacroRender, withEmbedHost } = await import("./md-render");
    const el = withEmbedHost({ build: () => document.createElement("iframe") }, () =>
      dispatchMacroRender(
        {
          capabilities: ["host-embed"],
          liveRender: (_b: string, ctx: { hostSlot?: unknown }) => {
            // malformed on purpose
            const r = (ctx.hostSlot as unknown as (p: unknown) => HTMLElement | null)({ kind: "embed", url: 42 });
            if (r) return r;
            const d = document.createElement("div");
            d.textContent = "placeholder";
            return d;
          },
        } as never,
        "body",
        { theme },
      ),
    );
    // the host rejects the request and the dispatch catches it
    expect(el).toBeNull();
  });
});
