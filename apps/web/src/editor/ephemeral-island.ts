import * as Y from "yjs";

// Temporary shared Y.Text for a text-body island that several peers edit, over the `:x:` room. It is
// flushed back into the page's Y.Text on close and never bound to it.
//
// Two peers seeding the same body would double the text, so only the lowest co-occupying clientID
// seeds, and a `seeded` flag set in the same transaction stops late joiners. Seed only after the
// initial sync.

const META = "meta";
const SEEDED = "seeded";
const BODY = "body";

export function ephemeralBody(doc: Y.Doc): Y.Text {
  return doc.getText(BODY);
}

export function isSeeded(doc: Y.Doc): boolean {
  return !!doc.getMap(META).get(SEEDED);
}

// Only the lowest clientID seeds. An empty roster elects no one.
export function shouldSeed(myClientID: number, presentClientIDs: readonly number[]): boolean {
  if (!presentClientIDs.length) return false;
  return myClientID === Math.min(...presentClientIDs);
}

// Returns false when already seeded or not the seeder. Insert and flag share a transaction, and the
// insert only goes into an empty body.
export function seedEphemeralBodyOnce(
  doc: Y.Doc,
  myClientID: number,
  presentClientIDs: readonly number[],
  fenceText: string,
): boolean {
  const meta = doc.getMap(META);
  if (meta.get(SEEDED)) return false; // bind, never re-seed
  if (!shouldSeed(myClientID, presentClientIDs)) return false;
  let seeded = false;
  doc.transact(() => {
    const body = doc.getText(BODY);
    if (body.length === 0) body.insert(0, fenceText); // never append to existing text
    meta.set(SEEDED, true);
    seeded = true;
  });
  return seeded;
}
