// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// The host side of an installed extension's frame, driven through the MessagePort handed over at
// first load. Browser-enforced parts (sandbox, CSP) are covered by e2e tests.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FRAME_BUDGET, liveFrameCount, mountExtensionFrame, resetFrameBudget, type FrameHandlers } from "./frame-host";
import { applyInstalledExtensions, frameUrlFor } from "./installed";
import { findFenceMacro, findDirectiveMacro, setInstalledMacros } from "../editor/macros/registry";
import "../editor/macros/index";

const URL_ = "https://acme.usercontent.example/ext-frame/v1/00000000-0000-4000-8000-000000000001";

interface Armed {
  iframe: HTMLIFrameElement;
  port: MessagePort; // the frame's end
  received: unknown[]; // what the host sent on the port
  posted: { data: unknown; origin: string }[]; // what the host posted to the frame window
  load: () => Promise<void>;
}

async function arm(handlers: FrameHandlers = {}, code = "/* ext */", mode: "view" | "import" = "view"): Promise<Armed> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const m = mountExtensionFrame(container, { frameUrl: URL_, code: async () => code, mode, source: "a -> b", importMaxBytes: 1000 }, handlers);
  if (!m) throw new Error("not mounted");
  const posted: Armed["posted"] = [];
  let port: MessagePort | null = null;
  // Page loading is off in this environment, so stub the frame's window and record what is posted.
  const win = {
    postMessage: (data: unknown, origin: string, transfer?: Transferable[]) => {
      posted.push({ data, origin });
      port = (transfer?.[0] as MessagePort) ?? null;
    },
  };
  Object.defineProperty(m.iframe, "contentWindow", { configurable: true, get: () => win });
  const received: unknown[] = [];
  const load = async () => {
    m.iframe.dispatchEvent(new Event("load"));
    await new Promise((r) => setTimeout(r, 0));
  };
  await load();
  if (!port) throw new Error("no port transferred");
  (port as MessagePort).onmessage = (ev) => received.push(ev.data);
  await new Promise((r) => setTimeout(r, 10));
  return { iframe: m.iframe, port: port as MessagePort, received, posted, load };
}

const tick = () => new Promise((r) => setTimeout(r, 10));
const send = async (a: Armed, msg: unknown) => { a.port.postMessage(msg); await tick(); };

beforeEach(() => resetFrameBudget());
afterEach(() => { resetFrameBudget(); document.body.replaceChildren(); vi.restoreAllMocks(); });

describe("the frame element", () => {
  it("is sandboxed allow-scripts only, no referrer, and loads the shell URL", async () => {
    const a = await arm();
    expect(a.iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(a.iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(a.iframe.getAttribute("src")).toBe(URL_);
  });

  it("refuses a frame URL that is not http(s)", () => {
    const c = document.createElement("div");
    expect(mountExtensionFrame(c, { frameUrl: "javascript:alert(1)", code: async () => "", mode: "view" })).toBeNull();
    expect(c.childElementCount).toBe(0);
  });

  it("hands over one port, then sends wks/init over it, never on window", async () => {
    const a = await arm({}, "wks.root.textContent = 1");
    expect(a.posted).toEqual([{ data: { type: "wks-port" }, origin: "*" }]);
    expect(a.received).toContainEqual(expect.objectContaining({ method: "wks/init", params: expect.objectContaining({ code: "wks.root.textContent = 1", mode: "view", source: "a -> b" }) }));
  });

  it("never listens to window messages", async () => {
    const spy = vi.spyOn(window, "addEventListener");
    await arm();
    expect(spy.mock.calls.filter(([t]) => t === "message")).toEqual([]);
  });

  it("closes the frame on a second load (it navigated itself)", async () => {
    const exits: (string | null)[] = [];
    const a = await arm({ onExit: (r) => exits.push(r) });
    await a.load();
    expect(a.iframe.isConnected).toBe(false);
    expect(exits).toEqual(["frame navigated"]);
  });
});

describe("the port protocol (no knowledge-base data capabilities)", () => {
  it("size-changed sets the iframe height, clamped to 20000", async () => {
    const heights: number[] = [];
    const a = await arm({ onHeight: (h) => heights.push(h) });
    await send(a, { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 240.2 } });
    expect(a.iframe.style.height).toBe("241px");
    await send(a, { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 1e9 } });
    expect(heights).toEqual([241]); // out of range is refused by the parser. Clamping would apply it
    expect(a.iframe.style.height).toBe("241px");
  });

  it("refuses data calls and source edits but answers source.get with the block's source", async () => {
    const a = await arm();
    await send(a, { jsonrpc: "2.0", id: 1, method: "wks/data.call", params: { op: "kb.tree" } });
    await send(a, { jsonrpc: "2.0", id: 2, method: "wks/source.replace", params: { source: "x" } });
    await send(a, { jsonrpc: "2.0", id: 3, method: "wks/source.get", params: {} });
    const byId = (id: number) => a.received.find((m) => (m as { id?: number }).id === id) as { result?: unknown; error?: { code: number } };
    expect(byId(1).error?.code).toBe(-32001);
    expect(byId(2).error?.code).toBe(-32001);
    expect(byId(3).result).toEqual({ source: "a -> b" });
  });

  it("opens only https links, detached (noopener)", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const a = await arm();
    await send(a, { jsonrpc: "2.0", id: 1, method: "ui/open-link", params: { url: "javascript:alert(1)" } });
    expect(open).not.toHaveBeenCalled();
    await send(a, { jsonrpc: "2.0", id: 2, method: "ui/open-link", params: { url: "https://example.com/" } });
    expect(open).toHaveBeenCalledWith("https://example.com/", "_blank", "noopener,noreferrer");
  });

  const pages = [{ path: "Notes", title: "Notes", markdown: "# T" }];
  it("accepts an import result only from an importer frame", async () => {
    const results: unknown[] = [];
    const v = await arm({ onImportResult: (r) => results.push(r) });
    await send(v, { jsonrpc: "2.0", id: 1, method: "wks/import.result", params: { pages } });
    expect(results).toEqual([]);
    const i = await arm({ onImportResult: (r) => results.push(r) }, "", "import");
    await send(i, { jsonrpc: "2.0", id: 1, method: "wks/import.result", params: { pages } });
    expect(results).toEqual([[{ path: "Notes", title: "Notes", markdown: "# T", attachments: [] }]]);
  });

  it("refuses a payload that fails the schema or exceeds the importer's limit", async () => {
    const results: unknown[] = [];
    const refused: string[] = [];
    const i = await arm({ onImportResult: (r) => results.push(r), onImportRefused: (r) => refused.push(r) }, "", "import");
    await send(i, { jsonrpc: "2.0", id: 1, method: "wks/import.result", params: { pages: [...pages, { path: "../x", title: "x", markdown: "" }] } });
    await send(i, { jsonrpc: "2.0", id: 2, method: "wks/import.result", params: { pages: [{ path: "Big", title: "Big", markdown: "x".repeat(1001) }] } });
    expect(results).toEqual([]);
    expect(refused).toHaveLength(2);
    const errs = i.received.filter((m) => (m as { error?: unknown }).error) as { id: number; error: { code: number } }[];
    expect(errs.map((e) => [e.id, e.error.code])).toEqual([[1, -32001], [2, -32001]]);
  });
});

