// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import en from "../i18n/locales/en.json";

let data: { revisions: unknown[]; retentionLimited: boolean } | undefined;
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../data/queries", () => ({
  usePageRevisions: () => ({ data, isLoading: false, isError: false, refetch: () => {} }),
  useRestoreRevision: () => ({ mutate: () => {}, isPending: false }),
  useRevertActorRun: () => ({ mutate: () => {}, isPending: false }),
}));
vi.mock("../ui/toast", () => ({ notify: {} }));

const { HistoryPanel } = await import("./HistoryPanel");

afterEach(() => { data = undefined; document.body.innerHTML = ""; });

function render(): { host: HTMLElement; unmount: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(HistoryPanel, { pageId: "p1", canRestore: false, onCompare: () => {}, onClose: () => {} })); });
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}
const notice = (h: HTMLElement) => h.querySelector('[data-testid="history-retention-notice"]');

describe("history panel retention notice", () => {
  it("appears when the list said plan-hidden history exists", () => {
    data = { revisions: [], retentionLimited: true };
    const { host, unmount } = render();
    expect(notice(host)?.textContent).toBe("history.retentionLimited");
    unmount();
  });

  it("is absent when it did not", () => {
    data = { revisions: [], retentionLimited: false };
    const { host, unmount } = render();
    expect(notice(host)).toBeNull();
    unmount();
  });

  it("names no cutoff and no deletion time", () => {
    const text = en.history.retentionLimited;
    expect(text).toBe("Older revisions are not shown.");
    expect(text).not.toMatch(/\d|delet|days|remov|purg/i);
  });
});
