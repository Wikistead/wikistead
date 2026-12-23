import { describe, it, expect } from "vitest";
import * as Y from "yjs";
import { shouldSeed, seedEphemeralBodyOnce, ephemeralBody, isSeeded } from "./ephemeral-island";

// Seeding the shared island body. Y.Text is an append type, so two seeders would double the text;
// covers the single-seeder election and the seeded flag against real synced Y.Docs.

// Fix the clientID before any content so the election is deterministic.
function docWithClientID(id: number): Y.Doc {
  const d = new Y.Doc();
  d.clientID = id;
  return d;
}

describe("shouldSeed (single-seeder election)", () => {
  it("elects the lowest clientID present", () => {
    expect(shouldSeed(5, [5, 9])).toBe(true); // lowest
    expect(shouldSeed(9, [5, 9])).toBe(false); // not lowest
    expect(shouldSeed(3, [3, 5, 9])).toBe(true);
    expect(shouldSeed(5, [3, 5, 9])).toBe(false);
  });

  it("elects no one on an empty roster", () => {
    expect(shouldSeed(5, [])).toBe(false);
  });
});

describe("seedEphemeralBodyOnce", () => {
  it("seeds an empty body once and sets the flag", () => {
    const doc = docWithClientID(5);
    expect(seedEphemeralBodyOnce(doc, 5, [5, 9], "graph TD")).toBe(true);
    expect(ephemeralBody(doc).toString()).toBe("graph TD");
    expect(isSeeded(doc)).toBe(true);
  });

  it("does not seed from a peer that was not elected", () => {
    const doc = docWithClientID(9);
    expect(seedEphemeralBodyOnce(doc, 9, [5, 9], "graph TD")).toBe(false);
    expect(ephemeralBody(doc).toString()).toBe("");
    expect(isSeeded(doc)).toBe(false);
  });

  it("does not re-seed for a late joiner", () => {
    const doc = docWithClientID(3); // would be the new min, but the body is already seeded
    doc.getMap("meta").set("seeded", true);
    doc.getText("body").insert(0, "graph TD"); // the already-synced seeded body
    expect(seedEphemeralBodyOnce(doc, 3, [3, 5, 9], "graph TD")).toBe(false); // flag blocks re-seed
    expect(ephemeralBody(doc).toString()).toBe("graph TD"); // not doubled
  });

  it("never appends onto a non-empty body even without the flag", () => {
    const doc = docWithClientID(5);
    doc.getText("body").insert(0, "graph TD"); // body has text but no flag
    seedEphemeralBodyOnce(doc, 5, [5, 9], "graph TD");
    expect(ephemeralBody(doc).toString()).toBe("graph TD"); // the empty-body check blocked the append
    expect(isSeeded(doc)).toBe(true); // but the doc is now marked seeded
  });

  it("converges to a single copy when two peers seed before syncing", () => {
    // Seed both docs before syncing. Only the elected peer inserts, so the merged body appears once.
    const a = docWithClientID(5); // elected
    const b = docWithClientID(9); // not elected
    const roster = [5, 9];
    const seededA = seedEphemeralBodyOnce(a, 5, roster, "graph TD"); // not yet synced
    const seededB = seedEphemeralBodyOnce(b, 9, roster, "graph TD"); // not yet synced
    expect(seededA).toBe(true);
    expect(seededB).toBe(false);
    // Exchange state both ways.
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    expect(ephemeralBody(a).toString()).toBe("graph TD");
    expect(ephemeralBody(b).toString()).toBe("graph TD");
    expect(ephemeralBody(a).length).toBe(8); // one merged copy
    expect(ephemeralBody(b).length).toBe(8);
  });
});
