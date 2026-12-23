// Break-glass: print a tenant's effective login methods, or change them (including the enable
// direction that tenant:oidc-disable and its SAML counterpart lack).
//
//   pnpm tenant:login-methods <tenantSlug>                          # print the picture
//   pnpm tenant:login-methods <tenantSlug> --enable=tenant-oidc     # turn a method's selection on
//   pnpm tenant:login-methods <tenantSlug> --disable=saml           # ...or off
//   pnpm tenant:login-methods <tenantSlug> --platform-login=on|off  # the shared-IdP toggle
//   ... [--by=<operator>]
//
// Uses admin DB credentials and has no HTTP route. It bypasses the tenant-side lockout guards but
// always prints the resulting effective set. It cannot change the `LOGIN_METHODS` ceiling (deployment
// env), so the output names the env change instead. Enabling only flips the `enabled` flag and errors
// if no IdP config is stored.
import os from 'node:os'
import postgres from 'postgres'
import { emit } from '@wikistead/events'
import { samlEntitled } from '../auth/saml-entitlement.js'
import { appendOperatorEntry } from '../audit/operator-ledger.js'
import { loginMethodCeiling, type LoginMethod } from '../auth/login-methods.js'
import { loadPlatformOidc } from '../auth/oidc.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { bootErrorTracking } from '@wikistead/hooks'

export interface MethodPicture {
  inCeiling: boolean
  configured: boolean
  selected: boolean
  effective: boolean
  blocker: 'ceiling' | 'config' | 'selection' | 'entitlement' | 'stance' | null
}
export interface LoginMethodsPicture {
  tenantId: string
  slug: string
  plan: string
  ceiling: LoginMethod[]
  // Printed so the operator sees why local/platform sign-in is blocked.
  ssoRequired: { selected: boolean; biting: boolean }
  methods: Record<LoginMethod, MethodPicture>
  effectiveSet: LoginMethod[]
}