describe(`the ${FRAME_BUDGET}-frame budget`, () => {
  it("refuses the next frame past the budget, and frees a slot when a frame leaves the document", () => {
    const c = document.createElement("div");
    document.body.appendChild(c);
    const spec = { frameUrl: URL_, code: async () => "", mode: "view" as const };
    const frames = Array.from({ length: FRAME_BUDGET }, () => mountExtensionFrame(c, spec));
    expect(frames.every(Boolean)).toBe(true);
    expect(mountExtensionFrame(c, spec)).toBeNull();
    frames[0]!.iframe.remove(); // the editor destroyed that widget
    expect(liveFrameCount()).toBe(FRAME_BUDGET - 1);
    expect(mountExtensionFrame(c, spec)).not.toBeNull();
  });
});

describe("installed extensions in the registry", () => {
  afterEach(() => setInstalledMacros([]));
  const ext = {
    installId: "00000000-0000-4000-8000-000000000001", id: "com.example.charts", version: "1.0.0", name: "Charts",
    macros: [{ kind: "fence" as const, names: ["chart", "mermaid"], exportFidelity: "degrade" as const, richEdit: false }],
    importers: [],
  };

  it("adds frame macros, but never over a name the platform owns", () => {
    const refused = applyInstalledExtensions([ext], { frameOrigin: "https://acme.usercontent.example", fetchCode: async () => "" });
    expect(refused).toEqual(["fence:mermaid"]);
    expect(findFenceMacro("chart")?.exportFidelity).toBe("degrade");
    expect(findFenceMacro("mermaid")?.diagram).toBe(true); // still the bundled one
    expect(findDirectiveMacro("chart")).toBeUndefined();
  });

  it("renders a frame on the user-content origin, or the source when none is configured", () => {
    applyInstalledExtensions([ext], { frameOrigin: "https://acme.usercontent.example", fetchCode: async () => "" });
    const el = findFenceMacro("chart")!.liveRender("data", { theme: "light" });
    expect(el.querySelector("iframe")?.getAttribute("src")).toBe(frameUrlFor("https://acme.usercontent.example", ext.installId));
    applyInstalledExtensions([ext], { frameOrigin: null, fetchCode: async () => "" });
    const off = findFenceMacro("chart")!.liveRender("<b>data</b>", { theme: "light" });
    expect(off.querySelector("iframe")).toBeNull();
    expect(off.querySelector("pre")?.textContent).toBe("<b>data</b>");
    expect(off.querySelector("b")).toBeNull();
  });
});
