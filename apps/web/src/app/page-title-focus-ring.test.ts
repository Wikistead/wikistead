// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { PageTitle } = await import("./PageTitle");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
});

describe("page title rename focus ring", () => {
  it("the rename textarea has a focus-visible ring", () => {
    act(() => {
      root = createRoot(host);
      root.render(createElement(PageTitle, { title: "My page", onRename: () => {} }));
    });
    const staticTitle = host.querySelector<HTMLButtonElement>('[data-testid="page-title"]')!;
    act(() => { staticTitle.click(); });

    const input = host.querySelector('[data-testid="page-title-input"]');
    expect(input, "rename textarea missing after click").not.toBeNull();
    const cls = (input as HTMLElement).className;
    expect(cls).toContain("outline-none");
    expect(cls, "focus-visible ring missing").toContain("focus-visible:ring-[3px]");
    expect(cls).toContain("focus-visible:ring-ring/50");
    expect(cls).toContain("focus-visible:border-[var(--accent)]");
  });

  it("a read-only title never renders the textarea", () => {
    act(() => {
      root = createRoot(host);
      root.render(createElement(PageTitle, { title: "Read only" }));
    });
    expect(host.querySelector('[data-testid="page-title-input"]')).toBeNull();
  });
});
