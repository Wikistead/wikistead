// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useNotLiveToast } from "./useNotLiveToast";
import { notify } from "../ui/toast";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { persistent: vi.fn(), dismiss: vi.fn() } }));

function Harness({ id }: { id: string }) {
  useNotLiveToast(id, "at-capacity", false);
  return null;
}

let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); });
});
afterEach(() => { act(() => root.unmount()); });

const render = (id: string) => act(() => { root.render(createElement(Harness, { id })); });

describe("at-capacity wording depends on the toast id's audience", () => {
  it("uses the guest body key for a guest id", () => {
    render("notlive:guest:p1");
    expect(notify.persistent).toHaveBeenCalledWith(
      "notlive:guest:p1", "collab.notSaving.atCapacityTitle", "collab.notSaving.atCapacityGuest",
    );
  });

  it("uses the member body key for a member id", () => {
    render("notlive:member:p1");
    expect(notify.persistent).toHaveBeenCalledWith(
      "notlive:member:p1", "collab.notSaving.atCapacityTitle", "collab.notSaving.atCapacity",
    );
  });

  it("falls back to the member key for an id without the guest prefix", () => {
    // Matches notlive-capacity.test.ts, which uses the id "notlive:cap".
    render("notlive:cap");
    expect(notify.persistent).toHaveBeenCalledWith(
      "notlive:cap", "collab.notSaving.atCapacityTitle", "collab.notSaving.atCapacity",
    );
  });
});
