import postgres from "postgres";
import { readFileSync } from "node:fs";
// @ts-expect-error: repo-root JS helper, no types
import { e2ePorts } from "../../scripts/test-stack-ports.mjs";

// The e2e stack's ports.
const P = e2ePorts();

// `fga:seed` writes the shared demo fixture tuples once at stack init, so a spec that deletes one would
// break every later run. seedFgaFixtures() re-writes the core demo/acme tuples on every globalSetup, and
// globalTeardown's assertDemoFixtureIntact fails the run that broke them. OpenFGA is called over plain
// HTTP to avoid an @openfga/sdk dependency. Store and model ids are read from the e2e env files
// (.env.e2e.local overrides .env.e2e).

// The core shared-fixture tuples from infra/openfga/seed.ts. Conditioned share links are excluded
// because specs manage those.
const CORE_FGA_TUPLES = [
  { user: "user:dev-user", relation: "admin", object: "tenant:tenant_dev" },
  { user: "user:dev-user", relation: "member", object: "tenant:tenant_dev" },
  { user: "tenant:tenant_dev", relation: "tenant", object: "space:demo_space" },
  { user: "user:dev-user", relation: "manager", object: "space:demo_space" },
  { user: "space:demo_space", relation: "space", object: "page:demo" },
  // Use `view_direct`. The model only allows `[user:*]` on `view_base`, so a write there
  // is rejected.
  { user: "share_link:demo_view_perm", relation: "view_direct", object: "page:demo" },
  // A request principal must be a member of the tenant it acts on. `admin` alone is a separate
  // relation and does not grant membership.
  { user: "user:stranger", relation: "member", object: "tenant:tenant_dev" },
  { user: "user:acme-admin", relation: "admin", object: "tenant:tenant_acme" },
  { user: "user:acme-admin", relation: "member", object: "tenant:tenant_acme" },
  { user: "tenant:tenant_acme", relation: "tenant", object: "space:acme_space" },
  { user: "user:acme-admin", relation: "manager", object: "space:acme_space" },
  { user: "space:acme_space", relation: "space", object: "page:acme_page" },
] as const;

function fgaEnv(): { apiUrl: string; storeId: string; modelId: string } {
  const parse = (rel: string): Record<string, string> => {
    try {
      const text = readFileSync(new URL(rel, import.meta.url), "utf8");
      const out: Record<string, string> = {};
      for (const line of text.split("\n")) {
        const t = line.trim();
        if (!t || t.startsWith("#") || !t.includes("=")) continue;
        const i = t.indexOf("=");
        out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
      }
      return out;
    } catch {
      return {};
    }
  };
  const env = { ...parse("../../.env.e2e"), ...parse("../../.env.e2e.local") };
  return {
    apiUrl: env.OPENFGA_API_URL ?? "http://localhost:8081",
    storeId: env.OPENFGA_STORE_ID ?? "",
    modelId: env.OPENFGA_MODEL_ID ?? "",
  };
}

