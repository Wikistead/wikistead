// The ref a branch check compares against: the remote's default branch when the clone knows it,
// else the first of main / master that exists (remote-tracking first). Null when none does.
import { execFileSync } from 'node:child_process'

const exists = (ref) => {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', ref], { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

export function defaultBaseRef() {
  try {
    const head = execFileSync('git', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (head && exists(head)) return head
  } catch { /* no origin/HEAD */ }
  return ['origin/main', 'origin/master', 'main', 'master'].find(exists) ?? null
}
