// @vitest-environment happy-dom
// Select and ChoiceMenu triggers are nowrap, so they cap at their container's width and truncate, and
// the scroll containers around them clip sideways overflow instead of scrolling.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
const { ChoiceMenu } = await import("./ChoiceMenu");
const { Select, SelectTrigger, SelectValue } = await import("../components/ui/select");

let host: HTMLDivElement; let root: Root;
afterEach(() => { act(() => root.unmount()); host.remove(); });
const mount = (el: ReturnType<typeof createElement>) => {
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  act(() => root.render(el));
};
const cls = (el: Element | null) => (el?.getAttribute("class") ?? "").split(/\s+/);

describe("choice triggers cap at their container", () => {
  it("caps the ChoiceMenu trigger with max-w-full + min-w-0 and truncates the label", () => {
    mount(createElement(ChoiceMenu, { value: "a", options: [{ value: "a", label: "A very long label" }], onChange: () => {}, testId: "cm" } as never));
    const trigger = host.querySelector('[data-testid="cm"]');
    expect(cls(trigger)).toEqual(expect.arrayContaining(["max-w-full", "min-w-0"]));
    expect(cls(trigger?.querySelector("span.truncate") ?? null)).toContain("truncate");
  });
  it("caps the Select trigger with max-w-full + min-w-0 even though it is w-fit/nowrap", () => {
    mount(createElement(Select, { value: "a" }, createElement(SelectTrigger, { "data-testid": "sel" } as never, createElement(SelectValue))));
    const c = cls(host.querySelector('[data-testid="sel"]'));
    expect(c).toEqual(expect.arrayContaining(["max-w-full", "min-w-0"]));
  });
});
