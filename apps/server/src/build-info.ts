// The single source of this process's version, used by GET /healthz, GET /admin/version (which adds the commit)
// and MCP's `serverInfo.version`. No other code may hard-code a version.
//
// Resolution order, first present and well-formed wins:
//   1. a build-info JSON file written by the image build (version from package.json, commit from a build argument);
//   2. the repository's package.json in a checkout (`pnpm dev`, tests), without a commit;
//   3. `0.0.0-dev`.
// There is no environment override.
import { readFileSync } from 'node:fs'

export interface BuildInfo {
  version: string
  /** Short commit SHA, or null when the build did not record one. Shown to workspace admins only. */
  commit: string | null
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const COMMIT = /^[0-9a-f]{7,40}$/
export const UNKNOWN_VERSION = '0.0.0-dev'

type Reader = (url: URL) => string | null
const readFile: Reader = (url) => { try { return readFileSync(url, 'utf8') } catch { return null } }

function parseJson(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const version = (v: unknown) => (typeof v === 'string' && SEMVER.test(v) ? v : null)
const commit = (v: unknown) => (typeof v === 'string' && COMMIT.test(v) ? v.slice(0, 12) : null)

/** Resolve the build info. Pure apart from the reader, so the order can be tested without touching the filesystem. */
export function resolveBuildInfo(read: Reader = readFile): BuildInfo {
  // The built file and src/build-info.ts both sit one level below the package root, and three below the repository root.
  const image = parseJson(read(new URL('../build-info.json', import.meta.url)))
  const repo = parseJson(read(new URL('../../../package.json', import.meta.url)))
  const repoVersion = repo?.name === 'wikistead' ? version(repo.version) : null
  return {
    version: version(image?.version) ?? repoVersion ?? UNKNOWN_VERSION,
    commit: commit(image?.commit),
  }
}

let cached: BuildInfo | null = null
/** This process's build info, read once. */
export function buildInfo(): BuildInfo {
  return (cached ??= resolveBuildInfo())
}
