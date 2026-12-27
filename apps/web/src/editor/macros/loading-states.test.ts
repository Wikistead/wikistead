// @vitest-environment happy-dom
// Every block that waits draws the shared skeleton while it does, and takes it away on success and on
// failure.
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("mermaid", () => ({ default: { initialize: () => {}, render: async (_id: string, code: string) => { if (code.includes("broken")) throw new Error("x"); return { svg: '<svg viewBox="0 0 10 10"></svg>' }; } } }));

const { mermaidMacro } = await import("../../extensions/bundled/mermaid/mermaid");
const { createMacroSdk, DEFAULT_DECLARED } = await import("./macro-sdk");
const { mountHostList, renderMarkdownToDom, withImageHost, withTranscludeHost, withDiagramHost } = await import("./md-render");
const { buildEmbedElement } = await import("./embed");
const { resetSizesForTests, rememberSize } = await import("../../ui/loading-block");
await import("./index");

const ctx = () => createMacroSdk({ declared: new Set(DEFAULT_DECLARED), caller: null, theme: "light" as never }) as never;
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };
const deferred = <T>() => { let resolve!: (v: T) => void; let reject!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const skeleton = (el: ParentNode) => el.querySelector(".wks-loading");

beforeEach(() => { resetSizesForTests(); });

describe("diagrams", () => {
  it("mermaid draws the diagram skeleton and holds a known height", () => {
    rememberSize("mermaid:flowchart LR; a-->b", { width: 300, height: 240 });
    const el = mermaidMacro.liveRender!("flowchart LR; a-->b", ctx());
    expect((skeleton(el) as HTMLElement).classList.contains("wks-loading-diagram")).toBe(true);
    expect((skeleton(el) as HTMLElement).style.height).toBe("240px");
  });

  it.each([["flowchart TD; a-->b", null], ["broken", "invalid"]])("mermaid: %s", async (code, state) => {
    const el = mermaidMacro.liveRender!(code, ctx());
    expect(skeleton(el)).not.toBeNull();
    await settle();
    expect(skeleton(el)).toBeNull();
    expect(el.querySelector("[data-wks-placeholder]")?.getAttribute("data-wks-placeholder") ?? null).toBe(state);
  });

  it.each([["rendered", true], ["failed", false]])("a nested plantuml block: %s", async (_name, ok) => {
    const d = deferred<Blob | null>();
    const frag = withDiagramHost({ handles: (l: string) => l === "plantuml", render: () => d.promise }, () => renderMarkdownToDom("```plantuml\nA->B\n```"));
    const host = document.createElement("div");
    host.appendChild(frag);
    expect(skeleton(host)).not.toBeNull();
    if (ok) d.resolve(new Blob(["x"], { type: "image/png" })); else d.reject(new Error("offline"));
    await settle();
    expect(skeleton(host)).toBeNull();
    expect(host.querySelector(".wks-failed-retry") !== null).toBe(!ok);
    expect(host.querySelector("pre") === null).toBe(ok);
  });
});

describe("page embeds, lists, images and embeds", () => {
  it.each([["content", "body"], ["denied", null]])("a nested page embed: %s", async (_name, content) => {
    const d = deferred<string | null>();
    const host = document.createElement("div");
    host.appendChild(withTranscludeHost({ resolve: () => d.promise, deniedLabel: "denied" }, () => renderMarkdownToDom(":::embed-page\np1\n:::")));
    expect(host.querySelector(".wks-loading-rows")).not.toBeNull();
    expect(host.querySelector('[data-wks-placeholder="loading"]')).not.toBeNull();
    d.resolve(content);
    await settle();
    expect(skeleton(host)).toBeNull();
    expect(host.querySelector('[data-wks-placeholder="loading"]')).toBeNull();
    expect(host.textContent).toBe(content ?? "denied");
  });

  it.each([["result", [{ id: "p", title: "Page" }]], ["failure", null]])("a page list: %s", async (_name, items) => {
    const d = deferred<{ id: string; title: string }[]>();
    const holder = mountHostList("children", "", { list: { fetch: () => d.promise, navigate: () => {}, untitledLabel: "u", emptyLabel: "e" } as never });
    expect(holder.querySelector(".wks-loading-rows")).not.toBeNull();
    if (items) d.resolve(items); else d.reject(new Error("x"));
    await settle();
    expect(skeleton(holder)).toBeNull();
    expect(holder.getAttribute("data-wks-placeholder")).toBe(items ? null : "unreachable");
    expect(holder.querySelector(".wks-failed-retry") !== null).toBe(!items);
  });

  it("an attachment image in rendered Markdown", async () => {
    const d = deferred<string | null>();
    const host = document.createElement("div");
    host.appendChild(withImageHost({ resolve: () => d.promise }, () => renderMarkdownToDom("![a](wks-attachment:abc)")));
    expect(host.querySelector(".wks-loading-image")).not.toBeNull();
    d.resolve(null);
    await settle();
    expect(skeleton(host)).toBeNull();
    expect(host.querySelector(".wks-failed .wks-failed-retry")).not.toBeNull();
  });

  it("an embed being checked for framing", async () => {
    const d = deferred<"embeddable" | "refused">();
    const el = buildEmbedElement("https://www.youtube.com/embed/x", ["youtube.com"], { checkFrameability: () => d.promise });
    expect(el.querySelector(".wks-loading-rect")).not.toBeNull();
    d.resolve("refused");
    await settle();
    expect(skeleton(el)).toBeNull();
    expect(el.hasAttribute("data-wks-placeholder")).toBe(false);
  });
});
