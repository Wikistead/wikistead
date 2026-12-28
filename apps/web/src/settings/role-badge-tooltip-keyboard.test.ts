// @vitest-environment happy-dom
// GroupRolesMark and member-status StatusMark can be focused and toggled with Enter or Space.
import { describe, it, expect } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { GroupRolesMark } from "./GroupRolesMark";
import { MemberStatusIcons } from "./member-status";
import { TooltipProvider } from "../components/ui/tooltip";
import type { Member } from "../data/membersApi";

function renderGroupMark() {
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => {
    root.render(
      createElement(GroupRolesMark, {
        roles: [{ role: "editor", group: "Engineering", builtin: undefined, capabilities: ["view", "edit"] }],
        tierCaps: {},
      }),
    );
  });
  return { host, root };
}

describe("GroupRolesMark keyboard access", () => {
  it("survives roles arriving after an empty first render", () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const render = (roles: Parameters<typeof GroupRolesMark>[0]["roles"]) =>
      act(() => { root.render(createElement(GroupRolesMark, { roles, tierCaps: {} })); });
    render([]);
    render([{ role: "editor", group: "Engineering", builtin: undefined, capabilities: ["view"] }]);
    expect(host.querySelector('[data-testid="group-roles-mark"]')).not.toBeNull();
    act(() => root.unmount());
  });

  it("is a role=button, tabIndex=0 span", () => {
    const { host, root } = renderGroupMark();
    const mark = host.querySelector('[data-testid="group-roles-mark"]');
    expect(mark).not.toBeNull();
    expect(mark!.getAttribute("role")).toBe("button");
    expect(mark!.getAttribute("tabindex")).toBe("0");
    act(() => root.unmount());
  });

  it("opens the group-roles list on Enter", () => {
    const { host, root } = renderGroupMark();
    const mark = host.querySelector('[data-testid="group-roles-mark"]')!;
    expect(document.body.querySelector('[data-testid="group-roles-list"]')).toBeNull();
    act(() => { mark.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(document.body.querySelector('[data-testid="group-roles-list"]'), "Enter opens the list").not.toBeNull();
    act(() => root.unmount());
  });

  it("opens the list on Space", () => {
    const { host, root } = renderGroupMark();
    const mark = host.querySelector('[data-testid="group-roles-mark"]')!;
    act(() => { mark.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })); });
    expect(document.body.querySelector('[data-testid="group-roles-list"]')).not.toBeNull();
    act(() => root.unmount());
  });

  it("ignores other keys such as Tab", () => {
    const { host, root } = renderGroupMark();
    const mark = host.querySelector('[data-testid="group-roles-mark"]')!;
    act(() => { mark.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
    expect(document.body.querySelector('[data-testid="group-roles-list"]')).toBeNull();
    act(() => root.unmount());
  });
});

const base = { identitySource: "local", hasPassword: true, deactivatedAt: null, pendingScimRemovalAt: null } as const;

function renderStatusMark() {
  const host = document.createElement("div");
  const root = createRoot(host);
  const member = { sub: "s", ...base } as unknown as Member;
  act(() => {
    root.render(createElement(TooltipProvider, null, createElement(MemberStatusIcons, { member })));
  });
  return { host, root };
}

describe("StatusMark keyboard access", () => {
  it("is a role=button, tabIndex=0 span", () => {
    const { host, root } = renderStatusMark();
    const mark = host.querySelector('[data-testid="member-status-local"]');
    expect(mark).not.toBeNull();
    expect(mark!.getAttribute("role")).toBe("button");
    expect(mark!.getAttribute("tabindex")).toBe("0");
    act(() => root.unmount());
  });

  it("toggles its tooltip with Enter and Space", () => {
    const { host, root } = renderStatusMark();
    const mark = host.querySelector('[data-testid="member-status-local"]')!;
    expect(mark.getAttribute("data-state")).toBe("closed");
    act(() => { mark.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(mark.getAttribute("data-state")).not.toBe("closed");
    act(() => { mark.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })); });
    expect(mark.getAttribute("data-state")).toBe("closed");
    act(() => root.unmount());
  });

  it("does not toggle on other keys such as Tab", () => {
    const { host, root } = renderStatusMark();
    const mark = host.querySelector('[data-testid="member-status-local"]')!;
    act(() => { mark.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
    expect(mark.getAttribute("data-state")).toBe("closed");
    act(() => root.unmount());
  });
});