// Mirrors the request-time resolver at the `enabled` level. It cannot detect a broken config
// (undecryptable secret, corrupt cert). The output states this as a caveat.
export async function inspectLoginMethods(sql: postgres.Sql, args: { slug: string }): Promise<LoginMethodsPicture> {
  const [tenant] = await sql<{ id: string; plan: string }[]>`SELECT id, plan FROM tenants WHERE slug = ${args.slug}`
  if (!tenant) throw Object.assign(new Error(`no tenant with slug "${args.slug}"`), { code: 'tenant_not_found' })
  const ceiling = loginMethodCeiling()
  // Reads the first connection, as legacy read paths do. Kind-level writes below flip all of the
  // tenant's OIDC connections (use --connection to target one).
  const [oidc] = await sql<{ enabled: boolean }[]>`SELECT enabled FROM tenant_oidc WHERE tenant_id = ${tenant.id} ORDER BY sort, id LIMIT 1`
  const [saml] = await sql<{ enabled: boolean }[]>`SELECT enabled FROM tenant_saml WHERE tenant_id = ${tenant.id}`.catch(() => [] as { enabled: boolean }[])
  const [pref] = await sql<{ platform_login_disabled: boolean; local_login_enabled: boolean; sso_required: boolean }[]>`SELECT platform_login_disabled, local_login_enabled, sso_required FROM tenant_login_prefs WHERE tenant_id = ${tenant.id}`
  const platformCfg = !!loadPlatformOidc()
  const entitledSaml = samlEntitled(tenant)

  const pick = (m: {
    inCeiling: boolean
    configured: boolean
    selected: boolean
    entitled?: boolean
  }): MethodPicture => {
    const effective = m.inCeiling && m.configured && m.selected && m.entitled !== false
    const blocker = effective
      ? null
      : !m.inCeiling
        ? ('ceiling' as const)
        : m.entitled === false
          ? ('entitlement' as const)
          : !m.configured
            ? ('config' as const)
            : ('selection' as const)
    return { inCeiling: m.inCeiling, configured: m.configured, selected: m.selected, effective, blocker }
  }

  const tenantOidc = pick({ inCeiling: ceiling.has('tenant-oidc'), configured: oidc != null, selected: !!oidc?.enabled })
  const samlPic = pick({ inCeiling: ceiling.has('saml'), configured: saml != null, selected: !!saml?.enabled, entitled: entitledSaml })
  // "Platform off" applies only while one of the tenant's own methods (OIDC, SAML or local) is
  // effective. Otherwise platform login reopens. Local has nothing to configure, so its switch is
  // both config and selection.
  const localPic = pick({ inCeiling: ceiling.has('local'), configured: true, selected: !!pref?.local_login_enabled })
  const ownIdpEffective = tenantOidc.effective || samlPic.effective || localPic.effective
  const platformSelected = !pref?.platform_login_disabled
  const platform = pick({
    inCeiling: ceiling.has('platform-oidc'),
    configured: platformCfg,
    selected: platformSelected || !ownIdpEffective, // lapsed pref = effectively selected
  })
  // Fold the SSO-required stance into the effective set so a blocked `local` is not shown as
  // effective. With a broken config the runtime may lapse the stance while this still shows it.
  const ssoSelected = !!pref?.sso_required
  const ssoBiting = ssoSelected && (tenantOidc.effective || samlPic.effective)
  const methods: Record<LoginMethod, MethodPicture> = {
    'tenant-oidc': tenantOidc,
    'platform-oidc': ssoBiting
      ? { ...platform, selected: platformSelected, effective: false, blocker: 'stance' }
      : { ...platform, selected: platformSelected }, // stored selection (`effective` includes the lapse)
    saml: samlPic,
    local: ssoBiting ? { ...localPic, effective: false, blocker: 'stance' } : localPic,
  }
  return {
    tenantId: tenant.id,
    slug: args.slug,
    plan: tenant.plan,
    ceiling: [...ceiling],
    ssoRequired: { selected: ssoSelected, biting: ssoBiting },
    methods,
    effectiveSet: (Object.keys(methods) as LoginMethod[]).filter((k) => methods[k].effective),
  }
}

export interface RecoverArgs {
  slug: string
  operator: string
  enable?: LoginMethod
  disable?: LoginMethod
  platformLogin?: 'on' | 'off'
  // Sets the stance without the tenant-side preconditions, and the ledger records it.
  ssoRequired?: 'on' | 'off'
  // Flips a single tenant_oidc row by id instead of the whole kind.
  connection?: { id: string; on: boolean }
}
export interface RecoverResult {
  changed: boolean
  picture: LoginMethodsPicture // After the write
}

