// @vitest-environment happy-dom
// The space "public on the web" field always renders, even when the workspace switch is off or
// unreadable (as for non-admins, who read it from GET /public-surface). With the switch off it says
// why, cannot be turned on (a public space can still be turned off), and links admins to the admin tab
// or tells others to ask an admin. With the switch on it is just the toggle.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
const toasts: string[] = [];
vi.mock("../ui/toast", () => ({ notify: { success: (m: string) => { toasts.push(`ok:${m}`); }, error: (m: string) => { toasts.push(`err:${m}`); } } }));
let isAdmin = true;
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ isAdmin, token: "" }) }));

type Q<T> = { data: T | undefined; isLoading: boolean; isError: boolean; refetch: () => void };
const ok = <T,>(data: T): Q<T> => ({ data, isLoading: false, isError: false, refetch: () => {} });
let surface: Q<boolean>;
let spacePublic: Q<boolean>;
let setPublicFails: number | null = null;
const calls: string[] = [];
vi.mock("../data/queries", () => ({
  useWorkspacePublicSurface: () => surface,
  useSpacePublic: () => spacePublic,
  useSetSpacePublic: () => ({
    isPending: false,
    mutate: (v: boolean, opts?: { onSuccess?: () => void; onError?: (e: unknown) => void }) => {
      calls.push(`setPublic(${v})`);
      if (setPublicFails) opts?.onError?.(Object.assign(new Error("x"), { status: setPublicFails }));
      else opts?.onSuccess?.();
    },
  }),
}));

const { SpacePublicField } = await import("./SpacePublicField");

let host: HTMLDivElement;
let root: Root;
const $ = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const render = () => act(() => {
  root = createRoot(host);
  root.render(createElement(MemoryRouter, null, createElement(SpacePublicField, { spaceId: "s1" })));
});
const toggle = () => $("space-public-toggle") as HTMLButtonElement;

beforeEach(() => {
  isAdmin = true;
  surface = ok(true);
  spacePublic = ok(false);
  setPublicFails = null;
  calls.length = 0;
  toasts.length = 0;
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("the space's public-on-the-web field", () => {
  it("shows only the toggle to an admin when the switch is on", () => {
    render();
    expect($("space-public-section")).not.toBeNull();
    expect(toggle().disabled).toBe(false);
    expect($("space-public-surface-off")).toBeNull();
    expect($("space-public-ask-admin")).toBeNull();
    act(() => { toggle().click(); });
    expect(calls).toEqual(["setPublic(true)"]);
  });

  it("with the switch off, explains to an admin, links to the admin tab and stays disabled", () => {
    surface = ok(false);
    render();
    expect($("space-public-section"), "the field renders with the switch off").not.toBeNull();
    expect(toggle().disabled).toBe(true);
    expect($("space-public-surface-off")!.textContent).toContain("spaceSettings.publicSurfaceOff");
    const link = $("space-public-surface-link") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/admin/public");
    expect(link.textContent).toBe("spaceSettings.publicSurfaceOpenAdmin");
  });

  it("lets an admin take a still-public space off the web when the switch is off", () => {
    surface = ok(false);
    spacePublic = ok(true);
    render();
    expect(toggle().disabled).toBe(false);
    act(() => { toggle().click(); });
    expect(calls).toEqual(["setPublic(false)"]);
  });

  it("offers a retry instead of claiming off when the admin's switch read failed", () => {
    surface = { data: undefined, isLoading: false, isError: true, refetch: () => {} };
    render();
    expect(toggle().disabled).toBe(true);
    expect($("space-public-surface-failed")).not.toBeNull();
    expect($("space-public-surface-off")).toBeNull();
  });

  it("tells a non-admin to ask an admin when the switch is off", () => {
    isAdmin = false;
    surface = ok(false);
    render();
    expect($("space-public-section"), "the field renders for a space manager who is not an admin").not.toBeNull();
    expect(toggle().disabled).toBe(true);
    expect($("space-public-surface-off")!.textContent).toContain("spaceSettings.publicSurfaceOff");
    expect($("space-public-ask-admin")!.textContent).toBe("spaceSettings.publicSurfaceAskAdmin");
    expect($("space-public-surface-link")).toBeNull();
  });

  it("lets a non-admin use the toggle when the switch is on and explains a 403", () => {

    isAdmin = false;
    render();
    expect(toggle().disabled).toBe(false);
    expect($("space-public-surface-off")).toBeNull();
    setPublicFails = 403;
    act(() => { toggle().click(); });
    expect(toasts).toEqual(["err:spaceSettings.publicErrorSurfaceAskAdmin"]);
  });

  // A refusal that is not the switch says why through the problem-code table instead of "something went wrong".
  it("any other refusal is worded by the problem-code table", () => {
    render();
    setPublicFails = 429;
    act(() => { toggle().click(); });
    expect(toasts).toEqual(["err:errors.rateLimited"]);
  });
});
