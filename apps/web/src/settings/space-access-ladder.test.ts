// @vitest-environment happy-dom
// The space ladder's first two rungs (invited only, or everyone in the workspace at a preset up to
// Can edit) as one choice written through the workspace-access route. Personal spaces stay on rung 1,
// and a failed read is not shown as rung 1.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import ja from "../i18n/locales/ja.json";

let state: { data?: { level: string | null; personal: boolean }; isError?: boolean } = {};
const writes: unknown[] = [];
vi.mock("../data/queries", () => ({
  useSpaceWorkspaceAccess: () => ({ ...state, refetch: vi.fn() }),
  useSetSpaceWorkspaceAccess: () => ({ mutate: (v: unknown) => writes.push(v), isPending: false }),
}));
vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { SpaceAccessLadder, WORKSPACE_LEVELS } = await import("./SpaceAccessLadder");

let root: Root | null = null;
let host: HTMLElement | null = null;
function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host!); root.render(createElement(SpaceAccessLadder, { spaceId: "s1" })); });
  return host;
}
afterEach(() => { act(() => root?.unmount()); host?.remove(); writes.length = 0; state = {}; });
const q = (id: string) => host!.querySelector(`[data-testid="${id}"]`);
const click = (el: Element | null) => act(() => { (el as HTMLElement).click(); });

describe("the space ladder's rung 1/2 choice", () => {
  it("rung 2 offers presets up to Can edit only", () => {

    expect([...WORKSPACE_LEVELS]).toEqual(["view", "comment", "edit"]);
  });

  it("a space on rung 1 reads as rung 1, and choosing rung 2 writes view (the weakest preset)", () => {
    state = { data: { level: null, personal: false } };
    render();
    expect(q("space-access-rung-invited")?.getAttribute("aria-checked")).toBe("true");
    expect(q("space-access-workspace-level")).toBeNull();
    click(q("space-access-rung-workspace"));
    expect(writes).toEqual(["view"]);
  });

  it("shows the preset for a space on rung 2 and writes null when rung 1 is chosen", () => {
    state = { data: { level: "comment", personal: false } };
    render();
    expect(q("space-access-rung-workspace")?.getAttribute("aria-checked")).toBe("true");
    expect(q("space-access-workspace-level")).toBeTruthy();
    click(q("space-access-rung-invited"));
    expect(writes).toEqual([null]);
  });

  it("a personal space is held on rung 1", () => {
    state = { data: { level: null, personal: true } };
    render();
    expect(q("space-access-personal")).toBeTruthy();
    expect((q("space-access-rung-workspace") as HTMLButtonElement).disabled).toBe(true);
  });

  it("a failed read is not drawn as rung 1", () => {
    state = { isError: true };
    render();
    expect(q("space-access-ladder-failed")).toBeTruthy();
    expect(q("space-access-rung-invited")).toBeNull();
  });

  it("the rung names use the agreed wording", () => {
    expect(ja.generalAccess.invited).toBe("招待した人だけ");
    expect(ja.generalAccess.workspace).toBe("ワークスペースの全員");
    expect(ja.shareAccess.accessInvited).toBe("招待した人だけ");
    expect(ja.shareAccess.accessSpace).toBe("{{space}} と同じ");
  });
});
