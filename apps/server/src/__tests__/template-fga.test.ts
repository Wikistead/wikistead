// Template view must not inherit `viewer from space`, which includes the public wildcard and share links.
import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { backfillSpaceViewerMembers } from '../routes/spaces.js'

const T = 'tenant:tpl_t'
const S = 'space:tpl_s'          // a normal (member-only) space
const PS = 'space:tpl_ps'        // a public, share-linked space
const PS_ID = 'tpl_ps'
const tmpl = (id: string) => `template:${id}`
const check = (user: string, relation: string, object: string) => fgaClient.check({ user, relation, object }).then((r) => r.allowed ?? false)

// identities
const OWNER = 'user:tpl_owner'
const ADMIN = 'user:tpl_admin'   // tenant admin (not a member), sees via `admin from tenant`
const MEMBER = 'user:tpl_member' // tenant member, sees only tenant-scope templates
const SVIEWER = 'user:tpl_sviewer' // space member (the write path grants viewer and viewer_member)
const PSMEMBER = 'user:tpl_psmember' // a member of the public space (viewer_member)
const STRANGER = 'user:tpl_stranger' // no grant
const SHARE = 'share_link:tpl_link'
// The weakest space grant, which must not reach the space's templates.
const SCOMMENTER = 'user:tpl_scommenter'
const SMODERATOR = 'user:tpl_smoderator' // moderators can see space templates

const TUPLES = [
  { user: ADMIN, relation: 'admin', object: T },
  { user: MEMBER, relation: 'member', object: T },
  // A member view grant writes both viewer and viewer_member (spaceGrantTuples).
  { user: SVIEWER, relation: 'viewer', object: S },
  { user: SVIEWER, relation: 'viewer_member', object: S },
  // A space commenter and a moderator
  { user: SCOMMENTER, relation: 'commenter', object: S },
  { user: SMODERATOR, relation: 'moderator', object: S },
  // the public space: public wildcard and a share link on `viewer`
  { user: 'user:*', relation: 'viewer', object: PS },
  { user: SHARE, relation: 'viewer', object: PS },
  // plus a real member (viewer + viewer_member)
  { user: PSMEMBER, relation: 'viewer', object: PS },
  { user: PSMEMBER, relation: 'viewer_member', object: PS },
  // personal: owner + tenant only
  { user: OWNER, relation: 'owner', object: tmpl('tpl_personal') },
  { user: T, relation: 'tenant', object: tmpl('tpl_personal') },
  // space: + space (member-only space)
  { user: OWNER, relation: 'owner', object: tmpl('tpl_space') },
  { user: T, relation: 'tenant', object: tmpl('tpl_space') },
  { user: S, relation: 'space', object: tmpl('tpl_space') },
  // space-scope template of the public space
  { user: OWNER, relation: 'owner', object: tmpl('tpl_pub_space') },
  { user: T, relation: 'tenant', object: tmpl('tpl_pub_space') },
  { user: PS, relation: 'space', object: tmpl('tpl_pub_space') },
  // tenant: + audience_all
  { user: OWNER, relation: 'owner', object: tmpl('tpl_tenant') },
  { user: T, relation: 'tenant', object: tmpl('tpl_tenant') },
  { user: T, relation: 'audience_all', object: tmpl('tpl_tenant') },
]

