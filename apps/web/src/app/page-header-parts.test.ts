// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { layoutCrumbs, type Crumb } from "./Breadcrumbs";
import { peersFromStates } from "./PresenceFacepile";

const c = (id: string): Crumb => ({ id, label: id, to: `/p/${id}` });

describe("breadcrumb layout", () => {
  const space = { id: "space:s", label: "Space", to: "/spaces/s" };
  const cur = { id: "cur", label: "Current", to: null };

  it("shows a short trail in full", () => {
    const r = layoutCrumbs(space, [c("a"), c("b")], cur);
    expect(r.hidden).toEqual([]);
    expect([...r.head, ...r.tail].map((x) => x.id)).toEqual(["space:s", "a", "b", "cur"]);
  });

  it("collapses the middle of a long trail into one …, keeping first and last parent", () => {
    const r = layoutCrumbs(space, [c("a"), c("b"), c("c"), c("d")], cur);
    expect(r.head.map((x) => x.id)).toEqual(["space:s", "a"]);
    expect(r.hidden.map((x) => x.id)).toEqual(["b", "c"]);
    expect(r.tail.map((x) => x.id)).toEqual(["d", "cur"]);
  });

  it("compact (phones) folds every parent but keeps the space and the page", () => {
    const r = layoutCrumbs(space, [c("a"), c("b")], cur, true);
    expect(r.head.map((x) => x.id)).toEqual(["space:s"]);
    expect(r.hidden.map((x) => x.id)).toEqual(["a", "b"]);
    expect(r.tail.map((x) => x.id)).toEqual(["cur"]);
  });
});

describe("presence facepile peers", () => {
  const guests = new Set(["Guest", "ゲスト", "Gast"]);
  const states = new Map<number, Record<string, unknown>>([
    [1, { user: { name: "Me", color: "#111" } }],
    [2, { user: { name: "Bob", color: "#222" } }],
    [3, { user: { name: "Bob", color: "#222" } }], // same member, second tab
    [4, { user: { name: "Gast", color: "#333", picture: null } }],
    [5, { user: { name: "ゲスト", color: "#444" } }],
    [6, { user: { name: "Alice", color: "#555", picture: "https://x/a.png" } }],
    [7, { cursor: null }], // no user field yet
  ]);

  it("excludes self, collapses one member's tabs, keeps each guest, members first", () => {
    const peers = peersFromStates(states, 1, guests);
    expect(peers.map((p) => [p.name, p.guest])).toEqual([["Alice", false], ["Bob", false], ["Gast", true], ["ゲスト", true]]);
  });

  it("a member who happens to have a picture is never drawn as a guest", () => {
    const p = peersFromStates(new Map([[9, { user: { name: "Guest", color: "#1", picture: "https://x/g.png" } }]]), 1, guests);
    expect(p[0]!.guest).toBe(false);
  });
});