async function fga(path: string, body: unknown, apiUrl: string, storeId: string) {
  return fetch(`${apiUrl}/stores/${storeId}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// Shared objects that can be left with deny markers. A trash/private spec killed mid-run leaves its
// markers behind, and re-writing grants does not remove deny markers, so the seed deletes every known
// marker pair on these objects. Exported so the test iterates over the same lists.
export const FIXTURE_OBJECTS = ["page:demo", "space:demo_space", "page:acme_page", "space:acme_space"] as const;
// Relations a spec can write as a typed wildcard, i.e. markers a killed spec can leave on a shared
// object: private, trashed, frozen, and frozen_guests. `restricted` only takes concrete principals, so
// it cannot leave this kind of residue.
export const DENY_MARKER_RELATIONS = ["trashed", "private", "frozen", "frozen_guests"] as const;
// frozen_guests only accepts share_link:*; the failing user:* delete for it is ignored along with
// other deletes of absent tuples.
export const DENY_MARKER_USERS = ["user:*", "share_link:*"] as const;

// Idempotently write the core shared-fixture tuples. OpenFGA rejects writing an existing tuple and
// deleting a missing one, so each tuple is deleted then written with errors ignored. Deny markers on
// shared objects are removed.
export async function seedFgaFixtures(): Promise<void> {
  const { apiUrl, storeId, modelId } = fgaEnv();
  if (!storeId) return; // no e2e FGA configured (unit-only run), so nothing to seed
  for (const object of FIXTURE_OBJECTS) {
    for (const relation of DENY_MARKER_RELATIONS) {
      for (const user of DENY_MARKER_USERS) {
        try { await fga("/write", { deletes: { tuple_keys: [{ user, relation, object }] } }, apiUrl, storeId); } catch { /* absent */ }
      }
    }
  }
  for (const t of CORE_FGA_TUPLES) {
    const key = { user: t.user, relation: t.relation, object: t.object };
    try { await fga("/write", { deletes: { tuple_keys: [key] } }, apiUrl, storeId); } catch { /* absent */ }
    // Not best effort: a tuple the model rejects would be rejected every run, and the integrity report
    // would then blame a spec for a deletion that never happened.
    const written = await fga("/write", { writes: { tuple_keys: [key] }, authorization_model_id: modelId }, apiUrl, storeId)
      .catch((e: unknown) => ({ ok: false, status: 0, text: async () => String(e) } as unknown as Response));
    if (!written.ok) {
      throw new Error(
        `fixture seed: OpenFGA refused \`${key.user}#${key.relation}@${key.object}\` (${written.status}). ` +
          `The anchor and the model disagree — fix CORE_FGA_TUPLES or the model, do not ignore this. ` +
          (await written.text().catch(() => "")),
      );
    }
  }
}

// Integrity check: fail the run if the shared fixture did not survive, so the spec that broke it is
// caught in the same run. Every core tuple is checked, because losing just the dev-user manager grant,
// for example, empties every space-settings screen.
/**
 * What the integrity check found: missing tuples, or reasons the store could not be read.
 *
 * Read errors are kept separate from absence. Otherwise a stuck store (`deadline_exceeded` on every
 * read) would report every tuple as deleted and the reporter would blame an innocent spec.
 */
/**
 * Classify one tuple read from what the store returned.
 */
export type AnchorVerdict = { kind: "present" } | { kind: "missing" } | { kind: "unreadable"; why: string };

export function classifyAnchorRead(res: { ok: boolean; status: number } | null, body: unknown, error?: unknown): AnchorVerdict {
  if (res === null) return { kind: "unreadable", why: `the request never arrived (${String(error)})` };
  if (!res.ok) return { kind: "unreadable", why: `${res.status} ${typeof body === "string" ? body : ""}`.trim() };
  if (body === undefined) return { kind: "unreadable", why: "200 with an unreadable body" };
  const tuples = (body as { tuples?: unknown }).tuples;
  // A 200 without a tuples array counts as unreadable. It says nothing about missing tuples.
  if (!Array.isArray(tuples)) return { kind: "unreadable", why: "200 without a tuples array" };
  return tuples.length === 0 ? { kind: "missing" } : { kind: "present" };
}

export interface FixtureIntegrity {
  /** Anchors the store answered for, and does not have. */
  missing: string[];
  /** Why the store could not be asked. Non-empty means the `missing` list decides nothing. */
  unreadable: string[];
}