describe('template visibility', () => {
  beforeAll(async () => { await writeTuples(fgaClient, TUPLES) }, 30_000)
  afterAll(async () => { await deleteTuples(fgaClient, TUPLES).catch(() => {}) }, 30_000)

  it('a personal template is visible only to its owner and a tenant admin', async () => {
    const o = tmpl('tpl_personal')
    expect(await check(OWNER, 'view', o)).toBe(true)
    expect(await check(ADMIN, 'view', o)).toBe(true) // admin from tenant
    expect(await check(MEMBER, 'view', o)).toBe(false)
    expect(await check(SVIEWER, 'view', o)).toBe(false)
    expect(await check(STRANGER, 'view', o)).toBe(false)
  })

  it('a space template is visible to owner, admin and space members', async () => {
    const o = tmpl('tpl_space')
    expect(await check(OWNER, 'view', o)).toBe(true)
    expect(await check(ADMIN, 'view', o)).toBe(true)
    expect(await check(SVIEWER, 'view', o)).toBe(true) // viewer_member from space
    expect(await check(MEMBER, 'view', o)).toBe(false)
    expect(await check(STRANGER, 'view', o)).toBe(false)
  })

  // Commenting does not imply reading (and, through routes/templates.ts, saving) shared templates.
  // Moderators keep access because they review the space's content.
  it('denies space commenters but allows moderators', async () => {
    const o = tmpl('tpl_space')
    expect(await check(SCOMMENTER, 'view', o), 'commenter should be denied').toBe(false)
    expect(await check(SMODERATOR, 'view', o), 'moderator should be allowed').toBe(true)
  })

  it('commenters can still see the space itself', async () => {
    // space#viewer is used by listSpaces, the tree, pins and space watches.
    expect(await check(SCOMMENTER, 'viewer', S), 'commenter should see the space').toBe(true);
    // but not as a member
    expect(await check(SCOMMENTER, 'viewer_member', S), 'commenter should not be viewer_member').toBe(false)
  })

  it('a tenant template is visible to owner, admin and all tenant members', async () => {
    const o = tmpl('tpl_tenant')
    expect(await check(OWNER, 'view', o)).toBe(true)
    expect(await check(ADMIN, 'view', o)).toBe(true)
    expect(await check(MEMBER, 'view', o)).toBe(true) // member from audience_all
    expect(await check(SVIEWER, 'view', o)).toBe(false)
    expect(await check(STRANGER, 'view', o)).toBe(false)
  })

  it('manage (rename, delete) is owner or tenant admin only', async () => {
    const o = tmpl('tpl_tenant')
    expect(await check(OWNER, 'manage', o)).toBe(true)
    expect(await check(ADMIN, 'manage', o)).toBe(true)
    expect(await check(MEMBER, 'manage', o)).toBe(false)
    expect(await check(SVIEWER, 'manage', o)).toBe(false)
  })

  it('does not expose a public space\'s templates to the public or guests', async () => {
    const o = tmpl('tpl_pub_space') // template of a public, shared space
    // these would be true if template#view inherited `viewer from space`
    expect(await check('user:*', 'view', o)).toBe(false)       // public wildcard
    expect(await check(SHARE, 'view', o)).toBe(false)          // share-link guest
    // a member of that space still sees it
    expect(await check(PSMEMBER, 'view', o)).toBe(true)
  })

  it('never lets guests or the public view a template', async () => {
    const o = tmpl('tpl_tenant') // the widest audience
    expect(await check('user:*', 'view', o)).toBe(false)
    expect(await check('share_link:anything', 'view', o)).toBe(false)
  })

  it('leaves page view inheritance through space#viewer unchanged', async () => {
    // viewer unions viewer_member, so a member with viewer_member also has `viewer`.
    expect(await check(SVIEWER, 'viewer', S)).toBe(true)
    expect(await check('user:*', 'viewer', PS)).toBe(true) // a public space is still viewable anonymously
  })

  it('backfill gives viewer-only members template visibility', async () => {
    const BS = 'space:tpl_backfill'
    const BFMEMBER = 'user:tpl_bf_member'
    const bfTmpl = tmpl('tpl_bf')
    const setup = [
      // a legacy member grant (viewer only) and a space template
      { user: BFMEMBER, relation: 'viewer', object: BS },
      { user: 'user:*', relation: 'viewer', object: BS }, // must not be backfilled
      { user: OWNER, relation: 'owner', object: bfTmpl },
      { user: T, relation: 'tenant', object: bfTmpl },
      { user: 'space:tpl_backfill', relation: 'space', object: bfTmpl },
    ]
    await writeTuples(fgaClient, setup)
    try {
      // before: viewer_member is missing
      expect(await check(BFMEMBER, 'view', bfTmpl)).toBe(false)
      const written = await backfillSpaceViewerMembers(fgaClient, ['tpl_backfill'])
      expect(written).toBe(1) // only the member
      // after: the member sees it and the wildcard still does not
      expect(await check(BFMEMBER, 'view', bfTmpl)).toBe(true)
      expect(await check('user:*', 'view', bfTmpl)).toBe(false)
      // a second run writes nothing
      expect(await backfillSpaceViewerMembers(fgaClient, ['tpl_backfill'])).toBe(0)
    } finally {
      await deleteTuples(fgaClient, [...setup, { user: BFMEMBER, relation: 'viewer_member', object: BS }]).catch(() => {})
    }
  })
})
