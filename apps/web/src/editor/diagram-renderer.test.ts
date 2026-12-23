// Diagram render client, with an injected fetcher. Only plantuml is rendered. 200 returns the image,
// 204 degrades quietly (no renderer configured), 422 reports an invalid diagram, and 503 or a network
// error reports the renderer as unavailable.
import { describe, it, expect } from "vitest";
import { makeDiagramRenderer, makeTemplateDiagramRenderer } from "./diagram-renderer";
import type { DiagramRenderResult } from "./live-preview/decorations";

function stub(res: Response | (() => Promise<never>)) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (typeof res === "function") return res();
    return res;
  };
  return { fetcher, calls };
}
const png = (bytes = 3) => new Response(new Uint8Array(bytes), { headers: { "content-type": "image/png" } });
const blobOf = (r: DiagramRenderResult): Blob | null =>
  r instanceof Blob ? r : r && typeof r === "object" && "ok" in r && r.ok ? r.blob : null;
const reasonOf = (r: DiagramRenderResult): string | null =>
  r && typeof r === "object" && "ok" in r && !r.ok ? r.reason : null;

describe("makeDiagramRenderer", () => {
  it("POSTs plantuml source to the page-scoped endpoint and returns the image Blob", async () => {
    const { fetcher, calls } = stub(png(4));
    const render = makeDiagramRenderer("tok", "page-1", fetcher);
    const res = await render("plantuml", "@startuml\nA->B\n@enduml");
    const blob = blobOf(res);
    expect(blob).toBeInstanceOf(Blob);
    expect(blob!.size).toBe(4);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toMatch(/\/pages\/page-1\/plantuml\/render$/);
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ source: "@startuml\nA->B\n@enduml" });
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("forwards the theme to the endpoint so a dark render is themed server-side", async () => {
    const { fetcher, calls } = stub(png(4));
    const render = makeDiagramRenderer("tok", "page-1", fetcher);
    await render("plantuml", "@startuml\nA->B\n@enduml", "dark");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ source: "@startuml\nA->B\n@enduml", theme: "dark" });
  });

  it("degrades without fetching for other languages and an empty body", async () => {
    const { fetcher, calls } = stub(png());
    const render = makeDiagramRenderer("tok", "page-1", fetcher);
    expect(await render("mermaid", "graph TD;A-->B")).toBeNull();
    expect(await render("plantuml", "   \n  ")).toBeNull();
    expect(calls).toHaveLength(0); // neither reaches the network
  });

  it("degrades quietly on 204", async () => {
    const { fetcher } = stub(new Response(null, { status: 204 }));
    expect(reasonOf(await makeDiagramRenderer("tok", "p", fetcher)("plantuml", "x"))).toBe("degrade");
  });

  it("reports an invalid diagram on 422", async () => {
    const r = new Response(JSON.stringify({ reason: "invalid_diagram" }), { status: 422, headers: { "content-type": "application/json" } });
    expect(reasonOf(await makeDiagramRenderer("t", "p", stub(r).fetcher)("plantuml", "@startuml\nnope"))).toBe("invalid");
  });

  it("reports unavailable on 503 and on a network error", async () => {
    const five = new Response(JSON.stringify({ reason: "renderer_unavailable" }), { status: 503, headers: { "content-type": "application/json" } });
    expect(reasonOf(await makeDiagramRenderer("t", "p", stub(five).fetcher)("plantuml", "x"))).toBe("unavailable");
    const { fetcher } = stub(() => Promise.reject(new Error("offline")));
    expect(reasonOf(await makeDiagramRenderer("t", "p", fetcher)("plantuml", "x"))).toBe("unavailable");
  });

  it("degrades on other refusals and non-image bodies", async () => {
    expect(reasonOf(await makeDiagramRenderer("t", "p", stub(new Response("no", { status: 404 })).fetcher)("plantuml", "x"))).toBe("degrade");
    expect(reasonOf(await makeDiagramRenderer("t", "p", stub(new Response("slow", { status: 429 })).fetcher)("plantuml", "x"))).toBe("degrade");
    const html = new Response("<html>", { status: 200, headers: { "content-type": "text/html" } });
    expect(reasonOf(await makeDiagramRenderer("t", "p", stub(html).fetcher)("plantuml", "x"))).toBe("degrade");
  });
});

// Template previews use the template-scoped endpoint with the same contract.
describe("makeTemplateDiagramRenderer", () => {
  it("POSTs the source to the template-scoped endpoint and returns the image Blob", async () => {
    const { fetcher, calls } = stub(png(5));
    const res = await makeTemplateDiagramRenderer("tok", "tpl-9", fetcher)("plantuml", "@startuml\nA->B\n@enduml");
    const blob = blobOf(res);
    expect(blob).toBeInstanceOf(Blob);
    expect(blob!.size).toBe(5);
    expect(calls[0].url).toMatch(/\/templates\/tpl-9\/plantuml\/render$/);
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("applies the same response mapping", async () => {
    expect(reasonOf(await makeTemplateDiagramRenderer("t", "tpl", stub(new Response(null, { status: 204 })).fetcher)("plantuml", "x"))).toBe("degrade");
    expect(reasonOf(await makeTemplateDiagramRenderer("t", "tpl", stub(new Response("bad", { status: 422 })).fetcher)("plantuml", "x"))).toBe("invalid");
    const { fetcher, calls } = stub(png());
    expect(await makeTemplateDiagramRenderer("t", "tpl", fetcher)("mermaid", "graph")).toBeNull();
    expect(await makeTemplateDiagramRenderer("t", "tpl", fetcher)("plantuml", "  ")).toBeNull();
    expect(calls).toHaveLength(0);
  });
});