// `env` is injectable for tests. By default it reads `.env.e2e.local` (written by `setup:e2e`). Without
// that file `storeId` is empty and this returns early, so a test with a mocked `fetch` must pass `env`.
export async function coreFixtureIntegrity(
  env: { apiUrl: string; storeId: string } = fgaEnv(),
): Promise<FixtureIntegrity> {
  const { apiUrl, storeId } = env;
  if (!storeId) return { missing: [], unreadable: [] };
  // A deleted store still answers `POST .../read` with 200 and an empty `tuples` array, which would read
  // as every tuple missing. That happens if the stack is recreated mid-run, so check that the store
  // exists before reading.
  let storeGone = false;
  try {
    storeGone = (await fetch(`${apiUrl}/stores/${storeId}`)).status === 404;
  } catch {
        // Could not ask. The per-anchor loop reports network failures as unreadable.
  }
  if (storeGone) {
    return {
      missing: [],
      unreadable: CORE_FGA_TUPLES.map(
        (t) => `${t.user}#${t.relation}@${t.object}: store ${storeId} does not exist (404); the stack was likely torn down or reset mid-run`,
      ),
    };
  }
  const missing: string[] = [];
  const unreadable: string[] = [];
  for (const t of CORE_FGA_TUPLES) {
    const name = `${t.user}#${t.relation}@${t.object}`;
    let res: Response | null = null;
    let body: unknown;
    let error: unknown;
    try {
      res = await fga("/read", { tuple_key: t }, apiUrl, storeId);
      // Failure bodies are read as text and success bodies as JSON; an unparseable body is kept as
      // `undefined` so it is never treated as empty.
      body = res.ok ? await res.json().catch(() => undefined) : await res.text().catch(() => "");
    } catch (e) {
      error = e;
      res = null;
    }
    const verdict = classifyAnchorRead(res, body, error);
    if (verdict.kind === "missing") missing.push(name);
    else if (verdict.kind === "unreadable") unreadable.push(`${name}: ${verdict.why}`);
  }
  return { missing, unreadable };
}

/**
 * Returns only the missing list. Callers that attribute a failure to a spec must use
 * `coreFixtureIntegrity` and check `unreadable` first.
 */
export async function missingCoreFixtureTuples(): Promise<string[]> {
  return (await coreFixtureIntegrity()).missing;
}

export async function assertDemoFixtureIntact(): Promise<void> {
  const { missing, unreadable } = await coreFixtureIntegrity();
  // An unreadable store fails the check too, with its own message.
  if (unreadable.length > 0) {
    throw new Error(
      `fixture integrity: the store could not be asked about ${unreadable.length} of ` +
        `${CORE_FGA_TUPLES.length} anchors, so this run tells nothing about the fixture:\n  ` +
        unreadable.join("\n  ") +
        "\nCheck the store itself (`/healthz`, its own logs) before suspecting any spec. " +
        "A wedged OpenFGA (stuck at its 3 s deadline with Postgres healthy beside it) looks like this, " +
        "and a restart brings every anchor back.",
    );
  }
  if (missing.length > 0) {
    throw new Error(
      `fixture integrity: ${missing.length} of ${CORE_FGA_TUPLES.length} shared tuples were deleted ` +
        `during this run:\n  ${missing.join("\n  ")}\n` +
        "A spec must not mutate the shared demo fixture — use a scratch resource + afterAll cleanup. " +
        "seedFgaFixtures() will self-heal the next run, but fix the offending spec.",
    );
  }
}

// Coordinates of the isolated e2e middleware (docker-compose.e2e.yml).
export const E2E = {
  pgAdmin: `postgres://postgres:postgres@localhost:${P.pg}/app`,
  meili: `http://localhost:${P.meili}`,
  meiliKey: "dev_master_key_change_me",
  tenant: "tenant_dev",
  index: "pages",
};

// Security fixtures for the two-stage guards:
//   - Locked space/page: in Postgres (RLS returns it) but with no FGA grant, so listSpaces must
//     exclude it (tree.spec).
//   - Stale Meili doc: a denormalized viewer (user:dev-user) with no FGA grant, so it is a stage-1
//     candidate that the API's stage-2 FGA check drops (search.spec).
export const LOCKED_SPACE_NAME = "E2E LOCKED SPACE";
export const LOCKED_SPACE_ID = "e2e-locked-space";
export const LOCKED_PAGE_ID = "e2e-locked-page";
export const STALE_TITLE = "E2ESTALEONLYTITLE";
const STALE_ID = "e2e-stale-doc";

