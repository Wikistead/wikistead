// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { renderMarkdownToDom, withTranscludeHost, withDiagramHost } from "./md-render";
import "./index";

// Host-resolved macros nested in a layout container. The macro never fetches. The host installs a
// resolver around the render, as for `:::tagged` / `:::children`. Without one, the placeholder stays.
const NESTED = (ref: string) => `::::columns\n:::column\n:::embed-page\n${ref}\n:::\n:::\n:::column\nright\n:::\n::::\n`;

const render = (md: string): HTMLElement => {
  const host = document.createElement("div");
  host.appendChild(renderMarkdownToDom(md));
  return host;
};
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("nested embed-page", () => {
  it("renders the referenced markdown when the host can resolve it", async () => {
    const seam = { resolve: async () => "# Pulled in\n\nreferenced body", deniedLabel: "Cannot display this content" };
    const out = withTranscludeHost(seam, () => render(NESTED("page-1")));
    await flush();
    expect(out.textContent, "the referenced content is rendered in place").toContain("referenced body");
    expect(out.querySelector("h1")?.textContent, "…as markdown, not as text").toBe("Pulled in");
  });

  it("shows the generic denied placeholder when it cannot, without a reason", async () => {
    const seam = { resolve: async () => null, deniedLabel: "Cannot display this content" };
    const out = withTranscludeHost(seam, () => render(NESTED("page-denied")));
    await flush();
    const ph = out.querySelector("[data-testid=macro-embed-page-denied]");
    expect(ph, "a placeholder, not the content").not.toBeNull();
    expect(ph!.textContent, "denied / cycle / absent read identically").toBe("Cannot display this content");
  });

  it("stays a placeholder without a host resolver", async () => {
    const out = render(NESTED("page-1"));
    await flush();
    expect(out.textContent, "no content appears from nowhere").not.toContain("referenced body");
  });

  it("removes the resolver after the render that installed it", async () => {
    const seam = { resolve: async () => "leaked", deniedLabel: "x" };
    withTranscludeHost(seam, () => render(NESTED("page-1")));
    const after = render(NESTED("page-1"));
    await flush();
    expect(after.textContent, "a later render has no host").not.toContain("leaked");
  });
});

// A host-rendered diagram nested in a container shows the image like a top-level one. On failure
// the source card stays.
const NESTED_DIAGRAM = "::::columns\n:::column\n```plantuml\n@startuml\nA -> B\n@enduml\n```\n:::\n::::\n";

describe("nested host-rendered diagram", () => {
  const seam = (result: unknown) => ({
    handles: (lang: string) => lang === "plantuml",
    render: async () => result as never,
  });

  it("swaps in the rendered image when the host produces one", async () => {
    const out = withDiagramHost(seam({ ok: true, blob: new Blob(["x"], { type: "image/png" }) }), () => render(NESTED_DIAGRAM));
    await flush();
    expect(out.querySelector("[data-testid=macro-diagram-nested]"), "the nested diagram rendered").not.toBeNull();
  });

  it("accepts a bare Blob from the renderer", async () => {
    const out = withDiagramHost(seam(new Blob(["x"], { type: "image/png" })), () => render(NESTED_DIAGRAM));
    await flush();
    expect(out.querySelector("[data-testid=macro-diagram-nested]")).not.toBeNull();
  });

  it("keeps the source card when the host cannot render it", async () => {
    const out = withDiagramHost(seam({ ok: false, reason: "unavailable" }), () => render(NESTED_DIAGRAM));
    await flush();
    expect(out.querySelector("[data-testid=macro-diagram-nested]"), "no broken embed").toBeNull();
    expect(out.textContent, "the source is still there to read").toContain("startuml");
  });

  it("leaves a lang the host does not handle alone", async () => {
    const out = withDiagramHost({ handles: () => false, render: async () => new Blob(["x"]) }, () => render(NESTED_DIAGRAM));
    await flush();
    expect(out.querySelector("[data-testid=macro-diagram-nested]")).toBeNull();
  });
});
