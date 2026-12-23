// Migrate a persistent OpenFGA store to the split where user/group editors live on `editor_member`
// and `editor` holds only share links. Done in two model writes so existing direct `editor` tuples
// never become invalid:
//   Step A    transitional model: both tuple shapes resolve, no share_link on `editor` yet.
//   backfill  move each user/group `editor` tuple to `editor_member` (write if absent, then delete).
//   verify    LEGACY_EDITOR_TUPLES must be 0.
//   Step B    final model (model.fga), in a single version.
// New stores start on the final model and never need this:
//   pnpm --filter @wikistead/server fga:migrate-editor
import { OpenFgaClient } from '@openfga/sdk'
import { dslToModel } from '@wikistead/authz'
import { chooseModelDslPath } from '../openfga-model-path.js'
import { readFileSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { requireAdminUrl } from '../db/admin-url.js'
import { bootErrorTracking } from '@wikistead/hooks'

const FINAL_EDITOR = 'define editor: [share_link, share_link with non_expired] or editor_member'
const STEP_A_EDITOR = 'define editor: [user, group#member] or editor_member'
// These must match the current model.fga lines exactly so stepADsl throws on any reshape. Step A
// keeps the later `tenant#member` and `or moderator` additions. They are unrelated to the split.
const FINAL_VIEWER_MEMBER = 'define viewer_member: [user, group#member, tenant#member] or editor_member or moderator'
const STEP_A_VIEWER_MEMBER = 'define viewer_member: [user, group#member, tenant#member] or editor or moderator'

export function finalDsl(): string {
  // Same resolver as openfga-guard.ts, so it works in a checkout and in a deployed tree. This file
  // is one directory deeper, so start from the parent.
  const serverModuleDir = dirname(dirname(fileURLToPath(import.meta.url)))
  const choice = chooseModelDslPath(serverModuleDir, existsSync)
  if (choice.kind === 'none') {
    throw new Error(
      `migrate-editor: infra/openfga/model.fga is not present at either place this looks: ` +
        `${choice.candidates.join(', ')}.`,
    )
  }
  return readFileSync(choice.path, 'utf8')
}

// Step A is derived from the final DSL and throws if its shape has changed.
export function stepADsl(final: string): string {
  if (!final.includes(FINAL_EDITOR) || !final.includes(FINAL_VIEWER_MEMBER)) {
    throw new Error('migrate-editor: the final model no longer matches the expected editor-split shape — update the derivation')
  }
  return final.replace(FINAL_EDITOR, STEP_A_EDITOR).replace(FINAL_VIEWER_MEMBER, STEP_A_VIEWER_MEMBER)
}

export async function writeModel(fga: OpenFgaClient, dsl: string): Promise<string> {
  const json = dslToModel(dsl)
  const res = await fga.writeAuthorizationModel(json as Parameters<OpenFgaClient['writeAuthorizationModel']>[0])
  return res.authorization_model_id!
}

const isMemberPrincipal = (user: string) => /^user:[^*\s]+$/.test(user) || /^group:[^\s]+#member$/.test(user)

async function readSpaceEditorTuples(fga: OpenFgaClient, spaceId: string, relation: 'editor' | 'editor_member'): Promise<string[]> {
  const out: string[] = []
  let token: string | undefined
  do {
    const res = await fga.read({ object: `space:${spaceId}` }, { ...(token ? { continuationToken: token } : {}) })
    for (const t of res.tuples ?? []) {
      if (t.key?.relation === relation && t.key.user && isMemberPrincipal(t.key.user)) out.push(t.key.user)
    }
    token = res.continuation_token || undefined
  } while (token)
  return out
}

// Copy each legacy user/group `editor` tuple to `editor_member` (write-if-absent), then delete the
// legacy tuple. Per-space, per-tuple, so it is re-runnable on a mixed-state store at any point.
export async function backfillEditorMembers(fga: OpenFgaClient, spaceIds: string[]): Promise<{ moved: number }> {
  let moved = 0
  for (const spaceId of spaceIds) {
    const legacy = await readSpaceEditorTuples(fga, spaceId, 'editor')
    if (legacy.length === 0) continue
    const have = new Set(await readSpaceEditorTuples(fga, spaceId, 'editor_member'))
    for (const user of legacy) {
      if (!have.has(user)) {
        await fga.write({ writes: [{ user, relation: 'editor_member', object: `space:${spaceId}` }] })
      }
      await fga.write({ deletes: [{ user, relation: 'editor', object: `space:${spaceId}` }] })
      moved++
    }
  }
  return { moved }
}

// The completion criterion: zero legacy member-principal `editor` tuples remain.
export async function countLegacyEditorTuples(fga: OpenFgaClient, spaceIds: string[]): Promise<number> {
  let n = 0
  for (const spaceId of spaceIds) n += (await readSpaceEditorTuples(fga, spaceId, 'editor')).length
  return n
}

const isMain = process.argv[1]?.endsWith('migrate-editor.ts')
if (isMain) {
  await bootErrorTracking('job:migrate-editor') // before anything the run can fail on
  ;(async () => {
    const apiUrl = process.env.OPENFGA_API_URL ?? 'http://localhost:8080'
    const storeId = process.env.OPENFGA_STORE_ID
    if (!storeId) { console.error('OPENFGA_STORE_ID required'); process.exit(1) }
    const fga = new OpenFgaClient({ apiUrl, storeId })

    const dbUrl = requireAdminUrl('migrate-editor')
    const sql = postgres(dbUrl, { max: 1, onnotice: () => {} })
    const spaces = (await sql<{ id: string }[]>`SELECT id FROM spaces`).map((r: { id: string }) => r.id)
    await sql.end()

    const final = finalDsl()
    console.log('step A: writing the transitional model…')
    const stepAId = await writeModel(fga, stepADsl(final))
    console.log(`OPENFGA_MODEL_ID(step A)=${stepAId}`)

    console.log(`backfill: ${spaces.length} spaces…`)
    const { moved } = await backfillEditorMembers(fga, spaces)
    console.log(`moved ${moved} legacy editor tuple(s) to editor_member`)

    const legacy = await countLegacyEditorTuples(fga, spaces)
    console.log(`LEGACY_EDITOR_TUPLES=${legacy}`)
    if (legacy !== 0) { console.error('legacy tuples remain; re-run. Not writing the final model.'); process.exit(1) }

    console.log('step B: writing the final model…')
    const finalId = await writeModel(fga, final)
    console.log(`OPENFGA_MODEL_ID=${finalId}`)
    console.log('done: update OPENFGA_MODEL_ID and restart server and collab.')
  })().catch((e) => { console.error(e); process.exit(1) })
}