async function meili(path: string, init: RequestInit = {}) {
  const res = await fetch(`${E2E.meili}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${E2E.meiliKey}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  return res;
}

export async function seedFixtures() {
  // Locked space and page (admin pool bypasses RLS for the insert).
  const sql = postgres(E2E.pgAdmin);
  try {
    // The e2e DB persists between runs, so wipe the tenant's pages and re-create the canonical seed
    // (demo_space/demo, matching fga:seed's fixed ids) plus the locked fixtures. Deleting pages
    // cascades to attachments and revisions.
    await sql`DELETE FROM pages WHERE tenant_id = ${E2E.tenant}`;
    await sql`DELETE FROM spaces WHERE tenant_id = ${E2E.tenant}`;
    await sql`INSERT INTO spaces (id, tenant_id, name) VALUES ('demo_space', ${E2E.tenant}, 'Demo Space')`;
    await sql`INSERT INTO pages (id, tenant_id, space_id, title) VALUES ('demo', ${E2E.tenant}, 'demo_space', 'Demo Page')`;
    // Set the space's home page. Without one, flows that revisit "/" land on /spaces/demo_space
    // instead of /p/demo.
    await sql`UPDATE spaces SET home_page_id = 'demo' WHERE tenant_id = ${E2E.tenant} AND id = 'demo_space'`;

    // Locked fixtures: in Postgres but with no FGA grant, so dev-user can neither view nor edit them.
    await sql`INSERT INTO spaces (id, tenant_id, name) VALUES (${LOCKED_SPACE_ID}, ${E2E.tenant}, ${LOCKED_SPACE_NAME})`;
    await sql`INSERT INTO pages (id, tenant_id, space_id, title) VALUES (${LOCKED_PAGE_ID}, ${E2E.tenant}, ${LOCKED_SPACE_ID}, 'locked page')`;

    // dev-user carries a group, which the completion list, group name lookup, and group-conferred roles
    // read from `members.groups`. A real OIDC sign-in overwrites the column, so it is set every run.
    await sql`UPDATE members SET groups = ARRAY['wiki Editors']
              WHERE tenant_id = ${E2E.tenant} AND sub = 'dev-user'`;
  } finally {
    await sql.end();
  }

  // Ensure the Meili index and filterable attributes, then add the stale doc.
  await meili(`/indexes`, { method: "POST", body: JSON.stringify({ uid: E2E.index, primaryKey: "id" }) });
  await meili(`/indexes/${E2E.index}/settings/filterable-attributes`, {
    method: "PUT",
    // Must list every attribute LogicalSearchDriver.ensureIndex declares: this PUT runs after the
    // server sets them, and a missing name breaks search filters (e.g. `tenantWide` for guests).
    body: JSON.stringify(["tenantId", "spaceId", "viewerUsers", "viewerGroups", "isPublic", "tenantWide"]),
  });
  // Delete all Meili docs to match the Postgres wipe. Otherwise docs from earlier runs pile up and fill
  // the stage-1 result window with entries the stage-2 check drops, crowding out the current run's hit.
  // Wait for the task so a late clear does not delete the stale doc added below.
  {
    const r = await meili(`/indexes/${E2E.index}/documents`, { method: "DELETE" });
    const { taskUid } = await r.json();
    if (typeof taskUid === "number") {
      for (let i = 0; i < 60; i++) {
        const t = await (await meili(`/tasks/${taskUid}`)).json();
        if (t.status === "succeeded" || t.status === "failed" || t.status === "canceled") break;
        await new Promise((res) => setTimeout(res, 250));
      }
    }
  }
  await meili(`/indexes/${E2E.index}/documents`, {
    method: "POST",
    body: JSON.stringify([
      {
        id: STALE_ID,
        tenantId: E2E.tenant,
        spaceId: "demo_space",
        title: STALE_TITLE,
        body: "",
        viewerUsers: ["user:dev-user"],
        viewerGroups: [],
        isPublic: false,
        updatedAt: 1,
      },
    ]),
  });
  // Give Meili a moment to process the (async) document + settings tasks.
  await new Promise((r) => setTimeout(r, 1500));
}
