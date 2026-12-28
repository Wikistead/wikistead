// @vitest-environment happy-dom
// A copy reports success only after the text reached the clipboard. On plain http there is no
// `navigator.clipboard`, and the write can also be refused.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
const success = vi.fn();
const error = vi.fn();
vi.mock("./toast", () => ({ notify: { success: (m: string) => success(m), error: (m: string) => error(m) } }));
const { CopyButton } = await import("./CopyButton");

const setClipboard = (value: unknown) => Object.defineProperty(navigator, "clipboard", { value, configurable: true });
const setExecCommand = (value: unknown) => Object.defineProperty(document, "execCommand", { value, configurable: true });

afterEach(() => { success.mockReset(); error.mockReset(); document.body.innerHTML = ""; });

async function click() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(createElement(CopyButton, { value: "secret", testId: "c" })));
  await act(async () => { (host.querySelector('[data-testid="c"]') as HTMLButtonElement).click(); });
  act(() => root.unmount());
}

describe("copy feedback", () => {
  it("a refused write is reported as a failure", async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error("denied")) });
    setExecCommand(() => false);
    await click();
    expect(success).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("no clipboard API and no working fallback is reported as a failure", async () => {
    setClipboard(undefined);
    setExecCommand(() => false);
    await click();
    expect(success).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("without the clipboard API, the copy event carries the text", async () => {
    setClipboard(undefined);
    const written: Record<string, string> = {};
    setExecCommand(() => {
      const e = new Event("copy", { cancelable: true, bubbles: true });
      Object.defineProperty(e, "clipboardData", { value: { setData: (type: string, v: string) => { written[type] = v; } } });
      document.body.dispatchEvent(e);
      return true;
    });
    await click();
    expect(written["text/plain"]).toBe("secret");
    expect(success).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });

  it("success waits for the write", async () => {
    let finish!: () => void;
    setClipboard({ writeText: vi.fn(() => new Promise<void>((r) => { finish = r; })) });
    await click();
    expect(success).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(success).toHaveBeenCalledTimes(1);
  });
});
