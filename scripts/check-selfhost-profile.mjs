#!/usr/bin/env node
// Checks that the `apps` compose profile (and the downloadable deploy/compose bundle) can serve the
// product.
//
// None of these break a build, but each leaves self-hosters with a broken stack: a missing service,
// `localhost` URLs that point inside the container, or NODE_ENV not set to production, which enables
// the `dev-token` bearer bypass.
import { readFileSync, readdirSync, mkdtempSync, symlinkSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const problems = []

// Check the configuration as compose renders it (extends, profiles, substitution). Render in a temp
// directory that links the checkout but uses `.env.example` as `.env`, since `.env` is gitignored and
// is what a self-hoster copies anyway. A render failure fails the check.
let config
const everyProfile = {} // each compose file of the checkout, rendered with all of its profiles
let renderFailure = null
{
  const hermetic = mkdtempSync(join(tmpdir(), 'selfhost-profile-'))
  try {
    for (const entry of readdirSync(root)) {
      if (entry === '.env') continue
      symlinkSync(join(root, entry), join(hermetic, entry))
    }
    copyFileSync(join(root, '.env.example'), join(hermetic, '.env'))
    const render = (file, profile) => JSON.parse(
      execFileSync('docker', ['compose', '--project-directory', hermetic, '-f', join(hermetic, file), '--profile', profile, 'config', '--format', 'json'], {
        cwd: hermetic,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, SITE_HOST: process.env.SITE_HOST ?? 'dev.localhost' },
      }),
    )
    config = render('docker-compose.yml', 'apps')
    // An override file belongs to whoever runs the checkout, not to the repository.
    for (const file of readdirSync(root).filter((f) => /^(docker-)?compose.*\.ya?ml$/.test(f) && !f.includes('.override.'))) {
      everyProfile[file] = render(file, '*')
    }
  } catch (err) {
    renderFailure = String(err.stderr || err.message).trim().split('\n').pop()
  } finally {
    // Before any exit: process.exit() inside the catch would skip this and leave the links behind.
    rmSync(hermetic, { recursive: true, force: true })
  }
}
if (renderFailure !== null) {
  console.error(`check-selfhost-profile: \`docker compose --profile apps config\` did not render (${renderFailure}).`)
  console.error('  This check needs the docker compose CLI (no daemon, no containers).')
  process.exit(1)
}

const services = config.services ?? {}
const inApps = (name) => (services[name]?.profiles ?? []).includes('apps')
const profileServices = Object.keys(services).length
if (profileServices === 0) problems.push('the rendered `apps` profile has 0 services; the render is broken')

// ── The product is all there ─────────────────────────────────────────────────────────────────
for (const name of ['web', 'server', 'collab', 'proxy']) {
  if (!services[name]) problems.push(`the \`apps\` profile has no \`${name}\` service, but the self-hosting docs tell users to run this profile`)
  else if (!inApps(name)) problems.push(`\`${name}\` exists but is not in the \`apps\` profile, so \`--profile apps\` does not start it`)
}

// ── The dev bypass stays closed ──────────────────────────────────────────────────────────────
// `environment:` overrides `env_file:`.
for (const name of ['server', 'collab']) {
  const env = services[name]?.environment ?? {}
  if (env.NODE_ENV !== 'production') {
    problems.push(
      `\`${name}\` does not pin NODE_ENV=production. The .env this profile also loads says \`development\`, ` +
      'and the server accepts the literal bearer `dev-token` whenever NODE_ENV is not production, which would ' +
      'leave an authentication bypass open.',
    )
  }
}

// ── Nothing host-shaped is left for a container to resolve ───────────────────────────────────
// `localhost` inside a container is the container itself.
for (const [name, svc] of Object.entries(services)) {
  if (!inApps(name)) continue
  for (const [k, v] of Object.entries(svc.environment ?? {})) {
    if (typeof v === 'string' && /(^|\/\/|@)localhost([:/]|$)/.test(v)) {
      problems.push(`${name}.${k} points at localhost (${v}) — inside a container that is the container itself, not the service`)
    }
  }
}

