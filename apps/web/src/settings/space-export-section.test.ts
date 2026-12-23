// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

const h = vi.hoisted(() => ({ download: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("react-router-dom", () => ({
  Link: (p: { to: string; children?: unknown; [k: string]: unknown }) => {
    const { to, children, ...rest } = p;
    return createElement("a", { href: to, ...rest }, children as never);
  },
}));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok" }) }));
vi.mock("../data/exportApi", () => ({ downloadSpaceExport: h.download }));
vi.mock("../ui/toast", () => ({ notify: { success: h.success, error: h.error } }));

const { SpaceExportSection } = await import("./SpaceExportSection");

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

function render(): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(createElement(SpaceExportSection, { spaceId: "s1" }));
  });
  return host;
}

describe("shows the export section in space settings", () => {
  it("downloads this space's export and confirms it", async () => {

    h.download.mockResolvedValue(200);
    const el = render();
    const btn = el.querySelector<HTMLButtonElement>('[data-testid="space-export"]')!;
    await act(async () => { btn.click(); });
    expect(h.download).toHaveBeenCalledWith("tok", "s1");
    expect(h.success).toHaveBeenCalledWith("export.done");
  });

  it("stays disabled while the archive is generated (no second request)", async () => {
    let finish!: (s: number) => void;
    h.download.mockReturnValue(new Promise<number>((r) => { finish = r; }));
    const el = render();
    const btn = el.querySelector<HTMLButtonElement>('[data-testid="space-export"]')!;
    await act(async () => { btn.click(); });
    expect(btn.disabled).toBe(true);
    await act(async () => { btn.click(); });
    expect(h.download).toHaveBeenCalledTimes(1);
    await act(async () => { finish(200); });
    expect(btn.disabled).toBe(false);
  });

  it("a 413 shows the dedicated too-large message", async () => {
    h.download.mockResolvedValue(413);
    const el = render();
    await act(async () => { el.querySelector<HTMLButtonElement>('[data-testid="space-export"]')!.click(); });
    expect(h.error).toHaveBeenCalledWith("export.tooLarge");
  });

  it("links to the space's import tab", () => {
    const el = render();
    expect(el.querySelector('[data-testid="space-export-import-link"]')?.getAttribute("href")).toBe("/spaces/s1/settings/import");
  });
});
