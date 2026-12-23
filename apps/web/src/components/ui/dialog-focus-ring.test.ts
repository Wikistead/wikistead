// @vitest-environment happy-dom
// DialogContent replaces its suppressed outline with a focus-visible ring.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Dialog, DialogContent, DialogTitle } from "./dialog";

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

describe("DialogContent focus ring", () => {
  it("has outline-none and a focus-visible ring", () => {
    act(() => {
      root = createRoot(host);
      root.render(
        createElement(
          Dialog,
          { open: true },
          createElement(DialogContent, null, createElement(DialogTitle, null, "Title")),
        ),
      );
    });
    const content = document.body.querySelector('[data-slot="dialog-content"]');
    expect(content, "DialogContent must render while open").not.toBeNull();
    const cls = content!.className;
    expect(cls, "outline-none must still be there (nothing un-suppresses the default browser outline)").toContain("outline-none");
    expect(cls, "…but paired with a focus-visible ring, or the suppression has no replacement").toMatch(/focus-visible:ring-(\[3px\]|2)/);
    expect(cls).toContain("focus-visible:ring-ring");
  });
});
