// @vitest-environment happy-dom
// OverflowMenu `group` separators and one level of `children` submenu, driven by keyboard only.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { OverflowMenu, separatorBefore, type OverflowItem } from "./OverflowMenu";

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

let root: Root | undefined;
afterEach(() => { act(() => { root?.unmount(); }); root = undefined; document.body.innerHTML = ""; });

const ITEMS: OverflowItem[] = [
  { value: "rename", label: "Rename", group: "edit", testId: "it-rename" },
  { value: "duplicate", label: "Duplicate", group: "edit", testId: "it-duplicate" },
  {
    value: "export", label: "Export", group: "io", testId: "it-export",
    children: [
      { value: "export-md", label: "Markdown", testId: "it-export-md" },
      { value: "export-html", label: "HTML", testId: "it-export-html" },
    ],
  },
  { value: "trash", label: "Move to trash", group: "danger", danger: true, testId: "it-trash" },
];

function key(el: Element, k: string) {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
}

async function mount(onSelect: (v: string) => void) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { root = createRoot(host); root.render(createElement(OverflowMenu, { items: ITEMS, onSelect, testId: "m" })); });
  const trigger = document.querySelector<HTMLElement>('[data-testid="m-trigger"]')!;
  trigger.focus();
  await act(async () => { key(trigger, "Enter"); await flush(); });
  const menu = document.querySelector('[data-testid="m"]');
  expect(menu, "Enter on the trigger opens the menu").not.toBeNull();
  return menu!;
}

describe("separatorBefore (pure)", () => {
  it("draws a separator only where the group changes, never first", () => {
    expect(separatorBefore([{ group: "a" }, { group: "a" }, { group: "b" }, {}, {}])).toEqual([false, false, true, true, false]);
    expect(separatorBefore([{}, {}])).toEqual([false, false]);
  });
});

describe("OverflowMenu groups and submenu", () => {
  it("renders one separator between each pair of differing groups", async () => {
    const menu = await mount(vi.fn());
    const seps = menu.querySelectorAll('[role="separator"]');
    expect(seps.length).toBe(2); // edit | io | danger
    // the separators sit right before the first item of the next block
    expect(seps[0]!.nextElementSibling?.getAttribute("data-testid")).toBe("it-export");
    expect(seps[1]!.nextElementSibling?.getAttribute("data-testid")).toBe("it-trash");
  });

  it("the parent of a submenu is a trigger, not a selectable item", async () => {
    const menu = await mount(vi.fn());
    const exp = menu.querySelector('[data-testid="it-export"]')!;
    expect(exp.getAttribute("aria-haspopup")).toBe("menu");
    expect(menu.querySelector('[data-testid="it-export-md"]'), "children are not rendered until the submenu opens").toBeNull();
  });

  it("drives the submenu by keyboard (ArrowDown, ArrowRight to open, Enter to select)", async () => {
    const onSelect = vi.fn();
    const menu = await mount(onSelect);
    const exp = menu.querySelector<HTMLElement>('[data-testid="it-export"]')!;
    // Walk down with the arrow keys from wherever Radix put focus on open, until the trigger has it.
    for (let i = 0; i < 4 && document.activeElement !== exp; i++) {
      await act(async () => { key(document.activeElement ?? menu, "ArrowDown"); await flush(); });
    }
    expect(document.activeElement, "ArrowDown reaches the submenu trigger").toBe(exp);
    await act(async () => { key(exp, "ArrowRight"); await flush(); await flush(); });
    expect(exp.getAttribute("aria-expanded"), "ArrowRight opens the submenu").toBe("true");
    const sub = document.querySelector('[data-testid="it-export-submenu"]')!;
    expect(sub).not.toBeNull();
    const md = sub.querySelector<HTMLElement>('[data-testid="it-export-md"]')!;
    if (document.activeElement !== md) {
      await act(async () => { key(document.activeElement ?? sub, "ArrowDown"); await flush(); });
    }
    expect(document.activeElement, "focus moves into the submenu").toBe(md);
    await act(async () => { key(md, "Enter"); await flush(); });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("export-md");
  });

  it("closes the submenu with ArrowLeft and returns focus to its trigger", async () => {
    const menu = await mount(vi.fn());
    const exp = menu.querySelector<HTMLElement>('[data-testid="it-export"]')!;
    exp.focus();
    await act(async () => { key(exp, "ArrowRight"); await flush(); await flush(); });
    const sub = document.querySelector<HTMLElement>('[data-testid="it-export-submenu"]')!;
    expect(sub).not.toBeNull();
    await act(async () => { key(document.activeElement ?? sub, "ArrowLeft"); await flush(); });
    expect(exp.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(exp);
  });
});

describe("every entry is announced as a menu item", () => {
  it("keeps the menu item role on plain entries, and the checkbox role on toggles", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const items: OverflowItem[] = [{ value: "a", label: "A" }, { value: "b", label: "B", checked: true }];
    await act(async () => { root = createRoot(host); root.render(createElement(OverflowMenu, { items, onSelect: vi.fn(), testId: "m" })); });
    await act(async () => { key(document.querySelector('[data-testid="m-trigger"]')!, "Enter"); await flush(); });
    const roles = Array.from(document.querySelector('[data-testid="m"]')!.children).map((el) => el.getAttribute("role"));
    expect(roles).toEqual(["menuitem", "menuitemcheckbox"]);
  });
});
