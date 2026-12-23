// Shared check for whether this script is the entry point (as opposed to imported).
//
// `process.argv[1]` is the path as given (symlinks unresolved), while `import.meta.url` is resolved
// through symlinks. Comparing them directly makes `node <symlink-to-script>` look like an import, so the
// script exits 0 without doing anything.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Whether `moduleUrl` (pass `import.meta.url`) is the entry point Node was invoked with. Both sides
 * are realpath'd so a symlink on either side still compares equal.
 *
 * A missing or non-resolving `argv1` returns false instead of throwing.
 */
export function isMainModule(moduleUrl, argv1 = process.argv[1]) {
  if (!argv1) return false
  let resolvedArgv1
  try {
    resolvedArgv1 = realpathSync(argv1)
  } catch {
    return false
  }
  return realpathSync(fileURLToPath(moduleUrl)) === resolvedArgv1
}
