// @vitest-environment happy-dom
// Extensions admin tab: permission sentences, update approval, bundled vs installed extensions, and
// uninstall confirmation.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).join("|")}` : k), i18n: { language: "en" } }),
}));

const requested = { capabilities: ["theme", "kb.search"], domains: ["*.example.com"], assistantTextHash: "h2" };
const text = (summary: string) => ({ name: "Charts", macros: [{ kind: "fence", names: ["chart"], summary, whenToUse: "WHEN", bodyFormat: "BODY", example: "Jan, 3" }] });
const preview = {
  manifest: { id: "com.example.charts", version: "3.0.0", name: "Charts", description: "", author: "Ex", license: "MIT" },
  requested, assistantText: text("PREVIEWED"), assistantTextChanged: true, installedVersion: "1.0.0", nameClash: [], codeBytes: 1,
};
const state = {
  bundled: [{ id: "com.wikistead.mermaid", name: "Mermaid", description: "Diagrams", version: "1.0.0", enabled: true }],
  installed: [{
    id: "com.example.charts", installId: "00000000-0000-4000-8000-000000000001", name: "Charts", description: "", author: "Ex", license: "MIT",
    version: "1.0.0", enabled: true, revoked: false, grantedCapabilities: ["theme"], grantedDomains: ["api.example.com"],
    macros: ["chart"], importers: [], assistantText: text("RUNNING"),
    pending: { version: "2.0.0", addedCapabilities: ["kb.search"], addedDomains: ["*.example.com"], assistantTextChanged: true, assistantText: { ...text("WAITING"), name: "Renamed" }, requested },
  }],
  limits: { installedCount: 1, maxInstalled: 5, maxPackageBytes: 5_000_000 },
  frameOriginConfigured: true,
  signersConfigured: true,
};
const approve = vi.fn();
const install = vi.fn();
const setEnabled = vi.fn();
const uninstall = vi.fn();
vi.mock("../data/queries", () => ({
  useAdminExtensions: () => ({ data: state, isLoading: false, isError: false, refetch: vi.fn() }),
  usePreviewExtension: () => ({ mutate: (_p: unknown, o: { onSuccess: (p: unknown) => void }) => o.onSuccess(preview), isPending: false }),
  useInstallExtension: () => ({ mutate: install, isPending: false }),
  useApproveExtensionUpdate: () => ({ mutate: approve, isPending: false }),
  useSetExtensionEnabled: () => ({ mutate: setEnabled, isPending: false }),
  useUninstallExtension: () => ({ mutate: uninstall, isPending: false }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const { AdminExtensionsTab } = await import("./AdminExtensionsTab");

afterEach(() => { document.body.innerHTML = ""; approve.mockClear(); install.mockClear(); setEnabled.mockClear(); uninstall.mockClear(); });

function render() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(MemoryRouter, null, createElement(AdminExtensionsTab))); });
  return () => { act(() => root.unmount()); host.remove(); };
}
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const items = (id: string) => Array.from(q(id)?.querySelectorAll("li") ?? []).map((li) => li.textContent);

describe("the Extensions tab", () => {
  it("shows the grant and the waiting update's extra ask as plain sentences", () => {
    const unmount = render();
    expect(items("extension-grant")).toEqual(["adminExtensions.cap.theme", "adminExtensions.domain|api.example.com"]);
    expect(items("extension-pending-grant")).toEqual(["adminExtensions.cap.kbSearch", "adminExtensions.domain|*.example.com"]);
    unmount();
  });

  it("approving the update sends exactly what the update asks for", () => {
    const unmount = render();
    act(() => { q("extension-approve-update")!.click(); });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]![0]).toEqual({ id: "com.example.charts", approve: requested });
    unmount();
  });

  it("shows the full AI assistant text for running, waiting and pending uploads", async () => {
    const unmount = render();
    const words = (id: string, summary: string) => {
      const s = q(id)!.textContent!;
      for (const w of [summary, "WHEN", "BODY", "```chart\nJan, 3\n```", "adminExtensions.assistant.note"]) expect(s, `${id}: ${w}`).toContain(w);
    };
    words("extension-assistant-text", "RUNNING");
    expect(q("extension-assistant-text-changed")).toBeNull();
    words("extension-pending-assistant-text", "WAITING");
    expect(q("extension-pending-assistant-text-changed")).not.toBeNull();
    expect(q("extension-pending-assistant-text-name")!.textContent).toBe("Renamed");
    expect(q("extension-pending-assistant-text")!.closest("details")).toBeNull(); // not collapsed before approval
    const input = q("extension-file") as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [new File(["{}"], "p.json")], configurable: true });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); await new Promise((r) => setTimeout(r, 0)); });
    words("extension-preview-assistant-text", "PREVIEWED");
    expect(q("extension-preview-assistant-text")!.closest("details")).toBeNull();
    act(() => { q("extension-install")!.click(); });
    expect(install.mock.calls[0]![0]).toMatchObject({ approve: requested, update: "com.example.charts" });
    unmount();
  });

  it("says a text-only update asks for nothing new", () => {
    const p = state.installed[0]!.pending;
    const saved = { c: p.addedCapabilities, d: p.addedDomains };
    p.addedCapabilities = []; p.addedDomains = [];
    const unmount = render();
    expect(q("extension-pending-text-only")!.textContent).toBe("adminExtensions.updateWaitingText|2.0.0");
    expect(q("extension-pending-grant")).toBeNull();
    unmount();
    p.addedCapabilities = saved.c; p.addedDomains = saved.d;
  });

  it("offers a switch for bundled extensions and confirms uninstalls", () => {
    const unmount = render();
    const bundled = q("extension-bundled-item")!;
    expect(bundled.querySelector('[data-testid="extension-uninstall"]')).toBeNull();
    act(() => { bundled.querySelector<HTMLButtonElement>('[data-testid="extension-toggle"]')!.click(); });
    expect(setEnabled.mock.calls[0]![0]).toEqual({ id: "com.wikistead.mermaid", enabled: false });
    act(() => { q("extension-uninstall")!.click(); });
    expect(uninstall).not.toHaveBeenCalled();
    act(() => { document.querySelector<HTMLButtonElement>('[data-testid="extension-uninstall-confirm"]')!.click(); });
    expect(uninstall).toHaveBeenCalledWith("com.example.charts", expect.anything());
    unmount();
  });
});
