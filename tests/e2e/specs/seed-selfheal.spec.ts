import { test, expect } from "@playwright/test";
import { FGA } from "../helpers";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { seedFgaFixtures, FIXTURE_OBJECTS, DENY_MARKER_RELATIONS, DENY_MARKER_USERS } from "../fixtures";

// A trash/private spec that dies mid-run leaves deny markers on the shared demo fixture, which
// re-asserting grants does not remove. seedFgaFixtures strips the known marker pairs.
//
// The list below deliberately duplicates the cleanup definition from fixtures.ts, so narrowing the
// sweep requires changing both. If `type page` gains another deny relation that accepts a typed
// wildcard, add it here and to DENY_MARKER_RELATIONS. `restricted` takes concrete principals only.
const EXPECTED_MARKER_RELATIONS = ["trashed", "private", "frozen", "frozen_guests"];
const repoEnv = readFileSync(fileURLToPath(new URL("../../../.env.e2e.local", import.meta.url)), "utf8");
const STORE = /OPENFGA_STORE_ID=(.+)/.exec(repoEnv)![1]!.trim();
const MODEL = /OPENFGA_MODEL_ID=(.+)/.exec(repoEnv)![1]!.trim();

async function readMarkers(object: string, relation: string): Promise<number> {
  const res = await fetch(`${FGA}/stores/${STORE}/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tuple_key: { object, relation } }),
  });
  const json = (await res.json()) as { tuples?: unknown[] };
  return json.tuples?.length ?? 0;
}

// Plant one marker. A type-mismatched pair (frozen_guests × user:*) is refused by the model, so no
// residue of that shape can exist.
async function plant(object: string, relation: string, user: string): Promise<void> {
  await fetch(`${FGA}/stores/${STORE}/write`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ writes: { tuple_keys: [{ user, relation, object }] }, authorization_model_id: MODEL }),
  }).catch(() => {});
}

test("the sweep definition itself has not been narrowed", () => {
  expect([...DENY_MARKER_RELATIONS].sort(), "the sweep must still cover every wildcard-deny relation")
    .toEqual([...EXPECTED_MARKER_RELATIONS].sort());
  expect([...DENY_MARKER_USERS].sort(), "both wildcard principal shapes must still be swept").toEqual(["share_link:*", "user:*"]);
  expect([...FIXTURE_OBJECTS], "every shared fixture object must still be swept")
    .toEqual(["page:demo", "space:demo_space", "page:acme_page", "space:acme_space"]);
});

test("one seed pass strips every deny-marker shape from every shared fixture object", async () => {
  // Plant the residue a killed spec would leave.
  for (const object of FIXTURE_OBJECTS) {
    for (const relation of DENY_MARKER_RELATIONS) {
      for (const user of DENY_MARKER_USERS) await plant(object, relation, user);
    }
  }
  // These relations exist only on `type page`, so require the page rows to have been planted. The
  // space rows guard against future model changes.
  for (const object of FIXTURE_OBJECTS.filter((o) => o.startsWith("page:"))) {
    for (const relation of DENY_MARKER_RELATIONS) {
      expect(await readMarkers(object, relation), `${relation} residue was never planted on ${object}`).toBeGreaterThan(0);
    }
  }

  // One seed pass (as in globalSetup) removes all of it.
  await seedFgaFixtures();
  for (const object of FIXTURE_OBJECTS) {
    for (const relation of DENY_MARKER_RELATIONS) {
      expect(await readMarkers(object, relation), `${relation} on ${object} was not swept`).toBe(0);
    }
  }
});
