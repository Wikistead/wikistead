// Open-redirect guard for the post-login returnTo: only same-origin relative paths are honored;
// anything else falls back to "/".
export function safeReturnTo(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0) return '/'
  // Must be a path on this origin: starts with a single "/", and is not
  // protocol-relative ("//") or a backslash-smuggled host ("/\\evil.com").
  if (!input.startsWith('/')) return '/'
  if (input.startsWith('//') || input.startsWith('/\\')) return '/'
  // Reject control chars / whitespace that could be used to smuggle a new URL.
  if (/[\x00-\x1f\x7f]/.test(input)) return '/'
  return input
}