// ── The authorization store is the persistent one ────────────────────────────────────────────
// In production the server refuses to boot on `memory`, and its declared engine must match the openfga service.
const declared = services.server?.environment?.OPENFGA_DATASTORE_ENGINE
const actual = services.openfga?.environment?.OPENFGA_DATASTORE_ENGINE
if (!declared) problems.push('server does not state OPENFGA_DATASTORE_ENGINE — under NODE_ENV=production it refuses to boot without it')
else if (actual && declared !== actual) {
  problems.push(`server says OPENFGA_DATASTORE_ENGINE=${declared} but the openfga service runs ${actual} — one of them is wrong and the server asserts this at boot`)
}

// ── One origin ───────────────────────────────────────────────────────────────────────────────
// The SPA calls a relative /api. On a second origin nginx's SPA fallback answers it with index.html.
for (const name of ['web', 'server', 'collab']) {
  const ports = services[name]?.ports ?? []
  if (ports.length) {
    problems.push(
      `\`${name}\` publishes ${ports.length} port(s) in the apps profile. Everything is reached through the proxy: ` +
      'a second reachable origin is how the SPA ends up calling itself and receiving index.html for /api.',
    )
  }
}
if (!(services.proxy?.ports ?? []).length) problems.push('`proxy` publishes no port — nothing would be reachable at all')

// ── Only the proxy is open to other machines ─────────────────────────────────────────────────
// These stacks use the passwords published in this repository, and Docker opens a port past most host firewalls.
let localPorts = 0
for (const [file, { services: all }] of Object.entries(everyProfile)) {
  for (const [name, svc] of Object.entries(all ?? {})) {
    if (file === 'docker-compose.yml' && name === 'proxy') continue
    if (svc.network_mode === 'host') problems.push(`${file}: \`${name}\` uses the network of the host, which opens all of its ports`)
    for (const port of svc.ports ?? []) {
      localPorts++
      if (port.host_ip !== '127.0.0.1') problems.push(`${file}: \`${name}\` opens port ${port.published ?? port.target} to other machines; publish it as "127.0.0.1:…"`)
    }
  }
}
if (localPorts === 0) problems.push('no published port was found in the compose files; the search is broken')

// ── The public shell is handed over ──────────────────────────────────────────────────────────
// Without it /pub returns 404 for every published page, and the release traversal would not notice a JSON 404.
const shell = services.server?.environment?.PUBLIC_SHELL_INDEX
if (!shell) {
  problems.push('server has no PUBLIC_SHELL_INDEX — the route table sends /pub to the server, and with the shell off every published page 404s')
} else if (!(services.server?.volumes ?? []).some((v) => (v.target ?? v).toString().startsWith(shell.replace(/\/[^/]*$/, '')))) {
  problems.push(`server sets PUBLIC_SHELL_INDEX=${shell} but mounts nothing there — the server refuses to boot when it is set and unreadable`)
}

// ── The first `up` cannot lose the S3 race, and a lost race heals itself ─────────────────────
// On a fresh clone the server can reach bucket-ensure before the S3 gateway listens and exit.
if (!services.seaweedfs?.healthcheck) {
  problems.push('seaweedfs has no healthcheck — the server races its S3 gateway on a first `up` and dies at bucket-ensure')
}
for (const name of ['server', 'collab']) {
  if (services[name] && services[name].restart !== 'unless-stopped') {
    problems.push(`\`${name}\` has no restart policy; one fatal error at boot leaves the stack half-running`)
  }
}
const swDep = services.server?.depends_on?.seaweedfs
if (swDep?.condition !== 'service_healthy') {
  problems.push('server does not wait for a healthy seaweedfs (depends_on condition service_healthy)')
}
// ── The S3 identity is the .env identity ─────────────────────────────────────────────────────
// The store's identity file is written from the .env S3 keys at start. A static file would make every upload 403.
const swText = JSON.stringify(services.seaweedfs?.command ?? '') + JSON.stringify(services.seaweedfs?.entrypoint ?? '')
if (!swText.includes('S3K') || swText.includes('/etc/seaweedfs/s3.json')) {
  problems.push('seaweedfs does not derive its S3 identity from .env (S3_ACCESS_KEY/S3_SECRET_KEY), so changed keys would not be accepted')
}
if (!('S3K' in (services.seaweedfs?.environment ?? {}))) {
  problems.push('seaweedfs.environment carries no S3K — the identity template has nothing to interpolate')
}