// Writes and their operator-ledger entries share one transaction. `platform-oidc` maps to the
// prefs row.
export async function recoverLoginMethods(sql: postgres.Sql, args: RecoverArgs): Promise<RecoverResult> {
  const before = await inspectLoginMethods(sql, { slug: args.slug })
  const at = new Date().toISOString()
  const wants: Array<{ method: LoginMethod; on: boolean }> = []
  if (args.enable) wants.push({ method: args.enable, on: true })
  if (args.disable) wants.push({ method: args.disable, on: false })
  if (args.platformLogin) wants.push({ method: 'platform-oidc', on: args.platformLogin === 'on' })

  let changed = false
  await sql.begin(async (tx) => {
    if (args.ssoRequired && before.ssoRequired.selected !== (args.ssoRequired === 'on')) {
      const on = args.ssoRequired === 'on'
      await tx`INSERT INTO tenant_login_prefs (tenant_id, sso_required) VALUES (${before.tenantId}, ${on})
               ON CONFLICT (tenant_id) DO UPDATE SET sso_required = ${on}, updated_at = now()`
      changed = true
      await appendOperatorEntry(tx, {
        actor: `operator:${args.operator}`,
        action: on ? 'tenant.sso_required_on' : 'tenant.sso_required_off',
        target: `tenant:${before.tenantId}`,
        at,
        reason: 'recovery',
      })
    }
    if (args.connection) {
      const [row] = await tx<{ id: string; enabled: boolean }[]>`
        SELECT id, enabled FROM tenant_oidc WHERE id = ${args.connection.id} AND tenant_id = ${before.tenantId}`
      if (!row) {
        throw Object.assign(new Error(`no connection ${args.connection.id} on "${args.slug}" — break-glass flips flags, it never invents config.`), { code: 'no_config' })
      }
      if (row.enabled !== args.connection.on) {
        await tx`UPDATE tenant_oidc SET enabled = ${args.connection.on}, updated_at = now() WHERE id = ${row.id}`
        changed = true
        await appendOperatorEntry(tx, {
          actor: `operator:${args.operator}`,
          action: args.connection.on ? 'tenant.connection_enabled' : 'tenant.connection_disabled',
          target: `tenant:${before.tenantId}`,
          at,
          reason: 'recovery',
        })
      }
    }
    for (const w of wants) {
      const cur = before.methods[w.method]
      if (w.method === 'platform-oidc') {
        if (cur.selected === w.on) continue
        await tx`
          INSERT INTO tenant_login_prefs (tenant_id, platform_login_disabled)
          VALUES (${before.tenantId}, ${!w.on})
          ON CONFLICT (tenant_id) DO UPDATE SET platform_login_disabled = ${!w.on}, updated_at = now()
        `
      } else {
        if (!cur.configured) {
          throw Object.assign(
            new Error(`"${args.slug}" has no stored ${w.method} config — break-glass can flip 'enabled', not create a config. Configure it first (admin UI or DB).`),
            { code: 'no_config' },
          )
        }
        if (cur.selected === w.on) continue
        // One explicit branch per method: a fallthrough would let `local` (always "configured")
        // flip SAML instead.
        if (w.method === 'tenant-oidc') {
          await tx`UPDATE tenant_oidc SET enabled = ${w.on}, updated_at = now() WHERE tenant_id = ${before.tenantId}`
        } else if (w.method === 'saml') {
          await tx`UPDATE tenant_saml SET enabled = ${w.on}, updated_at = now() WHERE tenant_id = ${before.tenantId}`
        } else if (w.method === 'local') {
          await tx`
            INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled)
            VALUES (${before.tenantId}, ${w.on})
            ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = ${w.on}, updated_at = now()
          `
        } else {
          throw Object.assign(new Error(`break-glass does not know how to flip "${w.method}"`), { code: 'unknown_method' })
        }
      }
      changed = true
      await appendOperatorEntry(tx, {
        actor: `operator:${args.operator}`,
        action: 'tenant.login_methods_recovered',
        target: `tenant:${before.tenantId}`,
        at,
      })
    }
  })
  if (changed) {
    emit({ type: 'tenant.login_methods_recovered', tenantId: before.tenantId, operator: args.operator })
    console.log(
      `[break-glass] tenant.login_methods_recovered tenant=${before.tenantId} slug=${args.slug} operator=${args.operator} at=${at}`,
    )
  }
  return { changed, picture: await inspectLoginMethods(sql, { slug: args.slug }) }
}

