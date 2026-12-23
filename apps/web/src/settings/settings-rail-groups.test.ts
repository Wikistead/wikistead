// @vitest-environment happy-dom
// Settings rail section headings, the cross-link between account settings and the admin console, the
// content widths, and which tab a console opens on.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { SettingsShell, SettingsPane, landingTab } = await import("./SettingsShell");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (window as unknown as { matchMedia: typeof window.matchMedia }).matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
});

function render(props: Record<string, unknown>) {
  act(() => {
    root = createRoot(host);
    root.render(createElement(MemoryRouter, { initialEntries: ["/admin/a"] },
      createElement(SettingsShell, { title: "Admin", children: createElement("div"), ...props } as never)));
  });
}

/** The rail, top to bottom, as "# heading" / "tab" lines. */
function railOutline(): string[] {
  return Array.from(host.querySelectorAll('[data-testid="settings-rail-group"], [data-testid^="settings-tab-"]'))
    .map((el) => (el.getAttribute("data-testid") === "settings-rail-group" ? `# ${el.textContent}` : el.getAttribute("data-testid")!.replace("settings-tab-", "")));
}

describe("rail section headings", () => {
  it("draws one heading per run of a group, before its first tab", () => {
    render({ tabs: [
      { key: "a", label: "A", to: "/admin/a", group: "One" },
      { key: "b", label: "B", to: "/admin/b", group: "One" },
      { key: "c", label: "C", to: "/admin/c", group: "Two" },
    ] });
    expect(railOutline()).toEqual(["# One", "a", "b", "# Two", "c"]);
    const headings = host.querySelectorAll('[data-testid="settings-rail-group"]');
    expect(headings[0]!.className, "no top margin on the first group").not.toContain("mt-3");
    expect(headings[1]!.className, "top margin on later groups").toContain("mt-3");
    // Same style as the rail title, except the title is not uppercased (it shows a user-given name).
    const title = host.querySelector('[data-testid="settings-rail-title"]')!;
    const classes = (c: string) => c.split(/\s+/).filter((x) => x && x !== "mt-3" && x !== "uppercase" && x !== "normal-case").sort();
    expect(classes(title.className)).toEqual(classes(headings[1]!.className));
    expect(headings[1]!.className).toContain("uppercase");
    expect(title.className).toContain("normal-case");
    expect(title.className).not.toMatch(/\buppercase\b/);
  });

  it("labels each group by its heading for assistive tech", () => {
    render({ tabs: [
      { key: "a", label: "A", to: "/admin/a", group: "One" },
      { key: "b", label: "B", to: "/admin/b", group: "One" },
      { key: "c", label: "C", to: "/admin/c", group: "Two" },
    ] });
    const groups = Array.from(host.querySelectorAll('[role="group"]'));
    expect(groups).toHaveLength(2);
    const summary = groups.map((g) => {
      const labelId = g.getAttribute("aria-labelledby");
      const label = labelId ? document.getElementById(labelId)?.textContent : null;
      const tabs = Array.from(g.querySelectorAll('[data-testid^="settings-tab-"]')).map((el) => el.getAttribute("data-testid"));
      return { label, tabs };
    });
    expect(summary).toEqual([
      { label: "One", tabs: ["settings-tab-a", "settings-tab-b"] },
      { label: "Two", tabs: ["settings-tab-c"] },
    ]);
    const ids = groups.map((g) => g.getAttribute("aria-labelledby"));
    expect(new Set(ids).size, "heading ids are unique").toBe(2);
  });

  it("draws no heading for an empty group or ungrouped tabs", () => {
    render({ tabs: [
      { key: "a", label: "A", to: "/admin/a" },
      { key: "c", label: "C", to: "/admin/c", group: "Two" },
    ] });
    expect(railOutline()).toEqual(["a", "# Two", "c"]);
  });
});

describe("cross-link between consoles", () => {
  it("renders only when the caller passes one", () => {
    render({ tabs: [{ key: "a", label: "A", to: "/admin/a" }] });
    expect(host.querySelector('[data-testid="settings-cross-link"]')).toBeNull();
  });

  it("links where the caller says", () => {
    render({ tabs: [{ key: "a", label: "A", to: "/admin/a" }], crossLink: { to: "/settings/account", label: "Account settings" } });
    const link = host.querySelector<HTMLAnchorElement>('[data-testid="settings-cross-link"]');
    expect(link?.getAttribute("href")).toBe("/settings/account");
    expect(link?.textContent).toContain("Account settings");
  });
});

describe("content frame", () => {
  it("uses px-10 py-8 desktop padding for every tab", () => {
    render({ tabs: [{ key: "a", label: "A", to: "/admin/a" }] });
    const section = host.querySelector('[data-testid="settings-content"]')!;
    expect(section.className).toContain("px-10");
    expect(section.className).toContain("py-8");
    expect(section.className).not.toContain("p-6");
  });

  it("draws `page` at 720px and `wide` at 920px", () => {
    act(() => {
      root = createRoot(host);
      root.render(createElement("div", null,
        createElement(SettingsPane, { width: "page", title: "F", testId: "f" }),
        createElement(SettingsPane, { width: "wide", title: "W", testId: "w" })));
    });
    const f = host.querySelector('[data-testid="f"]')!;
    const w = host.querySelector('[data-testid="w"]')!;
    expect(f.getAttribute("data-settings-pane")).toBe("page");
    expect(f.className).toContain("max-w-[720px]");
    expect(w.getAttribute("data-settings-pane")).toBe("wide");
    expect(w.className).toContain("max-w-[920px]");
  });
});

describe("landingTab", () => {
  const tabs = [{ key: "branding" }, { key: "domains" }, { key: "members" }, { key: "api" }];
  it("prefers the preferred tab when it is available", () => {
    expect(landingTab(tabs, ["branding", "domains", "members", "api"], "members")?.key).toBe("members");
  });
  it("otherwise picks the first available tab in rail order", () => {
    expect(landingTab(tabs, ["api", "domains"], "members")?.key).toBe("domains");
  });
  it("never opens a tab the server did not list", () => {
    expect(landingTab(tabs, [], "members")).toBeUndefined();
  });
});