// ── The guide's command is the command ───────────────────────────────────────────────────────
// These files document the start command.
const CMD = 'docker compose --profile apps up -d --build'
for (const f of ['docs/self-hosting.md', 'README.md', 'CONTRIBUTING.md']) {
  const text = readFileSync(join(root, f), 'utf8')
  if (!text.includes(CMD)) problems.push(`${f} no longer prints \`${CMD}\` — if the command changed, this check has to change with it`)
}

// ── …and the guide's order works on a clone that has never built ─────────────────────────────
// `db:seed` imports `@wikistead/authz`, whose `dist/` is gitignored, so `dev:setup` must build the
// packages before its early exit.
{
  const setup = readFileSync(join(root, 'scripts/dev-setup.mjs'), 'utf8')
  const build = setup.search(/["']build["'],\s*["']--filter=\.\/packages\/\*["']/)
  const earlyExit = setup.indexOf('process.exit(0)')
  if (build < 0) {
    problems.push('scripts/dev-setup.mjs no longer builds the workspace packages; a fresh clone fails in db:seed with a missing @wikistead/authz/dist')
  } else if (earlyExit >= 0 && build > earlyExit) {
    problems.push('scripts/dev-setup.mjs builds the packages after its early exit; a fresh clone with an existing FGA store returns with nothing built')
  }
}

// ── The one-command bundle ───────────────────────────────────────────────────────────────────
// deploy/compose is downloaded without the source. Same checks as above, plus: no `build:`, every
// required secret generated by install.sh, and the Caddyfile copy in sync.
let bundleServices = 0
{
  const dir = join(root, 'deploy/compose')
  const file = join(dir, 'docker-compose.yml')
  const example = readFileSync(join(dir, '.env.example'), 'utf8')
  const install = readFileSync(join(dir, 'install.sh'), 'utf8')
  const placeholders = {}
  for (const m of example.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)) if (m[2] === '') placeholders[m[1]] = 'selfhost-check'
  let bundle
  try {
    bundle = JSON.parse(execFileSync('docker', ['compose', '-f', file, '--env-file', '/dev/null', 'config', '--format', 'json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...Object.fromEntries([...example.matchAll(/^([A-Z][A-Z0-9_]*)=(.+)$/gm)].map((m) => [m[1], m[2]])), ...placeholders },
    }))
  } catch (err) {
    problems.push(`deploy/compose/docker-compose.yml does not render (${String(err.stderr || err.message).trim().split('\n').pop()})`)
  }
  const svc = bundle?.services ?? {}
  bundleServices = Object.keys(svc).length
  if (bundleServices === 0) problems.push('deploy/compose rendered 0 services; nothing to check')
  const where = (name) => `deploy/compose: \`${name}\``
  for (const name of ['web', 'server', 'collab', 'proxy', 'postgres', 'openfga', 'meilisearch', 'valkey', 'seaweedfs', 'migrate']) {
    if (!svc[name]) problems.push(`${where(name)} is missing — the bundle has to bring up the whole product`)
  }
  for (const [name, s] of Object.entries(svc)) {
    if (s.build) problems.push(`${where(name)} has a \`build:\` — the bundle is downloaded without the source, so it can only run published images`)
    if (!s.image) problems.push(`${where(name)} names no image`)
    if (name !== 'proxy' && (s.ports ?? []).length) problems.push(`${where(name)} publishes a port — only the proxy is reachable (one origin)`)
    if ((s.profiles ?? []).length) problems.push(`${where(name)} is behind a profile — a plain \`docker compose up -d\` would not start it`)
  }
  for (const name of ['server', 'collab', 'migrate']) {
    if (svc[name] && svc[name].environment?.NODE_ENV !== 'production') problems.push(`${where(name)} does not pin NODE_ENV=production (the dev-token bypass)`)
  }
  const engine = svc.server?.environment?.OPENFGA_DATASTORE_ENGINE
  if (engine !== 'postgres' || svc.openfga?.environment?.OPENFGA_DATASTORE_ENGINE !== engine) {
    problems.push('deploy/compose: server and openfga must both say OPENFGA_DATASTORE_ENGINE=postgres (never the in-memory engine)')
  }
  const deps = svc.server?.depends_on ?? {}
  for (const [dep, cond] of [['migrate', 'service_completed_successfully'], ['openfga', 'service_healthy'], ['seaweedfs', 'service_healthy']]) {
    if (deps[dep]?.condition !== cond) problems.push(`deploy/compose: server does not wait for \`${dep}\` (${cond}) — it races it on a first \`up\``)
  }
  for (const name of ['server', 'collab', 'web', 'proxy', 'postgres', 'openfga', 'meilisearch', 'valkey', 'seaweedfs']) {
    if (svc[name] && svc[name].restart !== 'unless-stopped') problems.push(`${where(name)} has no \`restart: unless-stopped\`; one fatal error at boot leaves the stack half-running`)
  }
  for (const name of ['server', 'postgres', 'openfga', 'seaweedfs', 'meilisearch']) {
    if (svc[name] && !svc[name].healthcheck) problems.push(`${where(name)} has no healthcheck — the services that wait on it would wait on nothing`)
  }
  if (!svc.server?.environment?.PUBLIC_SHELL_INDEX) problems.push('deploy/compose: server has no PUBLIC_SHELL_INDEX — every published page would 404')
  if (svc.server?.environment?.WKS_SINGLE_TENANT !== 'true') problems.push('deploy/compose: server is not in single-workspace mode — /setup and "any host name works" both depend on it')
  // Every secret required with `${X:?…}` is in the example and generated by install.sh.
  const text = readFileSync(file, 'utf8')
  for (const [, name] of text.matchAll(/\$\{([A-Z][A-Z0-9_]*):\?/g)) {
    if (!new RegExp(`^${name}=$`, 'm').test(example)) problems.push(`deploy/compose: \`${name}\` is required by the compose file but is not an empty line in .env.example`)
    if (!install.includes(name)) problems.push(`deploy/compose: \`${name}\` is required by the compose file but install.sh never generates it`)
  }
  // The bundle ships a copy of deploy/caddy/Caddyfile so it downloads as plain files.
  if (readFileSync(join(dir, 'Caddyfile'), 'utf8') !== readFileSync(join(root, 'deploy/caddy/Caddyfile'), 'utf8')) {
    problems.push('deploy/compose/Caddyfile differs from deploy/caddy/Caddyfile — copy it over (the original is the one lint:origin-routes checks)')
  }
}

if (problems.length) {
  console.error('check-selfhost-profile: the `apps` profile could not serve the product:')
  for (const p of problems) console.error('  ' + p)
  process.exit(1)
}
console.log(
  `check-selfhost-profile OK — apps profile: ${profileServices} services rendered from .env.example; web/server/collab/proxy in the apps profile, NODE_ENV pinned, ` +
  `no host-shaped URLs, one published origin, /pub shell mounted; ` +
  `${localPorts} other ports in ${Object.keys(everyProfile).length} compose files, all on 127.0.0.1; ` +
  `deploy/compose bundle: ${bundleServices} services, published images only, secrets generated, Caddyfile in sync.`,
)
