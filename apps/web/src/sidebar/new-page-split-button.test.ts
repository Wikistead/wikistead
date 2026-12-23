// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { NewPageSplitButton } = await import("./NewPageButton");

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

function render(onNew = vi.fn(), onFromTemplate = vi.fn()) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(createElement(NewPageSplitButton, { onNew, onFromTemplate }));
  });
  return { host, onNew, onFromTemplate };
}

describe("NewPageSplitButton", () => {
  it("is one labelled, outlined group of main half, divider and chevron half, in that order", () => {
    const { host } = render();
    const group = host.querySelector<HTMLElement>('[data-testid="new-page-split"]')!;
    expect(group.getAttribute("role")).toBe("group");
    expect(group.getAttribute("aria-label")).toBe("sidebar.newPage");
    expect(group.className).toMatch(/(^| )border( |$)/);
    expect(Array.from(group.children).map((c) => c.getAttribute("data-testid")))
      .toEqual(["new-page", "new-page-split-divider", "new-page-from-template"]);
  });

  it("each half has its own label and keyboard focus ring", () => {
    const { host } = render();
    const main = host.querySelector<HTMLButtonElement>('[data-testid="new-page"]')!;
    const chevron = host.querySelector<HTMLButtonElement>('[data-testid="new-page-from-template"]')!;
    expect(main.getAttribute("aria-label")).toBe("sidebar.newPage");
    expect(chevron.getAttribute("aria-label")).toBe("sidebar.newFromTemplate");
    for (const b of [main, chevron]) {
      expect(b.tagName).toBe("BUTTON");
      expect(b.className).toContain("focus-visible:ring-2");
    }
  });

  it("fires onNew only from the main half and onFromTemplate only from the chevron", () => {
    const { host, onNew, onFromTemplate } = render();
    act(() => { host.querySelector<HTMLButtonElement>('[data-testid="new-page"]')!.click(); });
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onFromTemplate).not.toHaveBeenCalled();
    act(() => { host.querySelector<HTMLButtonElement>('[data-testid="new-page-from-template"]')!.click(); });
    expect(onFromTemplate).toHaveBeenCalledTimes(1);
    expect(onNew).toHaveBeenCalledTimes(1);
  });
});