export function renderPicture(p: LoginMethodsPicture): string {
  const lines: string[] = []
  lines.push(`tenant ${p.slug} (${p.tenantId}, plan=${p.plan})`)
  lines.push(`ceiling (LOGIN_METHODS): ${p.ceiling.join(', ') || '(empty!)'}`)
  if (p.ssoRequired.selected) {
    lines.push(`sso-required: ${p.ssoRequired.biting ? 'ON (biting)' : 'ON but LAPSED (no federated method effective, so password/platform sign-in is open)'} — unlock: --sso-required=off`)
  }
  for (const [name, m] of Object.entries(p.methods)) {
    const state = m.effective ? 'EFFECTIVE' : `off (blocker: ${m.blocker})`
    lines.push(`  ${name.padEnd(14)} ${state}  [ceiling=${m.inCeiling} configured=${m.configured} selected=${m.selected}]`)
  }
  lines.push(`effective set: ${p.effectiveSet.join(', ') || 'EMPTY — nobody can sign in to this tenant!'}`)
  const ceilingBlocked = Object.entries(p.methods).filter(([, m]) => m.blocker === 'ceiling' && m.selected && m.configured)
  if (ceilingBlocked.length > 0) {
    lines.push(
      `NOTE: ${ceilingBlocked.map(([n]) => n).join(', ')} blocked only by the deployment ceiling — ` +
        `this command cannot rewrite env; set LOGIN_METHODS to include it (or unset for all) and restart.`,
    )
  }
  const pm = p.methods['platform-oidc']
  if (pm.effective && !pm.selected) {
    lines.push('NOTE: platform login is off by tenant preference, but that preference has lapsed: no own IdP is effective (SSO enforcement resumes when one is).')
  }
  lines.push('caveat: predicates are enabled-level — a stored-but-broken cfg (bad secret/cert) still shows EFFECTIVE.')
  return lines.join('\n')
}

// Exported so a wrapper can run the same command after registering its own SAML entitlement
// predicate. Without one, SAML reports "blocked by entitlement".
export async function cliMain(argv: string[] = process.argv): Promise<void> {
  const slug = argv[2]
  if (!slug || slug.startsWith('--')) {
    console.error('usage: pnpm tenant:login-methods <tenantSlug> [--enable=<m>] [--disable=<m>] [--connection=<id>:on|off] [--platform-login=on|off] [--sso-required=on|off] [--by=<operator>]')
    process.exit(2)
  }
  const opt = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
  const asMethod = (v: string | undefined): LoginMethod | undefined => {
    if (v === undefined) return undefined
    if (v === 'tenant-oidc' || v === 'platform-oidc' || v === 'saml' || v === 'local') return v
    console.error(`unknown method "${v}" (valid: tenant-oidc, platform-oidc, saml, local)`)
    process.exit(2)
  }
  const platformLogin = opt('platform-login')
  if (platformLogin !== undefined && platformLogin !== 'on' && platformLogin !== 'off') {
    console.error('--platform-login takes on|off')
    process.exit(2)
  }
  const ssoRequired = opt('sso-required')
  if (ssoRequired !== undefined && ssoRequired !== 'on' && ssoRequired !== 'off') {
    console.error('--sso-required takes on|off')
    process.exit(2)
  }
  const operator = opt('by') || process.env.WIKISTEAD_OPERATOR || os.userInfo().username || 'unknown'
  const adminPool = postgres(requireAdminUrl('login-methods'))
  try {
    const enable = asMethod(opt('enable'))
    const disable = asMethod(opt('disable'))
    const connRaw = opt('connection')
    let connection: { id: string; on: boolean } | undefined
    if (connRaw !== undefined) {
      const m = /^(.+):(on|off)$/.exec(connRaw)
      if (!m) { console.error('--connection takes <id>:on|off'); process.exit(2) }
      connection = { id: m[1]!, on: m[2] === 'on' }
    }
    if (!enable && !disable && !platformLogin && !connection && !ssoRequired) {
      console.log(renderPicture(await inspectLoginMethods(adminPool, { slug })))
    } else {
      const r = await recoverLoginMethods(adminPool, { slug, operator, enable, disable, platformLogin: platformLogin as 'on' | 'off' | undefined, connection, ssoRequired: ssoRequired as 'on' | 'off' | undefined })
      console.log(r.changed ? 'changed.' : 'no-op (already in the requested state).')
      console.log(renderPicture(r.picture))
    }
  } catch (err) {
    // error-capture: handled-by operator CLI: printed to the operator running it, non-zero exit
    console.error(`tenant:login-methods: ${(err as Error).message}`)
    process.exit(1)
  } finally {
    await adminPool.end()
  }
}

// Exact URL match so a wrapper with the same basename can import this module.
if (import.meta.url === `file://${process.argv[1]}`) {
  await bootErrorTracking('job:login-methods') // before anything the run can fail on
  void cliMain()
}
