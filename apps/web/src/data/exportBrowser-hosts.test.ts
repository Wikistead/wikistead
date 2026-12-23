// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "../editor/macros"; // register :::tagged / :::children
import { downloadBrowserExport, type ExportHosts } from "./exportBrowser";

// The browser export resolves attachment images and `:::tagged` / `:::children` lists through its hosts.

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let saved: Blob[] = [];
let realCreate: typeof URL.createObjectURL;

beforeEach(() => {
  saved = [];
  realCreate = URL.createObjectURL;
  // The download is the Blob handed to createObjectURL with an html type. Image blobs pass through.
  URL.createObjectURL = vi.fn((b: Blob) => { if (b.type.startsWith("text/html")) saved.push(b); return `blob:test/${Math.random()}`; }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob([PNG], { type: "image/png" }), { status: 200 })));
  HTMLAnchorElement.prototype.click = () => {};
});
afterEach(() => { URL.createObjectURL = realCreate; vi.unstubAllGlobals(); });

async function exported(md: string, hosts: ExportHosts): Promise<Document> {
  await downloadBrowserExport(md, "T", hosts);
  expect(saved, "the export produced one html file").toHaveLength(1);
  return new DOMParser().parseFromString(await saved[0]!.text(), "text/html");
}

const listHost = (calls: string[]): NonNullable<ExportHosts["list"]> => ({
  fetch: async (name, body) => { calls.push(`${name}:${body}`); return name === "tagged" ? [{ id: "p1", title: "Tagged page" }] : [{ id: "c1", title: "Child page" }, { id: "c2", title: "Grandchild", depth: 1 }]; },
  navigate: () => {},
  emptyLabel: "none",
  untitledLabel: "Untitled",
});

describe("browser export carries attachment images and host lists", () => {
  it("inlines a resolved attachment image with its alt text", async () => {
    const asked: string[] = [];
    const doc = await exported("Before.\n\n![a diagram](wks-attachment:att-1?align=left)\n\nAfter.\n", {
      image: { resolve: async (id) => { asked.push(id); return "https://store.example/presigned"; } },
    });
    expect(asked).toEqual(["att-1"]); // the id without the align query
    const img = doc.querySelector("img");
    expect(img?.getAttribute("alt")).toBe("a diagram");
    expect(img?.getAttribute("src")).toMatch(/^data:image\/png[;,]/);
    expect(doc.body.textContent).not.toContain("wks-attachment:");
  }, 20_000);

  it("keeps the resolved URL when the image cannot be read", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("cors"); }));
    const doc = await exported("![pic](wks-attachment:att-2)\n", { image: { resolve: async () => "https://store.example/p2" } });
    expect(doc.querySelector("img")?.getAttribute("src")).toBe("https://store.example/p2");
  }, 20_000);

  it("leaves an empty <img> with its alt for a denied image", async () => {
    const doc = await exported("![secret](wks-attachment:att-3)\n", { image: { resolve: async () => null } });
    const img = doc.querySelector("img");
    expect(img?.getAttribute("alt")).toBe("secret");
    expect(img?.hasAttribute("src")).toBe(false);
  }, 20_000);

  it("renders :::tagged and :::children lists with page links", async () => {
    const calls: string[] = [];
    const doc = await exported(":::tagged\nroadmap\n:::\n\n:::children\n:::\n", { list: listHost(calls) });
    expect(calls.sort()).toEqual(["children:", "tagged:roadmap"]);
    const links = Array.from(doc.querySelectorAll("a")).map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links).toEqual(expect.arrayContaining([["Tagged page", "/p/p1"], ["Child page", "/p/c1"], ["Grandchild", "/p/c2"]]));
  }, 20_000);

  it("renders as before without hosts", async () => {
    const doc = await exported("![pic](wks-attachment:att-4)\n", {});
    expect(doc.querySelector("img")).toBeNull();
    expect(doc.body.textContent).toContain("![pic](wks-attachment:att-4)");
  }, 20_000);
});
