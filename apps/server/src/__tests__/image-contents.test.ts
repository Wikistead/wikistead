// Release images carry built output only: checks scripts/check-image-contents.mjs on synthetic
// listings.
import { describe, it, expect } from 'vitest'
// @ts-expect-error repository script without type declarations
import { judgeImage, readListing } from '../../../../scripts/check-image-contents.mjs'

const BASE = ['bin/', 'bin/sh', 'usr/', 'usr/local/', 'usr/local/bin/node', 'usr/local/lib/node_modules/npm/README.md', 'etc/', 'etc/passwd']
const PNPM = 'app/node_modules/.pnpm'
const CLEAN_SERVER = [
  ...BASE,
  'app/', 'app/package.json', 'app/build-info.json', 'app/model.fga', 'app/LICENSE', 'app/NOTICE',
  'app/dist/', 'app/dist/index.js', 'app/dist/routes/pages.js', 'app/dist/i18n/en.json',
  'app/migrations/', 'app/migrations/001_tenants.sql', 'app/migrations/legacy-checksums.json',
  'app/node_modules/', 'app/node_modules/.modules.yaml', 'app/node_modules/.bin/', 'app/node_modules/.bin/semver',
  'app/node_modules/@wikistead/types',
  `${PNPM}/@wikistead+types@file+packages+types/node_modules/@wikistead/types/package.json`,
  `${PNPM}/@wikistead+types@file+packages+types/node_modules/@wikistead/types/dist/index.js`,
  `${PNPM}/fastify@5.0.0/node_modules/fastify/package.json`,
  `${PNPM}/fastify@5.0.0/node_modules/fastify/LICENSE`,
  `${PNPM}/fastify@5.0.0/node_modules/fastify/lib/route.js`,
  `${PNPM}/debug@4.0.0/node_modules/debug/src/index.js`,
  `${PNPM}/some-lib@1.0.0/node_modules/some-lib/test/fixture.js`,
]
const closure = new Set(['@wikistead/types'])
const judge = (extra: string[], app = 'server') => judgeImage({ app, image: [...CLEAN_SERVER, ...extra], base: BASE, closure })

describe('check-image-contents on a listing', () => {
  it('a clean server image passes and every path is checked', () => {
    const r = judgeImage({ app: 'server', image: CLEAN_SERVER, base: BASE, closure })
    expect(r.problems).toEqual([])
    expect(r.judged).toBe(CLEAN_SERVER.length - BASE.length)
  })

  it('third-party packages may keep their src/ and test/ directories', () => {
    expect(judge([]).problems).toEqual([])
  })

  it.each([
    ['app/src/index.ts', 'source directory'],
    ['app/dist/__tests__/pages.test.js', 'test file'],
    ['app/dist/pages.test.js', 'test file'],
    ['app/dist/index.js.map', 'source map'],
    [`${PNPM}/fastify@5.0.0/node_modules/fastify/lib/route.js.map`, 'source map'],
    ['app/dist/index.d.ts', 'type declaration'],
    ['app/README.md', 'documentation file'],
    ['app/dist/NOTES.md', 'documentation file'],
    [`${PNPM}/fastify@5.0.0/node_modules/fastify/README.md`, 'documentation file'],
    ['app/.vscode/settings.json', 'hidden directory .vscode'],
    [`${PNPM}/some-lib@1.0.0/node_modules/some-lib/.cache/x.json`, 'hidden directory .cache'],
    ['app/packages/extra/index.js', 'repository directory packages/'],
    ['app/deploy/compose/docker-compose.yml', 'repository directory deploy/'],
    ['app/docs/guide.txt', 'repository directory docs/'],
    ['app/tsconfig.json', 'build configuration'],
    ['app/Dockerfile', 'build configuration'],
    ['app/.env', 'hidden file'],
    ['app/notes.txt', 'not on the allowlist'],
    ['app/migrations/README.txt', 'not on the allowlist'],
    [`${PNPM}/@wikistead+types@file+packages+types/node_modules/@wikistead/types/src/index.ts`, 'source directory'],
    [`${PNPM}/@wikistead+types@file+packages+types/node_modules/@wikistead/types/tsconfig.json`, 'build configuration'],
    [`${PNPM}/@wikistead+unused@file+packages+unused/node_modules/@wikistead/unused/dist/index.js`, 'not a runtime dependency'],
    ['opt/extra/tool.js', 'outside the application root'],
  ])('refuses %s (%s)', (path, reason) => {
    const { problems } = judge([path])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain(path)
    expect(problems[0]).toContain(reason)
  })

  it('dist/scripts/ and dist/deploy/ count as built output', () => {
    expect(judge(['app/dist/scripts/', 'app/dist/scripts/storage-gc.js', 'app/dist/deploy/preflight.js']).problems).toEqual([])
  })

  it("the scope directories and pnpm's link back to the application itself are not packages", () => {
    expect(judge(['app/node_modules/@wikistead/', `${PNPM}/node_modules/@wikistead/`, `${PNPM}/node_modules/@wikistead/server`]).problems).toEqual([])
    expect(judge([`${PNPM}/node_modules/@wikistead/server/dist/index.js`]).problems[0]).toContain('not a runtime dependency')
  })

  it('license files are allowed anywhere, in any common spelling', () => {
    for (const p of ['app/LICENSE.md', 'app/COPYING', `${PNPM}/x@1.0.0/node_modules/x/LICENCE.md`, `${PNPM}/x@1.0.0/node_modules/x/NOTICE.txt`]) {
      expect(judge([p]).problems, p).toEqual([])
    }
  })

  it('a path the base image already has is not counted as added, wherever it is', () => {
    const r = judgeImage({ app: 'server', image: [...BASE], base: BASE, closure })
    expect(r).toMatchObject({ judged: 0, added: 0, problems: [] })
  })

  it('the web image passes built assets and base nginx files and rejects maps and repo files', () => {
    const base = ['etc/nginx/conf.d/', 'etc/nginx/conf.d/default.conf', 'usr/share/nginx/html/', 'usr/share/nginx/html/50x.html', 'usr/share/nginx/html/index.html']
    const image = [...base, 'etc/nginx/wikistead/security-headers.conf', 'usr/share/nginx/html/assets/index-abc.js', 'usr/share/licenses/wikistead/LICENSE']
    expect(judgeImage({ app: 'web', image, base, closure: new Set() }).problems).toEqual([])
    const bad = judgeImage({ app: 'web', image: [...image, 'usr/share/nginx/html/assets/index-abc.js.map', 'usr/share/nginx/html/src/main.tsx'], base, closure: new Set() })
    expect(bad.problems.map((p: string) => p.split(': ')[1])).toEqual(['source map', 'source directory'])
  })

  it('readListing normalises tar output', () => {
    expect(readListing('./\n./app/\n/app/dist/index.js\n\n')).toEqual(['app/', 'app/dist/index.js'])
  })
})
