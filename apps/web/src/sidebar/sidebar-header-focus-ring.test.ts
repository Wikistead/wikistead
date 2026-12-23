// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { NewPageButton } = await import("./NewPageButton");

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("sidebar header controls show a keyboard focus ring", () => {
  it("the rendered new-page button carries a focus-visible ring", () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    act(() => {
      root = createRoot(host!);
      root.render(createElement(NewPageButton, { onClick: () => {} }));
    });
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="new-page"]');
    expect(btn).not.toBeNull();
    expect(btn!.className).toContain("focus-visible:ring-2");
    expect(btn!.className).toContain("focus-visible:ring-ring");
  });
});
