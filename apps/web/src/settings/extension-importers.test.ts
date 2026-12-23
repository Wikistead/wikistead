// @vitest-environment happy-dom
// Extension importers on the space import screen: the file goes to the importer's frame in import mode,
// and the returned pages are packed into an archive for the normal import path. The frame host and data
// layer are faked.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import type { FrameHandlers, FrameSpec } from "../extensions/frame-host";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).join("|")}` : k), i18n: { language: "en" } }),
}));
let state: unknown = null;
vi.mock("../data/queries", () => ({ useWorkspaceExtensions: () => ({ data: state, isLoading: false, isError: false }) }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok", status: "authed" }) }));
const mounts: { spec: FrameSpec; h: FrameHandlers }[] = [];
vi.mock("../extensions/frame-host", () => ({
  frameUrlFor: (o: string, id: string) => `${o}/ext-frame/v1/${id}`,
  mountExtensionFrame: (_c: HTMLElement, spec: FrameSpec, h: FrameHandlers) => { mounts.push({ spec, h }); return { iframe: document.createElement("iframe"), destroy: () => {} }; },
}));

const { ExtensionImporters } = await import("./ExtensionImporters");

const installed = {
  installId: "00000000-0000-4000-8000-000000000001", id: "com.example.bear", version: "1.0.0", name: "Bear", macros: [],
  importers: [{ id: "bear", label: "Bear notes", accepts: { extensions: ["bear2bk"], mimeTypes: [] }, maxBytes: 1000 }],
};

afterEach(() => { document.body.innerHTML = ""; mounts.length = 0; });

function render(onArchive: (f: File) => void) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(ExtensionImporters, { disabled: false, onArchive })); });
  return () => { act(() => root.unmount()); host.remove(); };
}
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function pickFile(size = 10) {
  act(() => { q("extension-import-run")!.click(); });
  await act(async () => { await Promise.resolve(); });
  const input = q("extension-import-input") as HTMLInputElement;
  const file = new File([new Uint8Array(size)], "notes.bear2bk");
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); await new Promise((r) => setTimeout(r, 0)); });
}

describe("extension importers on the import screen", () => {
  it("shows nothing without an installed importer or a frame origin", () => {
    state = { disabledBundled: [], frameOrigin: null, installed: [installed] };
    const u1 = render(() => {});
    expect(q("extension-importers")).toBeNull();
    u1();
    state = { disabledBundled: [], frameOrigin: "https://acme.usercontent.example", installed: [] };
    const u2 = render(() => {});
    expect(q("extension-importers")).toBeNull();
    u2();
  });

  it("runs the importer in import mode and passes the packed archive to the import", async () => {
    state = { disabledBundled: [], frameOrigin: "https://acme.usercontent.example", installed: [installed] };
    const archives: File[] = [];
    const unmount = render((f) => archives.push(f));
    expect(q("extension-import-run")!.textContent).toContain("import.extensionRun|Bear notes");
    await pickFile();
    expect(mounts).toHaveLength(1);
    expect(mounts[0]!.spec).toMatchObject({ mode: "import", importMaxBytes: 1000, frameUrl: "https://acme.usercontent.example/ext-frame/v1/00000000-0000-4000-8000-000000000001" });
    expect(mounts[0]!.spec.file?.name).toBe("notes.bear2bk");
    await act(async () => { mounts[0]!.h.onImportResult!([{ path: "Notes", title: "Notes", markdown: "# hi", attachments: [] }]); });
    expect(archives).toHaveLength(1);
    expect(archives[0]!.name).toMatch(/\.zip$/);
    // Entries are stored uncompressed, so paths and bodies are readable in the bytes.
    const text = new TextDecoder().decode(new Uint8Array(await archives[0]!.arrayBuffer()));
    expect(text.startsWith("PK")).toBe(true);
    expect(text).toContain("Notes/index.md");
    expect(text).toContain("# hi");
    unmount();
  });

  it("imports nothing on a refused payload and skips files over the limit", async () => {
    state = { disabledBundled: [], frameOrigin: "https://acme.usercontent.example", installed: [installed] };
    const archives: File[] = [];
    const unmount = render((f) => archives.push(f));
    await pickFile(2000);
    expect(mounts).toHaveLength(0);
    expect(q("extension-import-error")!.textContent).toBe("import.tooLarge");
    await pickFile();
    await act(async () => { mounts[0]!.h.onImportRefused!("bad page path"); });
    expect(archives).toEqual([]);
    expect(q("extension-import-error")!.textContent).toBe("import.extensionRefused");
    unmount();
  });
});
