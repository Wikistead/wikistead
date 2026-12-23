// @vitest-environment happy-dom
// "Leave this workspace" asks first, and only the confirmation calls the server. The network and the
// session are mocked.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const logout = vi.fn(async () => {});
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ logout }) }));

const apiFetch = vi.fn<(path: string, bearer: string, init?: RequestInit) => Promise<unknown>>();
class FakeApiError extends Error {
  constructor(public code?: string) { super(code); }
}
vi.mock("../data/apiClient", () => ({ apiFetch: (...a: Parameters<typeof apiFetch>) => apiFetch(...a), ApiError: FakeApiError }));

const { LeaveWorkspaceSection } = await import("./LeaveWorkspaceSection");

let host: HTMLDivElement;
let root: Root;
const q = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

beforeEach(() => {
  apiFetch.mockReset();
  logout.mockClear();
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(LeaveWorkspaceSection)); });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("leave workspace", () => {
  it("posts /me/leave once on confirm and signs out", async () => {
    apiFetch.mockResolvedValue(null);
    expect(q("confirm-dialog"), "no dialog until asked").toBeNull();
    act(() => { q("leave-workspace-open")!.click(); });
    expect(q("confirm-dialog"), "the confirmation opens").not.toBeNull();
    expect(apiFetch, "no request on open").not.toHaveBeenCalled();

    act(() => { q("leave-workspace-confirm")!.click(); });
    await flush();
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(apiFetch.mock.calls[0]![0]).toBe("/me/leave");
    expect(apiFetch.mock.calls[0]![2]).toMatchObject({ method: "POST" });
    expect(logout, "signs out after leaving").toHaveBeenCalledTimes(1);
  });

  it("sends nothing on cancel", async () => {
    act(() => { q("leave-workspace-open")!.click(); });
    const cancel = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "common.cancel");
    expect(cancel).toBeDefined();
    act(() => { cancel!.click(); });
    await flush();
    expect(q("confirm-dialog")).toBeNull();
    expect(apiFetch).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
  });

  it("explains a sole_admin refusal and does not sign out", async () => {
    apiFetch.mockRejectedValue(new FakeApiError("sole_admin"));
    act(() => { q("leave-workspace-open")!.click(); });
    act(() => { q("leave-workspace-confirm")!.click(); });
    await flush();
    expect(q("leave-workspace-error")?.textContent).toBe("leaveWorkspace.soleAdmin");
    expect(logout).not.toHaveBeenCalled();
  });
});
