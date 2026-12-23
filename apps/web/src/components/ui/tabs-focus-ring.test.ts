// @vitest-environment happy-dom
// TabsContent replaces its suppressed outline with a focus-visible ring, like TabsTrigger.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "./tabs";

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

describe("TabsContent focus ring", () => {
  it("has outline-none and a focus-visible ring", () => {
    act(() => {
      root = createRoot(host);
      root.render(
        createElement(
          Tabs,
          { defaultValue: "a" },
          createElement(TabsList, null, createElement(TabsTrigger, { value: "a" }, "A")),
          createElement(TabsContent, { value: "a" }, "panel A"),
        ),
      );
    });
    const panel = host.querySelector('[data-slot="tabs-content"]');
    expect(panel, "TabsContent must render its active panel").not.toBeNull();
    const cls = panel!.className;
    expect(cls, "the default outline is removed").toContain("focus-visible:outline-none");
    expect(cls, "a focus-visible ring replaces the outline").toContain("focus-visible:ring-[3px]");
    expect(cls).toContain("focus-visible:ring-ring/50");
  });
});
