import { describe, it, expect, vi } from "vitest";
import { makeMacroPresence, coOccupantClientIDs, isIslandCoOccupied, isPeerEditingIsland, type AwarenessLike } from "./macro-presence";

// Macro presence over a fake awareness: peer filtering, set() leaving other fields alone, and
// subscribe/unsubscribe.
function fakeAwareness(clientID: number, states: Record<number, Record<string, unknown>>): AwarenessLike & {
  fields: Record<string, unknown>; listeners: Set<() => void>;
} {
  const fields: Record<string, unknown> = {};
  const listeners = new Set<() => void>();
  return {
    clientID,
    fields,
    listeners,
    setLocalStateField(field, value) { fields[field] = value; },
    getStates() { return new Map(Object.entries(states).map(([k, v]) => [Number(k), v])); },
    on(_e, cb) { listeners.add(cb); },
    off(_e, cb) { listeners.delete(cb); },
  };
}

describe("makeMacroPresence", () => {
  it("peers() excludes self and returns remote editors with a macroEdit anchor and user", () => {
    const aw = fakeAwareness(1, {
      1: { macroEdit: "100", user: { name: "me", color: "#111" } }, // self: excluded
      2: { macroEdit: "250", user: { name: "Ann", color: "#f00" } }, // included
      3: { user: { name: "Bob", color: "#0f0" } }, // not editing a macro: excluded
      4: { macroEdit: "300" }, // no user info: excluded
    });
    const peers = makeMacroPresence(aw).peers();
    expect(peers).toEqual([{ anchor: "250", name: "Ann", color: "#f00" }]);
  });

  it("set() and clear() leave the user and cursor fields intact", () => {
    // Overwriting yCollab's fields would stop remote carets from syncing.
    const aw = fakeAwareness(1, {});
    aw.setLocalStateField("user", { name: "me", color: "#111" });
    aw.setLocalStateField("cursor", { anchor: 5, head: 5 });
    const p = makeMacroPresence(aw);
    p.set("42");
    expect(aw.fields["macroEdit"]).toBe("42");
    expect(aw.fields["user"]).toEqual({ name: "me", color: "#111" });
    expect(aw.fields["cursor"]).toEqual({ anchor: 5, head: 5 });
    p.set(null);
    expect(aw.fields["macroEdit"]).toBeNull();
    expect(aw.fields["user"]).toEqual({ name: "me", color: "#111" });
    expect(aw.fields["cursor"]).toEqual({ anchor: 5, head: 5 });
  });

  it("subscribe() registers a change listener and the returned handle removes it", () => {
    const aw = fakeAwareness(1, {});
    const cb = vi.fn();
    const off = makeMacroPresence(aw).subscribe(cb);
    expect(aw.listeners.has(cb)).toBe(true);
    off();
    expect(aw.listeners.has(cb)).toBe(false);
  });
});

describe("coOccupantClientIDs / isIslandCoOccupied", () => {
  it("returns the client IDs, including self, publishing a given island anchor", () => {
    const aw = fakeAwareness(1, {
      1: { macroEdit: "42", user: { name: "me" } }, // self, in island 42
      2: { macroEdit: "42", user: { name: "Ann" } }, // same island
      3: { macroEdit: "99", user: { name: "Bob" } }, // different island
      4: { user: { name: "Cara" } }, // no island
    });
    expect(coOccupantClientIDs(aw, "42").sort()).toEqual([1, 2]);
    expect(coOccupantClientIDs(aw, "99")).toEqual([3]); // only Bob
    expect(coOccupantClientIDs(aw, "7")).toEqual([]); // nobody in island 7
  });

  it("isIslandCoOccupied is true only with two or more occupants", () => {
    // self only
    const alone = fakeAwareness(1, { 1: { macroEdit: "42", user: { name: "me" } } });
    expect(isIslandCoOccupied(alone, "42")).toBe(false);
    // self and one peer in the same island
    const shared = fakeAwareness(1, {
      1: { macroEdit: "42", user: { name: "me" } },
      2: { macroEdit: "42", user: { name: "Ann" } },
    });
    expect(isIslandCoOccupied(shared, "42")).toBe(true);
    // peers in a different island do not count
    expect(isIslandCoOccupied(shared, "99")).toBe(false);
  });

  it("isPeerEditingIsland is true only when another client is on the macro", () => {
    // self alone
    const alone = fakeAwareness(1, { 1: { macroEdit: "42", user: { name: "me" } } });
    expect(isPeerEditingIsland(alone, "42")).toBe(false);
    // another client on the same macro
    const withPeer = fakeAwareness(1, {
      1: { macroEdit: "42", user: { name: "me" } },
      2: { macroEdit: "42", user: { name: "Ann" } },
    });
    expect(isPeerEditingIsland(withPeer, "42")).toBe(true);
    // a peer on a different macro
    expect(isPeerEditingIsland(withPeer, "99")).toBe(false);
  });
});
