// @vitest-environment happy-dom
// CopyButton's toast says "Copied" by default, since it mostly copies non-link values. Callers copying
// a link pass the link wording.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
const success = vi.fn();
vi.mock("./toast", () => ({ notify: { success: (m: string) => success(m), error: vi.fn() } }));
const { CopyButton } = await import("./CopyButton");

let host: HTMLDivElement; let root: Root;
afterEach(() => { act(() => root.unmount()); host.remove(); success.mockReset(); });
const click = async (props: Record<string, unknown>) => {
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  act(() => root.render(createElement(CopyButton, { value: "secret", testId: "c", ...props } as never)));
  await act(async () => { (host.querySelector('[data-testid="c"]') as HTMLButtonElement).click(); });
};

describe("the copy toast says what was copied", () => {
  it("a secret or value shows the plain message", async () => {
    await click({});
    expect(success).toHaveBeenCalledWith("toast.copiedText");
    expect(success).not.toHaveBeenCalledWith("toast.copied");
  });
  it("a caller copying a link can say so", async () => {
    await click({ copiedMessage: "link!" });
    expect(success).toHaveBeenCalledWith("link!");
  });
});

describe("the plain wording exists and is not about a link", () => {
  it("ja / en", async () => {
    const ja = (await import("../i18n/locales/ja.json")).default as { toast: Record<string, string> };
    const en = (await import("../i18n/locales/en.json")).default as { toast: Record<string, string> };
    expect(ja.toast.copiedText).toBe("コピーしました");
    expect(en.toast.copiedText).toBe("Copied");
  });
});
